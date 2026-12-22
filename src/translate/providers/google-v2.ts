import { normalizeSourceLang } from '../../utils/lang.js';
import { createSecretRedactor } from '../../utils/secret-redactor.js';
import { cancellableSleep } from '../../utils/sleep.js';
import { fetchTextWithRetry, throwIfHttpError, type ProviderHttpOptions } from '../retry.js';
import {
  ProviderError,
  type ProviderBatchResult,
  type TranslationProvider,
} from '../types.js';

const BATCH_EXECUTE_ENDPOINT =
  'https://translate.google.com/_/TranslateWebserverUi/data/batchexecute?rpcids=MkEWBc&source-path=%2F&rt=c';
const RPC_ID = 'MkEWBc';
const XSSI_PREFIX_RE = /^\)\]\}'\s*/;
const MAX_ENCODED_BODY_BYTES = 8_000;
const DEFAULT_INTER_CHUNK_DELAY_MS = 200;
const MULTILINE_RE = /[\r\n]/;

export interface GoogleV2ProviderOptions extends ProviderHttpOptions {
  readonly interChunkDelayMs?: number;
  readonly redact?: (text: string) => string;
}

function buildGoogleV2Body(text: string, sourceLang: string, targetLang: string): string {
  const rpcArgs = JSON.stringify([[text, sourceLang, targetLang, true], [null]]);
  return new URLSearchParams({
    'f.req': JSON.stringify([[[RPC_ID, rpcArgs, null, 'generic']]]),
  }).toString();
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
    if (MULTILINE_RE.test(item)) {
      flush();
      groups.push([item]);
      continue;
    }

    const itemEncodedLen = encodeURIComponent(item).length;
    if (current.length === 0) {
      if (itemEncodedLen > MAX_ENCODED_BODY_BYTES) {
        groups.push([item]);
      } else {
        current.push(item);
        currentEncodedLen = itemEncodedLen;
      }
      continue;
    }

    if (currentEncodedLen + 3 + itemEncodedLen <= MAX_ENCODED_BODY_BYTES) {
      current.push(item);
      currentEncodedLen += 3 + itemEncodedLen;
    } else {
      flush();
      if (itemEncodedLen > MAX_ENCODED_BODY_BYTES) {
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

function findRpcPayload(envelope: unknown): string | null {
  if (!Array.isArray(envelope)) {
    return null;
  }
  for (const item of envelope) {
    if (Array.isArray(item) && item[0] === 'wrb.fr' && item[1] === RPC_ID && typeof item[2] === 'string') {
      return item[2];
    }
  }
  return null;
}

function extractGoogleV2TranslatedText(bodyText: string): string | null {
  const cleaned = bodyText.replace(XSSI_PREFIX_RE, '');
  let rpcPayload: string | null = null;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('[')) {
      continue;
    }
    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(line);
    } catch {
      continue;
    }
    const found = findRpcPayload(parsedLine);
    if (found !== null) {
      rpcPayload = found;
      break;
    }
  }

  if (rpcPayload === null) {
    return null;
  }

  let inner: unknown;
  try {
    inner = JSON.parse(rpcPayload);
  } catch {
    return null;
  }

  const blocks =
    Array.isArray(inner) && Array.isArray(inner[1]) && Array.isArray(inner[1][0])
      ? (inner[1][0] as unknown[])
      : null;
  if (!blocks) {
    return null;
  }

  let out = '';
  let sawSegment = false;
  for (const block of blocks) {
    if (!Array.isArray(block) || !Array.isArray(block[5])) {
      continue;
    }
    for (const seg of block[5] as unknown[]) {
      if (Array.isArray(seg) && typeof seg[0] === 'string') {
        out += seg[0];
        sawSegment = true;
      }
    }
  }

  return sawSegment ? out : null;
}

export class GoogleV2Provider implements TranslationProvider {
  readonly id = 'google-v2' as const;
  readonly maxItemsPerBatch = 30;
  readonly maxCharsPerBatch = 1_800;
  readonly interChunkDelayMs: number;

  private readonly fetchFn?: typeof fetch;
  private readonly retryPolicy?: ProviderHttpOptions['retryPolicy'];
  private readonly redact: (text: string) => string;

  constructor(options: GoogleV2ProviderOptions = {}) {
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
      const body = buildGoogleV2Body(joined, safeSourceLang, options.targetLang);

      const subResult = await fetchTextWithRetry<ProviderBatchResult>(
        BATCH_EXECUTE_ENDPOINT,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
          },
          body,
        },
        {
          fetchFn: this.fetchFn,
          retryPolicy: this.retryPolicy,
          signal: options.signal,
          parseResponse: (res, ctx) => {
            throwIfHttpError(this.id, res, this.redact, ctx.nowMs, ctx.maxDelayMs);

            if (!res.bodyText.includes('wrb.fr') && !res.bodyText.trimStart().startsWith(")]}'")) {
              throw new ProviderError(
                'Google Translate V2 returned unexpected non-RPC response (possible rate limit or CAPTCHA)',
                'RATE_LIMIT',
                true
              );
            }

            const fullText = extractGoogleV2TranslatedText(res.bodyText);
            if (fullText === null) {
              return { status: 'bisect', reason: 'Malformed Google Translate V2 batchexecute response' };
            }

            if (subItems.length === 1) {
              return { status: 'ok', translations: [fullText] };
            }

            const lines = fullText.split(/\r?\n/);
            if (lines.length !== subItems.length) {
              return {
                status: 'bisect',
                reason: `Google Translate V2 line count mismatch (expected ${subItems.length}, got ${lines.length})`,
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
