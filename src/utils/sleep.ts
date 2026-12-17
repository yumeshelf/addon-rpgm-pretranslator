export const MAX_SLEEP_MS = 2_147_483_647;

/**
 * Sleeps for `ms` milliseconds while respecting `AbortSignal`, clearing its timer
 * immediately on abort and detaching its `'abort'` listener on normal completion.
 */
export function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
    );
  }
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_SLEEP_MS) {
    return Promise.reject(
      new RangeError(
        `sleep duration must be a finite number in [0, ${MAX_SLEEP_MS}] (got ${String(ms)})`
      )
    );
  }
  if (ms === 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
