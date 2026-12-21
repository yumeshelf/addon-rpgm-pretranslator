import { normalizeSourceLang } from '../../utils/lang.js';
import { createSecretRedactor } from '../../utils/secret-redactor.js';
import { cancellableSleep } from '../../utils/sleep.js';
import { fetchTextWithRetry, throwIfHttpError, type ProviderHttpOptions } from '../retry.js';
import {
  ProviderError,
  type ProviderBatchResult,
  type TranslationProvider,
} from '../types.js';

const GOOGLE_GTX_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const MAX_ENCODED_Q_BYTES = 4_000;
const DEFAULT_INTER_CHUNK_DELAY_MS = 200;
const MULTILINE_RE = /[\r\n]/;

export interface GoogleGtxProviderOptions extends ProviderHttpOptions {
  readonly interChunkDelayMs?: number;
  readonly redact?: (text: string) => string;
}

function splitIntoSubRequests(items: readonly string[]): string[][] {
  const groups: string[][] = [];
  let current: string[] = [];
  let currentEncodedLen = 0;

  const flush = (): void => {
    if (current.length > 0) {
      groups.push(current);
      current = [];
      currentEncodedLen = 0;
    }
  };

  for (const item of items) {
    // Isolate any item containing CR/LF into its own 1-item sub-request
    if (MULTILINE_RE.test(item)) {
      flush();
      groups.push([item]);
      continue;
    }

    const itemEncodedLen = encodeURIComponent(item).length;
    if (current.length === 0) {
      if (itemEncodedLen > MAX_ENCODED_Q_BYTES) {
        // Overlong single item dispatched alone without dropping or looping
        groups.push([item]);
      } else {
        current.push(item);
        currentEncodedLen = itemEncodedLen;
      }
      continue;
    }

    // Joining with '\n' adds '%0A' (3 encoded bytes)
    if (currentEncodedLen + 3 + itemEncodedLen <= MAX_ENCODED_Q_BYTES) {
      current.push(item);
      currentEncodedLen += 3 + itemEncodedLen;
    } else {
      flush();
      if (itemEncodedLen > MAX_ENCODED_Q_BYTES) {
        groups.push([item]);
      } else {
        current.push(item);
        currentEncodedLen = itemEncodedLen;
      }
    }
  }

  flush();
  return groups;
}

function extractGtxTranslatedText(parsed: unknown): string | null {
  if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) {
    return null;
  }
  const segments = parsed[0] as unknown[];
  if (segments.length === 0) {
    return null;
  }
  let out = '';
  for (const seg of segments) {
    if (!Array.isArray(seg) || typeof seg[0] !== 'string') {
      return null;
    }
    out += seg[0];
  }
  return out;
}

export class GoogleGtxProvider implements TranslationProvider {
  readonly id = 'google-gtx' as const;
  readonly maxItemsPerBatch = 30;
  readonly maxCharsPerBatch = 1_800;
  readonly interChunkDelayMs: number;

  private readonly fetchFn?: typeof fetch;
  private readonly retryPolicy?: ProviderHttpOptions['retryPolicy'];
  private readonly redact: (text: string) => string;

  constructor(options: GoogleGtxProviderOptions = {}) {
    const interChunkDelayMs = options.interChunkDelayMs ?? DEFAULT_INTER_CHUNK_DELAY_MS;
    if (!Number.isFinite(interChunkDelayMs) || interChunkDelayMs < 0) {
      throw new RangeError(
        `interChunkDelayMs must be a finite number >= 0 (got ${String(interChunkDelayMs)})`
      );
    }

    this.interChunkDelayMs = interChunkDelayMs;
    this.fetchFn = options.fetchFn;
    this.retryPolicy = options.retryPolicy;
    this.redact = options.redact ?? createSecretRedactor({});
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

    const subRequests = splitIntoSubRequests(items);
    const sleepFn = this.retryPolicy?.sleepFn ?? cancellableSleep;
    const allTranslations: string[] = [];

    for (let i = 0; i < subRequests.length; i++) {
      if (i > 0 && this.interChunkDelayMs > 0) {
        await sleepFn(this.interChunkDelayMs, options.signal);
      }

      const subItems = subRequests[i];
      const joined = subItems.length === 1 ? subItems[0] : subItems.join('\n');
      const url = `${GOOGLE_GTX_ENDPOINT}?client=gtx&sl=${encodeURIComponent(safeSourceLang)}&tl=${encodeURIComponent(options.targetLang)}&dt=t&q=${encodeURIComponent(joined)}`;

      const subResult = await fetchTextWithRetry<ProviderBatchResult>(
        url,
        { method: 'GET' },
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
              throw new ProviderError(
                'Google GTX returned non-JSON response (possible rate limit or CAPTCHA)',
                'RATE_LIMIT',
                true
              );
            }

            const fullText = extractGtxTranslatedText(parsed);
            if (fullText === null) {
              return { status: 'bisect', reason: 'Malformed Google GTX JSON response structure' };
            }

            if (subItems.length === 1) {
              return { status: 'ok', translations: [fullText] };
            }

            const lines = fullText.split(/\r?\n/);
            if (lines.length !== subItems.length) {
              return {
                status: 'bisect',
                reason: `Google GTX line count mismatch (expected ${subItems.length}, got ${lines.length})`,
              };
            }

            return { status: 'ok', translations: lines };
          },
        }
      );

      if (subResult.status === 'bisect') {
        return subResult;
      }

      allTranslations.push(...subResult.translations);
    }

    return { status: 'ok', translations: allTranslations };
  }
}
