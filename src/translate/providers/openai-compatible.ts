import { normalizeSourceLang } from '../../utils/lang.js';
import { createSecretRedactor } from '../../utils/secret-redactor.js';
import { isLoopbackEndpoint, validateProviderBaseUrl } from '../endpoint-guard.js';
import { fetchTextWithRetry, throwIfHttpError, type ProviderHttpOptions } from '../retry.js';
import {
  ProviderError,
  type ProviderBatchResult,
  type TranslationProvider,
} from '../types.js';

export const OPENAI_PROMPT_VERSION = 'v3';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

export const DEFAULT_OPENAI_TIMEOUT_MS = 90_000;
export const MIN_OPENAI_MAX_TOKENS = 256;
export const MAX_OPENAI_MAX_TOKENS = 4_096;

export const TRANSLATION_BATCH_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'translation_batch',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              text: { type: 'string' },
            },
            required: ['id', 'text'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
  },
} as const;

export function computeMaxTokens(items: readonly string[]): number {
  let totalChars = 0;
  for (const item of items) {
    totalChars += item.length;
  }
  const estimated = Math.ceil(totalChars * 2.5) + items.length * 16 + 64;
  return Math.min(MAX_OPENAI_MAX_TOKENS, Math.max(MIN_OPENAI_MAX_TOKENS, estimated));
}

export function extractChatCompletionBatchResult(
  envelope: unknown,
  expectedLength: number,
  providerLabel: string
): ProviderBatchResult {
  if (typeof envelope !== 'object' || envelope === null) {
    return { status: 'bisect', reason: `${providerLabel} response envelope is not an object` };
  }

  const choices = (envelope as Record<string, unknown>)['choices'];
  if (!Array.isArray(choices) || choices.length === 0) {
    return { status: 'bisect', reason: `${providerLabel} response missing choices array` };
  }

  const firstChoice = choices[0];
  if (typeof firstChoice !== 'object' || firstChoice === null) {
    return { status: 'bisect', reason: `${providerLabel} response choice is not an object` };
  }

  const finishReason = (firstChoice as Record<string, unknown>)['finish_reason'];
  if (finishReason === 'length') {
    return {
      status: 'bisect',
      reason: `${providerLabel} response truncated (finish_reason=length)`,
    };
  }

  const message = (firstChoice as Record<string, unknown>)['message'];
  const content =
    typeof message === 'object' && message !== null
      ? (message as Record<string, unknown>)['content']
      : undefined;

  if (typeof content !== 'string') {
    return {
      status: 'bisect',
      reason: `${providerLabel} response missing choices[0].message.content`,
    };
  }

  return parseOpenAiBatchContent(content, expectedLength);
}

export const SYSTEM_INSTRUCTION = [
  `Translate RPG Maker MV/MZ strings (prompt ${OPENAI_PROMPT_VERSION}) from sourceLang (or detected language) into targetLang.`,
  'Preserve placeholder tokens (e.g. ⟦T0⟧, ⟦S0⟧), brackets, newlines, and numeric values verbatim; NEVER add new control codes.',
  'If glossary is provided, use its exact target spellings and terms consistently (additional translation instructions override glossary on conflict).',
  'Infer omitted subjects from surrounding items, translate idioms and abbreviated dates/labels by meaning rather than literally, and preserve mature/explicit tone without softening or censoring.',
  'Respond ONLY with valid JSON {"items":[{"id":0,"text":"..."}]} with exact 1-to-1 id parity.',
].join(' ');

export interface OpenAICompatibleProviderOptions extends ProviderHttpOptions {
  readonly baseUrl?: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly instructions?: string;
  readonly redact?: (text: string) => string;
}

export function buildSystemInstruction(instructions?: string): string {
  const trimmed = instructions?.trim();
  if (!trimmed) {
    return SYSTEM_INSTRUCTION;
  }
  return `${SYSTEM_INSTRUCTION}\n\nAdditional translation instructions (style/glossary only; keep all token and JSON output rules above):\n${trimmed}`;
}

export function stripMarkdownCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

export function parseOpenAiBatchContent(content: string, expectedLength: number): ProviderBatchResult {
  const cleaned = stripMarkdownCodeFence(content);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { status: 'bisect', reason: 'OpenAI response content is not valid JSON' };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'bisect', reason: 'OpenAI response JSON root is not an object' };
  }

  const items = (parsed as Record<string, unknown>)['items'];
  if (!Array.isArray(items) || items.length !== expectedLength) {
    return {
      status: 'bisect',
      reason: `OpenAI response items length mismatch (expected ${expectedLength})`,
    };
  }

  const results = new Array<string>(expectedLength);
  const seen = new Uint8Array(expectedLength);

  for (const entry of items) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return { status: 'bisect', reason: 'OpenAI response item is not an object' };
    }
    const id = (entry as Record<string, unknown>)['id'];
    const text = (entry as Record<string, unknown>)['text'];
    if (
      typeof id !== 'number' ||
      !Number.isInteger(id) ||
      id < 0 ||
      id >= expectedLength ||
      seen[id] !== 0
    ) {
      return { status: 'bisect', reason: `Invalid or duplicate item id: ${String(id)}` };
    }
    if (typeof text !== 'string') {
      return { status: 'bisect', reason: `Item text for id ${id} is not a string` };
    }
    seen[id] = 1;
    results[id] = text;
  }

  return { status: 'ok', translations: results };
}

export class OpenAICompatibleProvider implements TranslationProvider {
  readonly id = 'openai' as const;
  readonly maxItemsPerBatch = 25;
  readonly maxCharsPerBatch = 3_500;
  readonly supportsGlossary = true;
  readonly normalizedBaseUrl: string;
  readonly model: string;

  private readonly apiKey: string | undefined;
  private readonly systemInstruction: string;
  private readonly fetchFn?: typeof fetch;
  private readonly retryPolicy: ProviderHttpOptions['retryPolicy'];
  private readonly redact: (text: string) => string;
  private useJsonSchema = true;

  constructor(options: OpenAICompatibleProviderOptions = {}) {
    this.normalizedBaseUrl = validateProviderBaseUrl(
      'openai',
      options.baseUrl ?? DEFAULT_OPENAI_BASE_URL
    );
    this.model = options.model ?? DEFAULT_OPENAI_MODEL;

    const trimmedKey = options.apiKey?.trim();
    if (!isLoopbackEndpoint(this.normalizedBaseUrl) && (!trimmedKey || trimmedKey.length === 0)) {
      throw new ProviderError(
        'OPENAI_API_KEY is required for non-loopback OpenAI-compatible endpoints',
        'AUTH',
        false
      );
    }

    this.apiKey = trimmedKey && trimmedKey.length > 0 ? trimmedKey : undefined;
    this.systemInstruction = buildSystemInstruction(options.instructions);
    this.fetchFn = options.fetchFn;
    this.retryPolicy = {
      ...options.retryPolicy,
      timeoutMs: options.retryPolicy?.timeoutMs ?? DEFAULT_OPENAI_TIMEOUT_MS,
    };
    this.redact =
      options.redact ?? createSecretRedactor({ secrets: this.apiKey ? [this.apiKey] : [] });
  }

  async translateBatch(
    items: readonly string[],
    options: {
      readonly targetLang: string;
      readonly sourceLang?: string;
      readonly glossary?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    }
  ): Promise<ProviderBatchResult> {
    const safeSourceLang = normalizeSourceLang(options.sourceLang);
    if (items.length === 0) {
      return { status: 'ok', translations: [] };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey !== undefined) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    const userPayloadObj: Record<string, unknown> = {
      targetLang: options.targetLang,
      items: items.map((text, id) => ({ id, text })),
    };
    if (safeSourceLang !== 'auto') {
      userPayloadObj['sourceLang'] = safeSourceLang;
    }
    if (options.glossary !== undefined && Object.keys(options.glossary).length > 0) {
      userPayloadObj['glossary'] = options.glossary;
    }
    const userPayload = JSON.stringify(userPayloadObj);

    const totalChars = items.reduce((sum, item) => sum + item.length, 0);
    const maxTokens = computeMaxTokens(items);

    const runAttempt = async (
      useSchema: boolean
    ): Promise<ProviderBatchResult | { readonly status: 'retry_without_schema' }> => {
      const payload: Record<string, unknown> = {
        model: this.model,
        temperature: 0,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: this.systemInstruction },
          { role: 'user', content: userPayload },
        ],
      };
      if (useSchema) {
        payload['response_format'] = TRANSLATION_BATCH_RESPONSE_FORMAT;
      }

      return fetchTextWithRetry<ProviderBatchResult | { readonly status: 'retry_without_schema' }>(
        `${this.normalizedBaseUrl}/chat/completions`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        },
        {
          fetchFn: this.fetchFn,
          retryPolicy: this.retryPolicy,
          signal: options.signal,
          parseResponse: (res, ctx) => {
            if (useSchema && res.status === 400) {
              return { status: 'retry_without_schema' };
            }

            throwIfHttpError(this.id, res, this.redact, ctx.nowMs, ctx.maxDelayMs);

            let envelope: unknown;
            try {
              envelope = JSON.parse(res.bodyText);
            } catch {
              return { status: 'bisect', reason: 'OpenAI HTTP 200 body is not valid JSON' };
            }

            return extractChatCompletionBatchResult(envelope, items.length, 'OpenAI');
          },
        }
      );
    };

    try {
      const initialUseSchema = this.useJsonSchema;
      const first = await runAttempt(initialUseSchema);
      if (first.status === 'retry_without_schema') {
        this.useJsonSchema = false;
        const fallback = await runAttempt(false);
        if (fallback.status === 'retry_without_schema') {
          return { status: 'bisect', reason: 'OpenAI HTTP 400 after disabling response_format' };
        }
        return fallback;
      }
      return first;
    } catch (err) {
      if (err instanceof ProviderError && err.code === 'TIMEOUT') {
        throw new ProviderError(
          `OpenAI request timed out for model "${this.redact(this.model)}" (chunk: ${items.length} items, ${totalChars} chars, max_tokens=${maxTokens}).`,
          err.code,
          err.retryable,
          undefined,
          { cause: err }
        );
      }
      throw err;
    }
  }
}
