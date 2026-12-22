import { cancellableSleep, MAX_SLEEP_MS } from '../utils/sleep.js';
import { ProviderError, type ProviderId } from './types.js';

export interface RetryPolicyOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly randomFn?: () => number;
  readonly nowFn?: () => number;
}

export interface ProviderHttpOptions {
  readonly fetchFn?: typeof fetch;
  readonly retryPolicy?: RetryPolicyOptions;
}

export interface RetryHttpResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly bodyText: string;
}

export interface FetchTextWithRetryOptions<T = RetryHttpResponse> {
  readonly fetchFn?: typeof fetch;
  readonly retryPolicy?: RetryPolicyOptions;
  readonly signal?: AbortSignal;
  readonly failFastOnConnectionRefused?: boolean;
  readonly parseResponse?: (
    res: RetryHttpResponse,
    ctx: { readonly nowMs: number; readonly maxDelayMs: number }
  ) => T;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const RETRYABLE_ERROR_SNIPPET_BYTES = 4096;
const MAX_ERROR_TRAVERSAL_DEPTH = 8;

const NUMERIC_RETRY_AFTER_RE = /^-?\d+(?:\.\d+)?$/;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * Returns true iff `err` (or a nested `cause` / `AggregateError.errors` entry within
 * `MAX_ERROR_TRAVERSAL_DEPTH` hops, cycle-safe) represents `ECONNREFUSED`.
 */
export function isConnectionRefusedError(err: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (current: unknown, depth: number): boolean => {
    if (
      typeof current !== 'object' ||
      current === null ||
      depth > MAX_ERROR_TRAVERSAL_DEPTH ||
      seen.has(current)
    ) {
      return false;
    }
    seen.add(current);

    if ('code' in current && (current as { code?: unknown }).code === 'ECONNREFUSED') {
      return true;
    }
    if ('errors' in current && Array.isArray((current as { errors?: unknown }).errors)) {
      if ((current as { errors: unknown[] }).errors.some((item) => visit(item, depth + 1))) {
        return true;
      }
    }
    if ('cause' in current && visit((current as { cause?: unknown }).cause, depth + 1)) {
      return true;
    }
    return false;
  };
  return visit(err, 0);
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Parses numeric seconds or HTTP-date `Retry-After` headers, clamping negative
 * or past values to `0` and capping positive values to `maxDelayMs`.
 */
export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number,
  maxDelayMs: number
): number | undefined {
  if (headerValue === null) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return undefined;

  if (NUMERIC_RETRY_AFTER_RE.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    if (!Number.isFinite(ms)) return undefined;
    return Math.min(Math.max(0, ms), maxDelayMs);
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return undefined;
  const delta = parsedDate - nowMs;
  if (!Number.isFinite(delta)) return undefined;
  return Math.min(Math.max(0, delta), maxDelayMs);
}

function computeJitteredBackoff(
  attemptIndex: number,
  baseDelayMs: number,
  maxDelayMs: number,
  randomFn: () => number
): number {
  if (baseDelayMs === 0) return 0;
  const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attemptIndex);
  return Math.min(maxDelayMs, Math.max(0, Math.floor(expDelay * randomFn())));
}

/**
 * Exhaustively classifies non-2xx HTTP responses into retryable or fail-fast
 * `ProviderError` instances, redacting secrets before truncating snippets to 512 chars.
 */
export function throwIfHttpError(
  providerId: ProviderId,
  res: RetryHttpResponse,
  redact: (text: string) => string,
  nowMs: number,
  maxDelayMs: number
): void {
  if (res.status >= 200 && res.status < 300) return;
  const snippet = redact(res.bodyText).slice(0, 512);
  if (res.status === 401 || res.status === 403) {
    throw new ProviderError(`${providerId} HTTP ${res.status}: ${snippet}`, 'AUTH', false);
  }
  if (res.status === 429) {
    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), nowMs, maxDelayMs);
    throw new ProviderError(`${providerId} HTTP 429: ${snippet}`, 'RATE_LIMIT', true, retryAfterMs);
  }
  if (res.status === 408) {
    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), nowMs, maxDelayMs);
    throw new ProviderError(`${providerId} HTTP 408: ${snippet}`, 'TIMEOUT', true, retryAfterMs);
  }
  if (res.status >= 500 && res.status <= 599) {
    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), nowMs, maxDelayMs);
    throw new ProviderError(
      `${providerId} HTTP ${res.status}: ${snippet}`,
      'TRANSIENT',
      true,
      retryAfterMs
    );
  }
  throw new ProviderError(`${providerId} HTTP ${res.status}: ${snippet}`, 'BAD_REQUEST', false);
}

async function readBoundedResponseText(
  response: Response,
  maxResponseBytes: number,
  retryableStatus: boolean,
  attemptSignal: AbortSignal,
  callerSignal?: AbortSignal
): Promise<string> {
  if (response.body === null) {
    const rawText = typeof response.text === 'function' ? await response.text() : '';
    if (callerSignal?.aborted) {
      callerSignal.throwIfAborted();
    }
    if (attemptSignal.aborted) {
      throw new ProviderError('Provider request timed out', 'TIMEOUT', true, undefined, {
        cause: attemptSignal.reason,
      });
    }
    const byteLen = Buffer.byteLength(rawText, 'utf8');
    if (retryableStatus) {
      return byteLen > RETRYABLE_ERROR_SNIPPET_BYTES
        ? Buffer.from(rawText, 'utf8').subarray(0, RETRYABLE_ERROR_SNIPPET_BYTES).toString('utf8')
        : rawText;
    }
    if (byteLen > maxResponseBytes) {
      throw new ProviderError(
        'Provider response exceeded maximum allowed size',
        'BAD_REQUEST',
        false
      );
    }
    return rawText;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const onAttemptAbort = (): void => {
    void reader.cancel().catch(() => {});
  };

  if (attemptSignal.aborted) {
    onAttemptAbort();
  } else {
    attemptSignal.addEventListener('abort', onAttemptAbort, { once: true });
  }

  let bodyText = '';
  try {
    if (retryableStatus) {
      let remaining = RETRYABLE_ERROR_SNIPPET_BYTES;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          bodyText += decoder.decode(slice, { stream: true });
          remaining -= slice.byteLength;
          if (remaining === 0) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      }
    } else {
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxResponseBytes) {
            await reader.cancel().catch(() => {});
            throw new ProviderError(
              'Provider response exceeded maximum allowed size',
              'BAD_REQUEST',
              false
            );
          }
          bodyText += decoder.decode(value, { stream: true });
        }
      }
    }
  } finally {
    attemptSignal.removeEventListener('abort', onAttemptAbort);
    reader.releaseLock();
  }

  if (callerSignal?.aborted) {
    callerSignal.throwIfAborted();
  }
  if (attemptSignal.aborted) {
    throw new ProviderError('Provider request timed out', 'TIMEOUT', true, undefined, {
      cause: attemptSignal.reason,
    });
  }

  bodyText += decoder.decode();
  return bodyText;
}

/**
 * Executes an outbound provider HTTP request with strict ingress bounds validation,
 * `redirect: 'manual'` SSRF blocking, per-attempt timeout covering both headers and
 * bounded UTF-8 body streaming, and cancellable full-jitter exponential backoff.
 */
export async function fetchTextWithRetry<T = RetryHttpResponse>(
  url: string,
  init: RequestInit,
  options?: FetchTextWithRetryOptions<T>
): Promise<T> {
  const policy = options?.retryPolicy;
  const maxAttempts = policy?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseDelayMs = policy?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = policy?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const timeoutMs = policy?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = policy?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be a finite integer >= 1 (got ${String(maxAttempts)})`);
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError(`baseDelayMs must be a finite number >= 0 (got ${String(baseDelayMs)})`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_SLEEP_MS) {
    throw new RangeError(
      `timeoutMs must be finite in (0, ${MAX_SLEEP_MS}] (got ${String(timeoutMs)})`
    );
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_SLEEP_MS) {
    throw new RangeError(
      `maxDelayMs must be finite in (0, ${MAX_SLEEP_MS}] (got ${String(maxDelayMs)})`
    );
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
    throw new RangeError(
      `maxResponseBytes must be a finite safe integer >= 1 (got ${String(maxResponseBytes)})`
    );
  }

  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const sleepFn = policy?.sleepFn ?? cancellableSleep;
  const randomFn = policy?.randomFn ?? Math.random;
  const nowFn = policy?.nowFn ?? Date.now;
  const callerSignal = options?.signal;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    callerSignal?.throwIfAborted();

    const attemptController = new AbortController();
    let timedOut = false;

    const onCallerAbort = (): void => {
      attemptController.abort(
        callerSignal?.reason instanceof Error
          ? callerSignal.reason
          : new DOMException('Aborted', 'AbortError')
      );
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      attemptController.abort(new DOMException('Provider request timed out', 'TimeoutError'));
    }, timeoutMs);

    let retryRes: RetryHttpResponse | undefined;
    let retryableError: ProviderError | undefined;

    try {
      const response = await fetchFn(url, {
        ...init,
        redirect: 'manual',
        signal: attemptController.signal,
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        throw new ProviderError(
          'HTTP redirects are blocked for provider endpoints',
          'SSRF_BLOCKED',
          false
        );
      }

      const bodyText = await readBoundedResponseText(
        response,
        maxResponseBytes,
        isRetryableHttpStatus(response.status),
        attemptController.signal,
        callerSignal
      );

      retryRes = {
        status: response.status,
        headers: response.headers,
        bodyText,
      };
    } catch (err) {
      if (err instanceof ProviderError) {
        if (!err.retryable) throw err;
        retryableError = err;
      } else if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error ? callerSignal.reason : err;
      } else if (timedOut) {
        retryableError = new ProviderError(
          'Provider request timed out',
          'TIMEOUT',
          true,
          undefined,
          { cause: err }
        );
      } else if (options?.failFastOnConnectionRefused === true && isConnectionRefusedError(err)) {
        throw new ProviderError('Provider connection refused', 'TRANSIENT', false, undefined, {
          cause: err,
        });
      } else {
        retryableError = new ProviderError(
          'Transient provider network error',
          'TRANSIENT',
          true,
          undefined,
          { cause: err }
        );
      }
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }

    if (retryRes !== undefined) {
      if (options?.parseResponse) {
        try {
          return options.parseResponse(retryRes, { nowMs: nowFn(), maxDelayMs });
        } catch (parseErr) {
          if (parseErr instanceof ProviderError && parseErr.retryable) {
            retryableError = parseErr;
          } else {
            throw parseErr;
          }
        }
      } else {
        return retryRes as T;
      }
    }

    if (retryableError !== undefined) {
      if (attempt + 1 >= maxAttempts) {
        throw retryableError;
      }
      const delayMs =
        retryableError.retryAfterMs ??
        computeJitteredBackoff(attempt, baseDelayMs, maxDelayMs, randomFn);
      await sleepFn(delayMs, callerSignal);
    }
  }

  throw new ProviderError('Provider request failed after maximum retries', 'TRANSIENT', true);
}
