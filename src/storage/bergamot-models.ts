import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { ProgressCallback } from '../progress.js';
import { ProviderError } from '../translate/types.js';
import { assertContainedPath, isEnoent, type LstatFn } from '../utils/path-safety.js';
import { MAX_SLEEP_MS } from '../utils/sleep.js';
import { renameWithRetry } from './atomic-fs.js';
import {
  ALLOWED_MODEL_HOSTS,
  BERGAMOT_MODEL_MANIFEST,
  SHA256_HEX_REGEX,
  assertSafeArtifactFilename,
  assertValidPairId,
  type BergamotArtifactSpec,
  type BergamotModelManifestEntry,
} from './bergamot-manifest.js';

export const MAX_REDIRECTS = 5;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const WRITE_BUFFER_SIZE = 256 * 1024;
const PROGRESS_HEARTBEAT_MS = 250;
const CANCEL_TIMEOUT_MS = 2_000;
const VERIFY_READ_CHUNK_SIZE = 256 * 1024;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const O_RDONLY = fsConstants.O_RDONLY;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export type VerifyPairResult =
  | { readonly status: 'ok' }
  | { readonly status: 'missing' }
  | {
      readonly status: 'invalid';
      readonly reason: 'sha256-mismatch' | 'size-mismatch' | 'symlink' | 'non-regular' | 'io-error';
      readonly errorCode?: string;
      readonly cause?: unknown;
    };

export interface ResolvedBergamotPair {
  readonly pairId: string;
  readonly pairDir: string;
  readonly entry: BergamotModelManifestEntry;
  readonly source: 'shared' | 'local' | 'downloaded';
}

export interface FetchWithAllowlistedRedirectsOptions {
  readonly requestTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly pairId?: string;
  readonly filename?: string;
}

export interface ResolveBergamotModelsOptions {
  readonly pairIds: readonly string[];
  readonly addonDataDir: string;
  readonly sharedModelsDir?: string;
  readonly catalog?: readonly BergamotModelManifestEntry[];
  readonly fetchFn?: typeof fetch;
  readonly lstatFn?: LstatFn;
  /** Internal test seam only; never wire to CLI flags or env vars. */
  readonly openFn?: typeof fs.open;
  /** Direct callers outside `actions.ts` must supply a redacting `warnFn`. */
  readonly warnFn?: (message: string) => void;
  readonly progress?: ProgressCallback;
  readonly signal?: AbortSignal;
  readonly nowFn?: () => number;
  readonly requestTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return undefined;
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(typeof reason === 'string' ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

function validateTimeoutMs(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0 || value > MAX_SLEEP_MS) {
    throw new RangeError(
      `${name} must be a finite number in (0, ${MAX_SLEEP_MS}] (got ${String(value)})`
    );
  }
  return value;
}

function validateCatalogEntry(pairId: string, entry: BergamotModelManifestEntry): void {
  try {
    assertValidPairId(pairId);
    assertValidPairId(entry.pairId);
  } catch (err) {
    throw new ProviderError(
      `Invalid Bergamot model pair identifier: ${err instanceof Error ? err.message : String(err)}`,
      'MODEL_VERIFICATION_FAILED',
      false,
      undefined,
      { cause: err }
    );
  }
  if (entry.pairId !== pairId) {
    throw new ProviderError(
      `Bergamot catalog entry pairId mismatch ("${entry.pairId}" !== "${pairId}")`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }
  if (!Array.isArray(entry.artifacts) || entry.artifacts.length === 0) {
    throw new ProviderError(
      `Bergamot catalog entry "${pairId}" has no artifacts`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }

  const seenFilenames = new Set<string>();
  const roles = new Set<string>();
  let summedBytes = 0;

  for (const artifact of entry.artifacts) {
    try {
      assertSafeArtifactFilename(artifact.filename);
    } catch (err) {
      throw new ProviderError(
        `Unsafe Bergamot artifact filename in "${pairId}": ${err instanceof Error ? err.message : String(err)}`,
        'MODEL_VERIFICATION_FAILED',
        false,
        undefined,
        { cause: err }
      );
    }
    if (seenFilenames.has(artifact.filename)) {
      throw new ProviderError(
        `Duplicate Bergamot artifact filename "${artifact.filename}" in "${pairId}"`,
        'MODEL_VERIFICATION_FAILED',
        false
      );
    }
    seenFilenames.add(artifact.filename);
    roles.add(artifact.role);

    if (!SHA256_HEX_REGEX.test(artifact.sha256)) {
      throw new ProviderError(
        `Invalid SHA-256 digest in Bergamot catalog for ${pairId}/${artifact.filename}`,
        'MODEL_VERIFICATION_FAILED',
        false
      );
    }
    if (!Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0) {
      throw new ProviderError(
        `Invalid byte size in Bergamot catalog for ${pairId}/${artifact.filename}`,
        'MODEL_VERIFICATION_FAILED',
        false
      );
    }
    summedBytes += artifact.bytes;
  }

  const hasModel = roles.has('model');
  const hasVocab = roles.has('vocab') || (roles.has('srcvocab') && roles.has('trgvocab'));
  if (!hasModel || !hasVocab) {
    throw new ProviderError(
      `Bergamot catalog entry "${pairId}" is missing required model or vocab artifact roles`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }
  if (entry.totalBytes !== summedBytes) {
    throw new ProviderError(
      `Bergamot catalog entry "${pairId}" totalBytes mismatch (${entry.totalBytes} !== ${summedBytes})`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }
}

/**
 * Validates that a model download URL uses HTTPS without embedded credentials or custom ports,
 * and targets an allowlisted host.
 */
export function assertAllowlistedHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new ProviderError(
      'Invalid Bergamot model download URL',
      'MODEL_VERIFICATION_FAILED',
      false,
      undefined,
      { cause: err }
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new ProviderError(
      `Disallowed model URL protocol (${parsed.protocol})`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }
  if (parsed.username || parsed.password) {
    throw new ProviderError(
      'Disallowed credentials in model URL',
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }
  if (parsed.port !== '') {
    throw new ProviderError(
      `Disallowed non-default model URL port (${parsed.port})`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }
  if (!ALLOWED_MODEL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new ProviderError(
      `Disallowed model host (${parsed.hostname})`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }
  return parsed;
}

/**
 * Runs a stream cancellation callback with a bounded timeout whose timer is `.unref()`ed
 * and cleared in `finally`, swallowing synchronous throws and async rejections.
 */
export async function cancelStreamBounded(
  cancelFn: () => Promise<unknown> | void,
  timeoutMs = CANCEL_TIMEOUT_MS
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    const cancelPromise = Promise.resolve().then(cancelFn).catch(() => {});
    await Promise.race([cancelPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Fetches a model artifact over HTTPS with manual allowlisted redirect enforcement,
 * per-hop header timeout, `Accept-Encoding: identity`, and bounded response body cancellation.
 */
export async function fetchWithAllowlistedRedirects(
  fetchImpl: typeof fetch,
  initialUrl: string,
  downloadController: AbortController,
  options?: FetchWithAllowlistedRedirectsOptions
): Promise<Response> {
  const requestTimeoutMs = validateTimeoutMs(
    options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    'requestTimeoutMs'
  );
  // Validate idleTimeoutMs up front when supplied
  if (options?.idleTimeoutMs !== undefined) {
    validateTimeoutMs(options.idleTimeoutMs, 'idleTimeoutMs');
  }
  const label =
    options?.pairId && options?.filename
      ? `${options.pairId}/${options.filename}`
      : options?.pairId ?? options?.filename ?? 'model-artifact';

  let currentUrl = assertAllowlistedHttpsUrl(initialUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    downloadController.signal.throwIfAborted();
    let hopTimer: ReturnType<typeof setTimeout> | undefined;
    let response: Response;
    try {
      hopTimer = setTimeout(() => {
        if (!downloadController.signal.aborted) {
          downloadController.abort(
            new ProviderError(
              `Timed out waiting for headers (${label}, hop ${hop}, ${requestTimeoutMs}ms)`,
              'TIMEOUT',
              true
            )
          );
        }
      }, requestTimeoutMs);
      response = await fetchImpl(currentUrl.href, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'Accept-Encoding': 'identity' },
        signal: downloadController.signal,
      });
    } catch (err) {
      if (downloadController.signal.aborted) {
        throw toAbortError(downloadController.signal.reason);
      }
      if (err instanceof ProviderError) {
        throw err;
      }
      throw new ProviderError(
        `Network error while downloading Bergamot artifact (${label}, hop ${hop})`,
        'TRANSIENT',
        true,
        undefined,
        { cause: err }
      );
    } finally {
      if (hopTimer !== undefined) {
        clearTimeout(hopTimer);
        hopTimer = undefined;
      }
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      await cancelStreamBounded(() => response.body?.cancel(), CANCEL_TIMEOUT_MS);
      if (hop >= MAX_REDIRECTS) {
        throw new ProviderError(
          `Exceeded maximum redirects (${MAX_REDIRECTS}) while downloading Bergamot artifact (${label}, hop ${hop})`,
          'MODEL_VERIFICATION_FAILED',
          false
        );
      }
      const rawLocation = response.headers.get('location')?.trim();
      if (!rawLocation) {
        throw new ProviderError(
          `Missing Location header on HTTP ${response.status} redirect (${label}, hop ${hop})`,
          'MODEL_VERIFICATION_FAILED',
          false
        );
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(rawLocation, currentUrl);
      } catch (err) {
        throw new ProviderError(
          `Invalid redirect Location URL on HTTP ${response.status} (${label}, hop ${hop})`,
          'MODEL_VERIFICATION_FAILED',
          false,
          undefined,
          { cause: err }
        );
      }
      currentUrl = assertAllowlistedHttpsUrl(nextUrl.href);
      continue;
    }

    if (!response.ok) {
      await cancelStreamBounded(() => response.body?.cancel(), CANCEL_TIMEOUT_MS);
      const retryable = response.status >= 500 || response.status === 429;
      throw new ProviderError(
        `Failed to download Bergamot artifact (${label}, HTTP ${response.status})`,
        retryable ? 'TRANSIENT' : 'MODEL_VERIFICATION_FAILED',
        retryable
      );
    }

    return response;
  }

  throw new ProviderError(
    `Exceeded maximum redirects (${MAX_REDIRECTS}) while downloading Bergamot artifact (${label})`,
    'MODEL_VERIFICATION_FAILED',
    false
  );
}

/**
 * Strictly read-only verification of an installed Bergamot model pair directory.
 * Validates catalog invariants before filesystem checks, then verifies containment,
 * symlink/regular-file status, size, and descriptor-bound streaming SHA-256 digests.
 */
export async function verifyInstalledPairDir(
  rootDir: string,
  pairId: string,
  entry: BergamotModelManifestEntry,
  lstatFn: LstatFn = fs.lstat
): Promise<VerifyPairResult> {
  // (i) Catalog/identifier validation strictly before any filesystem check
  validateCatalogEntry(pairId, entry);

  // (ii) pairDir containment and regular directory check
  const pairDir = path.join(rootDir, pairId);
  try {
    await assertContainedPath(rootDir, pairDir, { lstatFn });
  } catch (err) {
    if (isEnoent(err)) {
      return { status: 'missing' };
    }
    const code = getErrnoCode(err);
    const msg = err instanceof Error ? err.message : '';
    if (code === 'ELOOP' || msg.toLowerCase().includes('symbolic link')) {
      return { status: 'invalid', reason: 'symlink', errorCode: code, cause: err };
    }
    return { status: 'invalid', reason: 'io-error', errorCode: code, cause: err };
  }

  let pairStats: Stats;
  try {
    pairStats = await lstatFn(pairDir);
  } catch (err) {
    if (isEnoent(err)) {
      return { status: 'missing' };
    }
    return { status: 'invalid', reason: 'io-error', errorCode: getErrnoCode(err), cause: err };
  }
  if (pairStats.isSymbolicLink()) {
    return { status: 'invalid', reason: 'symlink' };
  }
  if (!pairStats.isDirectory()) {
    return { status: 'invalid', reason: 'non-regular' };
  }

  // (iii) Per-artifact containment, regular-file, size, and descriptor-bound SHA-256 verification
  for (const artifact of entry.artifacts) {
    const targetPath = path.join(pairDir, artifact.filename);
    try {
      await assertContainedPath(rootDir, targetPath, { lstatFn });
    } catch (err) {
      if (isEnoent(err)) {
        return { status: 'missing' };
      }
      const code = getErrnoCode(err);
      const msg = err instanceof Error ? err.message : '';
      if (code === 'ELOOP' || msg.toLowerCase().includes('symbolic link')) {
        return { status: 'invalid', reason: 'symlink', errorCode: code, cause: err };
      }
      return { status: 'invalid', reason: 'io-error', errorCode: code, cause: err };
    }

    let fileStats: Stats;
    try {
      fileStats = await lstatFn(targetPath);
    } catch (err) {
      if (isEnoent(err)) {
        return { status: 'missing' };
      }
      return { status: 'invalid', reason: 'io-error', errorCode: getErrnoCode(err), cause: err };
    }

    if (fileStats.isSymbolicLink()) {
      return { status: 'invalid', reason: 'symlink' };
    }
    if (!fileStats.isFile()) {
      return { status: 'invalid', reason: 'non-regular' };
    }
    if (fileStats.size !== artifact.bytes) {
      return { status: 'invalid', reason: 'size-mismatch' };
    }

    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(targetPath, O_RDONLY | O_NOFOLLOW);
      const fdStats = await handle.stat();
      if (fdStats.isSymbolicLink()) {
        return { status: 'invalid', reason: 'symlink' };
      }
      if (!fdStats.isFile()) {
        return { status: 'invalid', reason: 'non-regular' };
      }
      if (fdStats.size !== artifact.bytes) {
        return { status: 'invalid', reason: 'size-mismatch' };
      }

      const hash = createHash('sha256');
      const readBuf = Buffer.allocUnsafe(Math.min(VERIFY_READ_CHUNK_SIZE, Math.max(1, artifact.bytes)));
      let totalRead = 0;

      while (true) {
        const remaining = artifact.bytes - totalRead;
        const toRead = remaining > 0 ? Math.min(readBuf.length, remaining) : 1;
        const { bytesRead } = await handle.read(readBuf, 0, toRead, totalRead);
        if (bytesRead === 0) {
          break;
        }
        totalRead += bytesRead;
        if (totalRead > artifact.bytes) {
          return { status: 'invalid', reason: 'size-mismatch' };
        }
        hash.update(readBuf.subarray(0, bytesRead));
      }

      if (totalRead !== artifact.bytes) {
        return { status: 'invalid', reason: 'size-mismatch' };
      }

      const actualDigest = hash.digest('hex');
      if (actualDigest !== artifact.sha256) {
        return { status: 'invalid', reason: 'sha256-mismatch' };
      }
    } catch (err) {
      if (isEnoent(err)) {
        return { status: 'missing' };
      }
      const code = getErrnoCode(err);
      if (code === 'ELOOP') {
        return { status: 'invalid', reason: 'symlink', errorCode: 'ELOOP', cause: err };
      }
      return { status: 'invalid', reason: 'io-error', errorCode: code, cause: err };
    } finally {
      if (handle !== null) {
        await handle.close().catch(() => {});
      }
    }
  }

  return { status: 'ok' };
}

async function writeAllToHandle(handle: fs.FileHandle, buf: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < buf.byteLength) {
    const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset);
    if (bytesWritten <= 0) {
      throw new ProviderError(
        'Short write returned 0 bytes while saving model artifact',
        'TRANSIENT',
        true
      );
    }
    offset += bytesWritten;
  }
}

function formatContentEncodingHint(filename: string, contentEncoding: string | null): string {
  if (!filename.endsWith('.gz') || !contentEncoding) {
    return '';
  }
  return ` (HTTP Content-Encoding: ${contentEncoding} may have decompressed the .gz artifact)`;
}

function formatInvalidWarning(
  scope: string,
  pairId: string,
  result: Extract<VerifyPairResult, { status: 'invalid' }>
): string {
  const codeSuffix = result.errorCode ? `, code=${result.errorCode}` : '';
  return `Warning: ${scope} Bergamot model "${pairId}" failed verification (reason=${result.reason}${codeSuffix}); falling back to next source.`;
}

async function ensureRegularDirectory(
  dirPath: string,
  errorMessage: string,
  lstatFn: LstatFn
): Promise<void> {
  let stats: Stats | null = null;
  try {
    stats = await lstatFn(dirPath);
  } catch (err) {
    if (!isEnoent(err)) {
      throw err;
    }
  }
  if (stats !== null) {
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new ProviderError(errorMessage, 'MODEL_VERIFICATION_FAILED', false);
    }
    return;
  }
  await fs.mkdir(dirPath, { recursive: true });
  const createdStats = await lstatFn(dirPath);
  if (createdStats.isSymbolicLink() || !createdStats.isDirectory()) {
    throw new ProviderError(errorMessage, 'MODEL_VERIFICATION_FAILED', false);
  }
}

interface DownloadProgressState {
  downloadedBytes: number;
  readonly totalBytes: number;
  lastEmittedPercent: number;
  lastEmittedAt: number;
  readonly nowFn: () => number;
  readonly progress?: ProgressCallback;
}

function emitDownloadProgress(
  state: DownloadProgressState,
  step: string,
  force = false
): void {
  if (!state.progress) {
    return;
  }
  const fraction = state.totalBytes > 0 ? state.downloadedBytes / state.totalBytes : 1;
  const nextPercent = Math.min(9, Math.max(2, 2 + Math.floor(fraction * 7)));
  const now = state.nowFn();
  if (!force && nextPercent === state.lastEmittedPercent && now - state.lastEmittedAt < PROGRESS_HEARTBEAT_MS) {
    return;
  }
  state.lastEmittedPercent = nextPercent;
  state.lastEmittedAt = now;
  state.progress({ percent: nextPercent, step });
}

async function downloadArtifactToFile(params: {
  readonly pairId: string;
  readonly artifact: BergamotArtifactSpec;
  readonly targetPath: string;
  readonly fetchFn: typeof fetch;
  readonly openFn: typeof fs.open;
  readonly callerSignal?: AbortSignal;
  readonly requestTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly progressState: DownloadProgressState;
}): Promise<void> {
  const {
    pairId,
    artifact,
    targetPath,
    fetchFn,
    openFn,
    callerSignal,
    requestTimeoutMs,
    idleTimeoutMs,
    progressState,
  } = params;

  const downloadController = new AbortController();
  const onCallerAbort = (): void => {
    downloadController.abort(callerSignal?.reason);
  };

  if (callerSignal?.aborted) {
    downloadController.abort(callerSignal.reason);
    callerSignal.throwIfAborted();
  }
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let handle: fs.FileHandle | null = null;
  let tmpCreated = false;
  let renamed = false;
  let streamFinished = false;

  try {
    const response = await fetchWithAllowlistedRedirects(
      fetchFn,
      artifact.url,
      downloadController,
      {
        requestTimeoutMs,
        idleTimeoutMs,
        pairId,
        filename: artifact.filename,
      }
    );

    if (response.body === null) {
      throw new ProviderError(
        `Empty response body while downloading Bergamot artifact (${pairId}/${artifact.filename}, HTTP ${response.status})`,
        'TRANSIENT',
        true
      );
    }

    const contentEncoding = response.headers.get('content-encoding');
    reader = response.body.getReader();

    handle = await openFn(tmpPath, 'wx');
    tmpCreated = true;

    const hash = createHash('sha256');
    const writeBuffer = Buffer.allocUnsafe(WRITE_BUFFER_SIZE);
    let bufferedLength = 0;
    let artifactBytes = 0;

    const abortDownload = (err: unknown): void => {
      if (!downloadController.signal.aborted) {
        downloadController.abort(err);
      }
    };

    const readNextWithIdleTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (downloadController.signal.aborted) {
        throw toAbortError(downloadController.signal.reason);
      }
      const readPromise = reader!.read();
      readPromise.catch(() => {});

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      try {
        const abortOrTimeout = new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(toAbortError(downloadController.signal.reason));
            // Do NOT call reader.cancel() here; outer finally owns bounded,
            // sync-throw-safe cancellation via cancelStreamBounded().
          };
          if (downloadController.signal.aborted) {
            onAbort();
            return;
          }
          downloadController.signal.addEventListener('abort', onAbort, { once: true });
          idleTimer = setTimeout(() => {
            downloadController.abort(
              new ProviderError(
                `Model download stream stalled (${pairId}/${artifact.filename}, ${idleTimeoutMs}ms)`,
                'TIMEOUT',
                true
              )
            );
          }, idleTimeoutMs);
        });

        const result = await Promise.race([abortOrTimeout, readPromise]);
        if (downloadController.signal.aborted) {
          throw toAbortError(downloadController.signal.reason);
        }
        return result;
      } finally {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
        }
        if (onAbort) {
          downloadController.signal.removeEventListener('abort', onAbort);
        }
      }
    };

    while (true) {
      const { done, value } = await readNextWithIdleTimeout();
      if (done) {
        streamFinished = true;
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }

      artifactBytes += value.byteLength;
      if (artifactBytes > artifact.bytes) {
        const hint = formatContentEncodingHint(artifact.filename, contentEncoding);
        const overflowErr = new ProviderError(
          `Bergamot artifact exceeded expected byte size (${pairId}/${artifact.filename}: ${artifactBytes} > ${artifact.bytes})${hint}`,
          'MODEL_VERIFICATION_FAILED',
          false
        );
        abortDownload(overflowErr);
        throw overflowErr;
      }

      const chunkView = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      hash.update(chunkView);

      try {
        if (chunkView.byteLength >= WRITE_BUFFER_SIZE) {
          if (bufferedLength > 0) {
            await writeAllToHandle(handle, writeBuffer.subarray(0, bufferedLength));
            bufferedLength = 0;
          }
          await writeAllToHandle(handle, chunkView);
        } else {
          if (bufferedLength + chunkView.byteLength > WRITE_BUFFER_SIZE) {
            await writeAllToHandle(handle, writeBuffer.subarray(0, bufferedLength));
            bufferedLength = 0;
          }
          writeBuffer.set(chunkView, bufferedLength);
          bufferedLength += chunkView.byteLength;
        }
      } catch (writeErr) {
        abortDownload(writeErr);
        throw writeErr;
      }

      progressState.downloadedBytes += chunkView.byteLength;
      emitDownloadProgress(progressState, `Downloading Bergamot model ${pairId}`);
    }

    if (bufferedLength > 0) {
      try {
        await writeAllToHandle(handle, writeBuffer.subarray(0, bufferedLength));
        bufferedLength = 0;
      } catch (writeErr) {
        abortDownload(writeErr);
        throw writeErr;
      }
    }

    if (artifactBytes !== artifact.bytes) {
      throw new ProviderError(
        `Bergamot artifact size mismatch (${pairId}/${artifact.filename}: ${artifactBytes} !== ${artifact.bytes})`,
        'MODEL_VERIFICATION_FAILED',
        false
      );
    }

    const actualSha256 = hash.digest('hex');
    if (actualSha256 !== artifact.sha256) {
      const hint = formatContentEncodingHint(artifact.filename, contentEncoding);
      throw new ProviderError(
        `SHA-256 mismatch for Bergamot artifact (${pairId}/${artifact.filename}: expected ${artifact.sha256}, got ${actualSha256})${hint}`,
        'MODEL_VERIFICATION_FAILED',
        false
      );
    }

    try {
      await handle.sync();
      await handle.close();
      handle = null;
    } catch (ioErr) {
      abortDownload(ioErr);
      throw ioErr;
    }

    downloadController.signal.throwIfAborted();
    await renameWithRetry(tmpPath, targetPath, { signal: downloadController.signal });
    renamed = true;

    emitDownloadProgress(progressState, `Downloaded ${pairId}/${artifact.filename}`, true);
  } finally {
    callerSignal?.removeEventListener('abort', onCallerAbort);
    if (reader !== null) {
      try {
        if (!streamFinished) {
          await cancelStreamBounded(() => reader!.cancel(), CANCEL_TIMEOUT_MS);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Best-effort lock release
        }
      }
    }
    if (handle !== null) {
      await handle.close().catch(() => {});
      handle = null;
    }
    if (tmpCreated && !renamed) {
      try {
        await fs.unlink(tmpPath);
      } catch (err) {
        if (!isEnoent(err)) {
          // Best-effort temp cleanup
        }
      }
    }
  }
}

/**
 * Resolves required Bergamot model pairs deterministically:
 * Step A: One-way read-only `--shared-models-dir` lookup (no mutation, zero OS guessing).
 * Step B: Local `<addonDataDir>/bergamot-models/<pairId>` reuse (no mkdir on miss).
 * Step C: Verified on-demand HTTPS download into `<addonDataDir>/bergamot-models/<pairId>`.
 */
export async function resolveBergamotModelDirs(
  options: ResolveBergamotModelsOptions
): Promise<ResolvedBergamotPair[]> {
  const catalog = options.catalog ?? BERGAMOT_MODEL_MANIFEST;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const lstatFn = options.lstatFn ?? fs.lstat;
  const openFn = options.openFn ?? fs.open;
  const warnFn = options.warnFn;
  const nowFn = options.nowFn ?? (() => performance.now());
  const requestTimeoutMs = validateTimeoutMs(
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    'requestTimeoutMs'
  );
  const idleTimeoutMs = validateTimeoutMs(
    options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    'idleTimeoutMs'
  );
  const localModelsRoot = path.join(options.addonDataDir, 'bergamot-models');

  const resolvedMap = new Map<string, ResolvedBergamotPair>();
  const pendingDownloads: Array<{ pairId: string; entry: BergamotModelManifestEntry }> = [];

  // Validate catalog entries first
  const pairEntries = options.pairIds.map((pairId) => {
    const entry = catalog.find((item) => item.pairId === pairId);
    if (!entry) {
      throw new ProviderError(
        `Bergamot model pair "${pairId}" is not present in the model catalog`,
        'UNSUPPORTED_LANGUAGE_PAIR',
        false
      );
    }
    validateCatalogEntry(pairId, entry);
    return { pairId, entry };
  });

  // Step A: One-way read-only sharedModelsDir lookup
  const afterStepA: Array<{ pairId: string; entry: BergamotModelManifestEntry }> = [];
  for (const item of pairEntries) {
    options.signal?.throwIfAborted();
    if (options.sharedModelsDir) {
      const result = await verifyInstalledPairDir(
        options.sharedModelsDir,
        item.pairId,
        item.entry,
        lstatFn
      );
      if (result.status === 'ok') {
        resolvedMap.set(item.pairId, {
          pairId: item.pairId,
          pairDir: path.join(options.sharedModelsDir, item.pairId),
          entry: item.entry,
          source: 'shared',
        });
        continue;
      }
      if (result.status === 'invalid') {
        warnFn?.(formatInvalidWarning('Shared', item.pairId, result));
      }
    }
    afterStepA.push(item);
  }

  // Step B: Local cache reuse (never creates directories on ENOENT)
  if (afterStepA.length > 0) {
    let addonDataDirStats: Stats | null = null;
    try {
      addonDataDirStats = await lstatFn(options.addonDataDir);
    } catch (err) {
      if (isEnoent(err)) {
        addonDataDirStats = null;
      } else {
        throw err;
      }
    }

    if (addonDataDirStats !== null) {
      if (addonDataDirStats.isSymbolicLink() || !addonDataDirStats.isDirectory()) {
        throw new ProviderError(
          'addonDataDir must be a regular directory (not a symlink or file)',
          'MODEL_VERIFICATION_FAILED',
          false
        );
      }

      let localModelsRootStats: Stats | null = null;
      try {
        localModelsRootStats = await lstatFn(localModelsRoot);
      } catch (err) {
        if (isEnoent(err)) {
          localModelsRootStats = null;
        } else {
          throw err;
        }
      }

      if (localModelsRootStats !== null) {
        if (localModelsRootStats.isSymbolicLink() || !localModelsRootStats.isDirectory()) {
          throw new ProviderError(
            'Local Bergamot model cache directory (bergamot-models) must be a regular directory (not a symlink or file)',
            'MODEL_VERIFICATION_FAILED',
            false
          );
        }

        for (const item of afterStepA) {
          options.signal?.throwIfAborted();
          const result = await verifyInstalledPairDir(
            localModelsRoot,
            item.pairId,
            item.entry,
            lstatFn
          );
          if (result.status === 'ok') {
            resolvedMap.set(item.pairId, {
              pairId: item.pairId,
              pairDir: path.join(localModelsRoot, item.pairId),
              entry: item.entry,
              source: 'local',
            });
            continue;
          }
          if (result.status === 'invalid') {
            warnFn?.(formatInvalidWarning('Local cached', item.pairId, result));
          }
          pendingDownloads.push(item);
        }
      } else {
        pendingDownloads.push(...afterStepA);
      }
    } else {
      pendingDownloads.push(...afterStepA);
    }
  }

  // Step C: On-demand download of missing/invalid pairs
  if (pendingDownloads.length > 0) {
    options.signal?.throwIfAborted();

    await ensureRegularDirectory(
      options.addonDataDir,
      'addonDataDir must be a regular directory (not a symlink or file)',
      lstatFn
    );
    await assertContainedPath(options.addonDataDir, localModelsRoot, { lstatFn });
    await ensureRegularDirectory(
      localModelsRoot,
      'Local Bergamot model cache directory (bergamot-models) must be a regular directory (not a symlink or file)',
      lstatFn
    );

    const totalDownloadBytes = pendingDownloads.reduce((sum, item) => sum + item.entry.totalBytes, 0);
    const progressState: DownloadProgressState = {
      downloadedBytes: 0,
      totalBytes: totalDownloadBytes,
      lastEmittedPercent: -1,
      lastEmittedAt: 0,
      nowFn,
      progress: options.progress,
    };

    for (const item of pendingDownloads) {
      options.signal?.throwIfAborted();
      const pairDir = path.join(localModelsRoot, item.pairId);
      await assertContainedPath(localModelsRoot, pairDir, { lstatFn });
      await ensureRegularDirectory(
        pairDir,
        `Bergamot model directory for "${item.pairId}" must be a regular directory (not a symlink or file)`,
        lstatFn
      );

      for (const artifact of item.entry.artifacts) {
        options.signal?.throwIfAborted();
        const targetPath = path.join(pairDir, artifact.filename);
        await assertContainedPath(localModelsRoot, targetPath, { lstatFn });

        await downloadArtifactToFile({
          pairId: item.pairId,
          artifact,
          targetPath,
          fetchFn,
          openFn,
          callerSignal: options.signal,
          requestTimeoutMs,
          idleTimeoutMs,
          progressState,
        });
      }

      resolvedMap.set(item.pairId, {
        pairId: item.pairId,
        pairDir,
        entry: item.entry,
        source: 'downloaded',
      });
    }
  }

  return options.pairIds.map((pairId) => resolvedMap.get(pairId)!);
}
