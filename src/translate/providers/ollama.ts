import { normalizeSourceLang } from '../../utils/lang.js';
import { validateModelName } from '../../utils/validation.js';
import { validateProviderBaseUrl } from '../endpoint-guard.js';
import {
  fetchTextWithRetry,
  isConnectionRefusedError,
  throwIfHttpError,
  type ProviderHttpOptions,
} from '../retry.js';
import {
  ProviderError,
  type ProviderBatchResult,
  type TranslationProvider,
} from '../types.js';
import {
  buildSystemInstruction,
  DEFAULT_OPENAI_TIMEOUT_MS,
  parseOpenAiBatchContent,
} from './openai-compatible.js';

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1';

export interface OllamaProviderOptions extends ProviderHttpOptions {
  readonly baseUrl?: string;
  readonly model: string;
  readonly instructions?: string;
  readonly redact?: (text: string) => string;
}

/**
 * Dedicated local LLM provider targeting Ollama's OpenAI-compatible chat completions endpoint.
 * Never accepts or sends API keys / Authorization headers and fails fast on ECONNREFUSED.
 */
export class OllamaProvider implements TranslationProvider {
  readonly id = 'ollama' as const;
  readonly maxItemsPerBatch = 25;
  readonly maxCharsPerBatch = 3_500;
  readonly supportsGlossary = true;
  readonly normalizedBaseUrl: string;
  readonly model: string;

  private readonly systemInstruction: string;
  private readonly fetchFn?: typeof fetch;
  private readonly retryPolicy: ProviderHttpOptions['retryPolicy'];
  private readonly redact: (text: string) => string;

  constructor(options: OllamaProviderOptions) {
    this.normalizedBaseUrl = validateProviderBaseUrl(
      'ollama',
      options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL
    );

    const modelCheck = validateModelName(options.model);
    if (!modelCheck.ok) {
      throw new ProviderError(
        `Invalid Ollama model name: ${modelCheck.reason}`,
        'BAD_REQUEST',
        false
      );
    }
    this.model = modelCheck.value;
    this.systemInstruction = buildSystemInstruction(options.instructions);
    this.fetchFn = options.fetchFn;
    this.retryPolicy = {
      ...options.retryPolicy,
      timeoutMs: options.retryPolicy?.timeoutMs ?? DEFAULT_OPENAI_TIMEOUT_MS,
    };
    this.redact = options.redact ?? ((text) => text);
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

    const body = JSON.stringify({
      model: this.model,
      temperature: 0,
      messages: [
        { role: 'system', content: this.systemInstruction },
        { role: 'user', content: userPayload },
      ],
    });

    try {
      return await fetchTextWithRetry<ProviderBatchResult>(
        `${this.normalizedBaseUrl}/chat/completions`,
        {
          method: 'POST',
          headers,
          body,
        },
        {
          fetchFn: this.fetchFn,
          retryPolicy: this.retryPolicy,
          signal: options.signal,
          failFastOnConnectionRefused: true,
          parseResponse: (res, ctx) => {
            if (res.status === 404) {
              const snippet = this.redact(res.bodyText).slice(0, 512);
              const safeModel = this.redact(this.model);
              throw new ProviderError(
                `Ollama model "${safeModel}" was not found (HTTP 404: ${snippet}). Pull it first with: ollama pull ${safeModel}`,
                'BAD_REQUEST',
                false
              );
            }

            throwIfHttpError(this.id, res, this.redact, ctx.nowMs, ctx.maxDelayMs);

            let envelope: unknown;
            try {
              envelope = JSON.parse(res.bodyText);
            } catch {
              return { status: 'bisect', reason: 'Ollama HTTP 200 body is not valid JSON' };
            }

            if (typeof envelope !== 'object' || envelope === null) {
              return { status: 'bisect', reason: 'Ollama response envelope is not an object' };
            }

            const choices = (envelope as Record<string, unknown>)['choices'];
            if (!Array.isArray(choices) || choices.length === 0) {
              return { status: 'bisect', reason: 'Ollama response missing choices array' };
            }

            const firstChoice = choices[0];
            const message =
              typeof firstChoice === 'object' && firstChoice !== null
                ? (firstChoice as Record<string, unknown>)['message']
                : undefined;
            const content =
              typeof message === 'object' && message !== null
                ? (message as Record<string, unknown>)['content']
                : undefined;

            if (typeof content !== 'string') {
              return {
                status: 'bisect',
                reason: 'Ollama response missing choices[0].message.content',
              };
            }

            return parseOpenAiBatchContent(content, items.length);
          },
        }
      );
    } catch (err) {
      if (err instanceof ProviderError && err.code === 'TIMEOUT') {
        throw new ProviderError(
          `Ollama request timed out for model "${this.redact(this.model)}". Local models can be slow on large batches; try a smaller model or lower --concurrency.`,
          err.code,
          err.retryable,
          undefined,
          { cause: err }
        );
      }
      if (
        err instanceof ProviderError &&
        err.code === 'TRANSIENT' &&
        !err.retryable &&
        isConnectionRefusedError(err)
      ) {
        throw new ProviderError(
          `Could not connect to Ollama at ${this.redact(this.normalizedBaseUrl)}. Make sure Ollama is installed and running, then try again.`,
          err.code,
          false,
          undefined,
          { cause: err }
        );
      }
      throw err;
    }
  }
}
