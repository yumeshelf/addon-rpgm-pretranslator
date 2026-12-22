import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { cancellableSleep } from '../utils/sleep.js';

export interface RenameWithRetryOptions {
  readonly signal?: AbortSignal;
  readonly maxRenameAttempts?: number;
  readonly retryDelayMs?: number;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly renameFn?: (oldPath: string, newPath: string) => Promise<void>;
}

export type WriteFileAtomicOptions = RenameWithRetryOptions;

const RETRYABLE_RENAME_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES']);

function isRetryableRenameError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && RETRYABLE_RENAME_CODES.has(code);
}

/**
 * Computes a lowercase 64-character SHA-256 hex digest of `data`.
 */
export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Renames `oldPath` to `newPath` with bounded linear-backoff retry on transient
 * Windows `EBUSY`/`EPERM`/`EACCES` lock errors.
 */
export async function renameWithRetry(
  oldPath: string,
  newPath: string,
  options?: RenameWithRetryOptions
): Promise<void> {
  const signal = options?.signal;
  const maxRenameAttempts = options?.maxRenameAttempts ?? 5;
  const retryDelayMs = options?.retryDelayMs ?? 50;
  if (!Number.isInteger(maxRenameAttempts) || maxRenameAttempts < 1) {
    throw new RangeError(
      `maxRenameAttempts must be a positive integer >= 1 (got ${String(maxRenameAttempts)})`
    );
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new RangeError(
      `retryDelayMs must be a finite number >= 0 (got ${String(retryDelayMs)})`
    );
  }
  const sleepFn = options?.sleepFn ?? cancellableSleep;
  const renameFn = options?.renameFn ?? fs.rename;

  for (let attempt = 1; attempt <= maxRenameAttempts; attempt++) {
    signal?.throwIfAborted();
    try {
      await renameFn(oldPath, newPath);
      return;
    } catch (err) {
      if (attempt >= maxRenameAttempts || !isRetryableRenameError(err)) {
        throw err;
      }
      await sleepFn(retryDelayMs * attempt, signal);
    }
  }
}

/**
 * Atomically writes `data` to `targetPath` via a unique sibling `.tmp` file
 * opened with `wx`, fsynced before close, and renamed with bounded retry on
 * transient Windows `EBUSY`/`EPERM`/`EACCES` lock errors.
 */
export async function writeFileAtomic(
  targetPath: string,
  data: Buffer | string,
  options?: WriteFileAtomicOptions
): Promise<void> {
  const signal = options?.signal;
  signal?.throwIfAborted();

  const maxRenameAttempts = options?.maxRenameAttempts ?? 5;
  const retryDelayMs = options?.retryDelayMs ?? 50;
  if (!Number.isInteger(maxRenameAttempts) || maxRenameAttempts < 1) {
    throw new RangeError(
      `maxRenameAttempts must be a positive integer >= 1 (got ${String(maxRenameAttempts)})`
    );
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new RangeError(
      `retryDelayMs must be a finite number >= 0 (got ${String(retryDelayMs)})`
    );
  }

  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let handle: fs.FileHandle | null = null;
  let tmpCreated = false;
  let renamed = false;

  try {
    handle = await fs.open(tmpPath, 'wx');
    tmpCreated = true;

    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    await handle.writeFile(payload);
    signal?.throwIfAborted();
    await handle.sync();
    await handle.close();
    handle = null;

    await renameWithRetry(tmpPath, targetPath, {
      signal,
      maxRenameAttempts,
      retryDelayMs,
      sleepFn: options?.sleepFn,
      renameFn: options?.renameFn,
    });
    renamed = true;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {});
      handle = null;
    }
    if (tmpCreated && !renamed) {
      await fs.unlink(tmpPath).catch(() => {});
    }
  }
}

/**
 * Reads up to `maxBytes + 1` bytes from an open file descriptor, looping to handle short reads.
 * Returning `maxBytes + 1` bytes lets callers detect oversize files without reading unbounded data.
 */
export async function readBoundedFromHandle(
  handle: fs.FileHandle,
  maxBytes: number
): Promise<Buffer> {
  const cap = maxBytes + 1;
  const buf = Buffer.allocUnsafe(cap);
  let totalRead = 0;
  while (totalRead < cap) {
    const { bytesRead } = await handle.read(buf, totalRead, cap - totalRead, totalRead);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return buf.subarray(0, totalRead);
}
