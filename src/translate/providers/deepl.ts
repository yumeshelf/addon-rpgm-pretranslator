import { normalizeSourceLang } from '../../utils/lang.js';
import { createSecretRedactor } from '../../utils/secret-redactor.js';
import { validateProviderBaseUrl } from '../endpoint-guard.js';
import { fetchTextWithRetry, throwIfHttpError, type ProviderHttpOptions } from '../retry.js';
import {
  ProviderError,
  type ProviderBatchResult,
  type TranslationProvider,
} from '../types.js';

export const DEFAULT_DEEPL_FREE_BASE_URL = 'https://api-free.deepl.com';
export const DEFAULT_DEEPL_PRO_BASE_URL = 'https://api.deepl.com';

export interface DeepLProviderOptions extends ProviderHttpOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly redact?: (text: string) => string;
}

export class DeepLProvider implements TranslationProvider {
  readonly id = 'deepl' as const;
  readonly maxItemsPerBatch = 50;
  readonly maxCharsPerBatch = 30_000;
  readonly normalizedBaseUrl: string;

  private readonly apiKey: string;
  private readonly fetchFn?: typeof fetch;
  private readonly retryPolicy?: ProviderHttpOptions['retryPolicy'];
  private readonly redact: (text: string) => string;

  constructor(options: DeepLProviderOptions) {
    const trimmedKey = options.apiKey.trim();
    if (trimmedKey.length === 0) {
      throw new ProviderError('DEEPL_API_KEY is required for DeepL provider', 'AUTH', false);
    }

    const defaultBaseUrl = trimmedKey.endsWith(':fx')
      ? DEFAULT_DEEPL_FREE_BASE_URL
      : DEFAULT_DEEPL_PRO_BASE_URL;

    this.normalizedBaseUrl = validateProviderBaseUrl('deepl', options.baseUrl ?? defaultBaseUrl);
    this.apiKey = trimmedKey;
    this.fetchFn = options.fetchFn;
    this.retryPolicy = options.retryPolicy;
    this.redact = options.redact ?? createSecretRedactor({ secrets: [this.apiKey] });
  }

  async translateBatch(
    items: readonly string[],
    options: {
      readonly targetLang: string;
      readonly sourceLang?: string;
      readonly signal?: AbortSignal;
    }
  ): Promise<ProviderBatchResult> {
    const safeSourceLang = normalizeSourceLang(options.sourceLang);
    if (items.length === 0) {
      return { status: 'ok', translations: [] };
    }

    const bodyObj: Record<string, unknown> = {
      text: items,
      target_lang: options.targetLang.toUpperCase(),
    };
    if (safeSourceLang !== 'auto') {
      const baseSourceLang = safeSourceLang.split(/[-_]/)[0].toUpperCase();
      if (baseSourceLang.length === 0) {
        throw new RangeError(`Invalid sourceLang "${String(options.sourceLang)}" for DeepL`);
      }
      bodyObj['source_lang'] = baseSourceLang;
    }
    const body = JSON.stringify(bodyObj);

    return fetchTextWithRetry<ProviderBatchResult>(
      `${this.normalizedBaseUrl}/v2/translate`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `DeepL-Auth-Key ${this.apiKey}`,
        },
        body,
      },
      {
        fetchFn: this.fetchFn,
        retryPolicy: this.retryPolicy,
        signal: options.signal,
        parseResponse: (res, ctx) => {
          throwIfHttpError(this.id, res, this.redact, ctx.nowMs, ctx.maxDelayMs);

          let parsed: unknown;
          try {
            parsed = JSON.parse(res.bodyText);
          } catch {
            return { status: 'bisect', reason: 'DeepL HTTP 200 body is not valid JSON' };
          }

          if (typeof parsed !== 'object' || parsed === null) {
            return { status: 'bisect', reason: 'DeepL response root is not an object' };
          }

          const rawTranslations = (parsed as Record<string, unknown>)['translations'];
          if (!Array.isArray(rawTranslations) || rawTranslations.length !== items.length) {
            return {
              status: 'bisect',
              reason: `DeepL translations length mismatch (expected ${items.length})`,
            };
          }

          const out: string[] = [];
          for (const entry of rawTranslations) {
            if (
              typeof entry !== 'object' ||
              entry === null ||
              typeof (entry as Record<string, unknown>)['text'] !== 'string'
            ) {
              return { status: 'bisect', reason: 'DeepL translation entry missing text string' };
            }
            out.push((entry as Record<string, unknown>)['text'] as string);
          }

          return { status: 'ok', translations: out };
        },
      }
    );
  }
}
