import { createHash } from 'node:crypto';
import { constants as fsConstants, type ReadStream, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { finished } from 'node:stream/promises';
import type { ProgressCallback } from '../progress.js';
import { isWhitelistedRpgmDataFile, type RpgmLayoutKind } from '../rpgm/layout.js';
import {
  assertContainedPath,
  isEnoent,
  type LstatFn,
  type RealpathFn,
} from '../utils/path-safety.js';
import { FORBIDDEN_KEYS } from '../utils/validation.js';
import { readBoundedFromHandle, writeFileAtomic } from './atomic-fs.js';

export const MAX_BACKUP_MANIFEST_BYTES = 65_536;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export interface LegacyV1BackupFileEntry {
  readonly size: number;
  readonly sha256: string;
}

export interface LegacyV1BackupManifest {
  readonly schemaVersion: 1;
  readonly gameHash: string;
  readonly layout: 'data' | 'www/data';
  readonly files: Readonly<Record<string, LegacyV1BackupFileEntry>>;
}

export interface MigrateLegacyV1BackupResult {
  readonly migrated: boolean;
  readonly restoredFiles: number;
}

export type LegacyManifestReadFileFn = (
  filePath: string,
  options?: { readonly signal?: AbortSignal }
) => Promise<Buffer>;

export type LegacyCreateReadStreamFn = (
  filePath: string,
  options?: { readonly signal?: AbortSignal }
) => NodeJS.ReadableStream;

export type LegacyRmFn = (
  targetPath: string,
  options?: {
    readonly recursive?: boolean;
    readonly force?: boolean;
    readonly maxRetries?: number;
    readonly retryDelay?: number;
  }
) => Promise<void>;

export interface MigrateLegacyV1BackupOptions {
  readonly gameDir: string;
  readonly addonDataDir: string;
  readonly gameHash: string;
  readonly detectedLayout: RpgmLayoutKind;
  readonly progress?: ProgressCallback;
  readonly warnFn?: (message: string) => void;
  readonly signal?: AbortSignal;
  readonly lstatFn?: LstatFn;
  readonly realpathFn?: RealpathFn;
  /** Optional test seam scoped strictly to reading `manifest.json`. */
  readonly readFileFn?: LegacyManifestReadFileFn;
  /** Optional test seam scoped strictly to streaming backup entry files. */
  readonly createReadStreamFn?: LegacyCreateReadStreamFn;
  readonly writeFileAtomicFn?: typeof writeFileAtomic;
  readonly rmFn?: LegacyRmFn;
}

type MigrationPhase = 'Phase 1 verify' | 'Phase 2 restore' | 'Phase 3 cleanup';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return err instanceof Error && err.name === 'AbortError';
}

function formatMigrationError(phase: MigrationPhase, detail: string, fileName?: string): string {
  const target = fileName !== undefined ? ` (${fileName})` : '';
  return `Legacy v1 backup migration failed during ${phase}${target}: ${detail}`;
}

function wrapPhaseError(
  phase: MigrationPhase,
  err: unknown,
  detail: string,
  fileName?: string,
  signal?: AbortSignal
): Error {
  if (isAbortError(err, signal)) {
    return err instanceof Error ? err : new DOMException('The operation was aborted.', 'AbortError');
  }
  const message = err instanceof Error ? err.message : String(err);
  return new Error(formatMigrationError(phase, `${detail}: ${message}`, fileName), {
    cause: err,
  });
}

function assertNoPrototypePollution(
  value: unknown,
  seen: Set<object> = new Set<object>()
): void {
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(
      formatMigrationError('Phase 1 verify', 'symbol keys are forbidden in manifest.json')
    );
  }

  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(
        formatMigrationError(
          'Phase 1 verify',
          `forbidden prototype-pollution key "${key}" in manifest.json`
        )
      );
    }
    if (Array.isArray(value) && key === 'length') {
      continue;
    }
    assertNoPrototypePollution((value as Record<string, unknown>)[key], seen);
  }
}

async function readManifestBytes(
  manifestPath: string,
  readFileFn: LegacyManifestReadFileFn | undefined,
  signal?: AbortSignal
): Promise<Buffer> {
  if (readFileFn !== undefined) {
    const raw = await readFileFn(manifestPath, { signal });
    if (raw.byteLength > MAX_BACKUP_MANIFEST_BYTES) {
      throw new Error(
        formatMigrationError(
          'Phase 1 verify',
          `manifest.json exceeded maximum size of ${MAX_BACKUP_MANIFEST_BYTES} bytes`
        )
      );
    }
    return raw;
  }

  const flags =
    fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const handle = await fs.open(manifestPath, flags);
  try {
    const fdStats = await handle.stat();
    if (fdStats.isSymbolicLink() || !fdStats.isFile() || fdStats.size > MAX_BACKUP_MANIFEST_BYTES) {
      throw new Error(
        formatMigrationError(
          'Phase 1 verify',
          `manifest.json must be a regular file within ${MAX_BACKUP_MANIFEST_BYTES} bytes`
        )
      );
    }
    const raw = await readBoundedFromHandle(handle, MAX_BACKUP_MANIFEST_BYTES);
    if (raw.byteLength > MAX_BACKUP_MANIFEST_BYTES) {
      throw new Error(
        formatMigrationError(
          'Phase 1 verify',
          `manifest.json exceeded maximum size of ${MAX_BACKUP_MANIFEST_BYTES} bytes during read`
        )
      );
    }
    return raw;
  } finally {
    await handle.close().catch(() => {});
  }
}

interface ParsedManifest {
  readonly layout: 'data' | 'www/data';
  readonly entries: ReadonlyMap<string, LegacyV1BackupFileEntry>;
}

function parseAndValidateManifest(
  raw: Buffer,
  expectedGameHash: string,
  detectedLayout: RpgmLayoutKind
): ParsedManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    throw new Error(
      formatMigrationError(
        'Phase 1 verify',
        `manifest.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
      ),
      { cause: err }
    );
  }

  assertNoPrototypePollution(parsed);

  if (!isPlainObject(parsed)) {
    throw new Error(formatMigrationError('Phase 1 verify', 'manifest.json must be a plain object'));
  }

  if (parsed.schemaVersion !== 1) {
    throw new Error(
      formatMigrationError(
        'Phase 1 verify',
        `unsupported manifest.json schemaVersion (expected 1, got ${String(parsed.schemaVersion)})`
      )
    );
  }

  if (typeof parsed.gameHash !== 'string' || parsed.gameHash !== expectedGameHash) {
    throw new Error(
      formatMigrationError('Phase 1 verify', 'manifest.json gameHash does not match this game')
    );
  }

  if (parsed.layout !== 'data' && parsed.layout !== 'www/data') {
    throw new Error(
      formatMigrationError(
        'Phase 1 verify',
        `manifest.json layout must be "data" or "www/data" (got ${String(parsed.layout)})`
      )
    );
  }

  if (parsed.layout !== detectedLayout) {
    throw new Error(
      formatMigrationError(
        'Phase 1 verify',
        `manifest.json layout "${parsed.layout}" does not match detected game layout "${detectedLayout}"`
      )
    );
  }

  if (!isPlainObject(parsed.files)) {
    throw new Error(
      formatMigrationError('Phase 1 verify', 'manifest.json files must be a plain object')
    );
  }

  const fileKeys = Object.keys(parsed.files);
  if (fileKeys.length === 0) {
    throw new Error(
      formatMigrationError('Phase 1 verify', 'manifest.json files must not be empty')
    );
  }

  const entries = new Map<string, LegacyV1BackupFileEntry>();
  for (const fileName of fileKeys) {
    if (!isWhitelistedRpgmDataFile(fileName)) {
      throw new Error(
        formatMigrationError(
          'Phase 1 verify',
          'manifest.json contains non-whitelisted or unsafe filename',
          fileName
        )
      );
    }

    const entry = parsed.files[fileName];
    if (!isPlainObject(entry)) {
      throw new Error(
        formatMigrationError('Phase 1 verify', 'manifest entry must be a plain object', fileName)
      );
    }

    if (
      typeof entry.size !== 'number' ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0
    ) {
      throw new Error(
        formatMigrationError(
          'Phase 1 verify',
          'manifest entry size must be a finite non-negative safe integer',
          fileName
        )
      );
    }

    if (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) {
      throw new Error(
        formatMigrationError(
          'Phase 1 verify',
          'manifest entry sha256 must be a lowercase 64-character hex digest',
          fileName
        )
      );
    }

    entries.set(fileName, { size: entry.size, sha256: entry.sha256 });
  }

  return { layout: parsed.layout, entries };
}

async function assertDestPathSafe(
  gameDir: string,
  destPath: string,
  fileName: string,
  phase: MigrationPhase,
  lstatFn: LstatFn,
  realpathFn?: RealpathFn
): Promise<void> {
  try {
    await assertContainedPath(gameDir, destPath, { lstatFn, realpathFn });
  } catch (err) {
    throw wrapPhaseError(phase, err, 'destination path failed containment check', fileName);
  }

  let destStats: Stats | undefined;
  try {
    destStats = await lstatFn(destPath);
  } catch (err) {
    if (!isEnoent(err)) {
      throw wrapPhaseError(phase, err, 'failed to stat destination file', fileName);
    }
  }

  if (destStats !== undefined && (destStats.isSymbolicLink() || !destStats.isFile())) {
    throw new Error(
      formatMigrationError(
        phase,
        'destination path must be a regular file (not a symlink or directory)',
        fileName
      )
    );
  }
}

async function assertBackupEntryStatsSafe(
  addonDataDir: string,
  backupEntryPath: string,
  fileName: string,
  expectedSize: number,
  phase: MigrationPhase,
  lstatFn: LstatFn,
  realpathFn?: RealpathFn
): Promise<void> {
  try {
    await assertContainedPath(addonDataDir, backupEntryPath, { lstatFn, realpathFn });
  } catch (err) {
    throw wrapPhaseError(phase, err, 'backup file failed containment check', fileName);
  }

  let srcStats: Stats;
  try {
    srcStats = await lstatFn(backupEntryPath);
  } catch (err) {
    throw wrapPhaseError(phase, err, 'failed to stat backup file', fileName);
  }

  if (srcStats.isSymbolicLink() || !srcStats.isFile()) {
    throw new Error(
      formatMigrationError(phase, 'backup entry must be a regular file (not a symlink)', fileName)
    );
  }
  if (srcStats.size !== expectedSize) {
    throw new Error(
      formatMigrationError(
        phase,
        `backup file size mismatch (expected ${expectedSize}, got ${srcStats.size})`,
        fileName
      )
    );
  }
}

function isDestroyableStream(
  stream: NodeJS.ReadableStream
): stream is NodeJS.ReadableStream & {
  closed?: boolean;
  destroyed?: boolean;
  destroy: () => void;
} {
  return 'destroy' in stream && typeof stream.destroy === 'function';
}

async function streamBackupEntry(options: {
  readonly backupEntryPath: string;
  readonly fileName: string;
  readonly expectedSize: number;
  readonly phase: MigrationPhase;
  readonly signal?: AbortSignal;
  readonly createReadStreamFn?: LegacyCreateReadStreamFn;
  readonly onChunk: (chunk: Buffer) => void;
}): Promise<number> {
  const { backupEntryPath, fileName, expectedSize, phase, signal, createReadStreamFn, onChunk } =
    options;

  if (createReadStreamFn !== undefined) {
    signal?.throwIfAborted();
    let stream: NodeJS.ReadableStream | undefined;
    let closeWait: Promise<void> | undefined;
    try {
      stream = createReadStreamFn(backupEntryPath, { signal });
      closeWait = finished(stream, { cleanup: true }).catch(() => {});
      let totalRead = 0;
      for await (const chunk of stream) {
        signal?.throwIfAborted();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalRead += buf.byteLength;
        if (totalRead > expectedSize) {
          throw new Error(
            formatMigrationError(
              phase,
              `backup file exceeded expected size of ${expectedSize} bytes while streaming`,
              fileName
            )
          );
        }
        onChunk(buf);
      }
      return totalRead;
    } finally {
      if (
        stream !== undefined &&
        isDestroyableStream(stream) &&
        !stream.closed &&
        !stream.destroyed
      ) {
        stream.once('error', () => {});
        stream.destroy();
      }
      if (closeWait !== undefined) {
        await closeWait;
      }
    }
  }

  signal?.throwIfAborted();
  const flags =
    fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const handle = await fs.open(backupEntryPath, flags);
  let stream: ReadStream | undefined;
  let closeWait: Promise<void> | undefined;
  try {
    const fdStats = await handle.stat();
    if (fdStats.isSymbolicLink() || !fdStats.isFile()) {
      throw new Error(
        formatMigrationError(phase, 'backup entry must be a regular file (not a symlink)', fileName)
      );
    }
    if (fdStats.size !== expectedSize) {
      throw new Error(
        formatMigrationError(
          phase,
          `backup file size mismatch (expected ${expectedSize}, got ${fdStats.size})`,
          fileName
        )
      );
    }

    signal?.throwIfAborted();
    stream = handle.createReadStream({ signal, autoClose: false });
    closeWait = finished(stream, { cleanup: true }).catch(() => {});
    let totalRead = 0;
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalRead += buf.byteLength;
      if (totalRead > expectedSize) {
        throw new Error(
          formatMigrationError(
            phase,
            `backup file exceeded expected size of ${expectedSize} bytes while streaming`,
            fileName
          )
        );
      }
      onChunk(buf);
    }
    return totalRead;
  } finally {
    if (stream !== undefined && !stream.closed && !stream.destroyed) {
      stream.once('error', () => {});
      stream.destroy();
    }
    if (closeWait !== undefined) {
      await closeWait;
    }
    await handle.close().catch(() => {});
  }
}

/**
 * One-shot, fail-closed migration that restores legacy v1 backups from
 * `<addonDataDir>/backups/<gameHash>/` back into `<gameDir>/<layout>/`
 * and removes the backup directory only after all files are verified and restored.
 */
export async function migrateLegacyV1BackupIfPresent(
  options: MigrateLegacyV1BackupOptions
): Promise<MigrateLegacyV1BackupResult> {
  const {
    gameDir,
    addonDataDir,
    gameHash,
    detectedLayout,
    progress,
    warnFn,
    signal,
    realpathFn,
    readFileFn,
    createReadStreamFn,
  } = options;
  const lstatFn: LstatFn = options.lstatFn ?? fs.lstat;
  const writeAtomicFn = options.writeFileAtomicFn ?? writeFileAtomic;
  const rmFn: LegacyRmFn = options.rmFn ?? fs.rm;

  signal?.throwIfAborted();

  const candidateLegacyBackupDir = path.join(addonDataDir, 'backups', gameHash);
  await assertContainedPath(addonDataDir, candidateLegacyBackupDir, { lstatFn, realpathFn });

  let backupDirStats: Stats;
  try {
    backupDirStats = await lstatFn(candidateLegacyBackupDir);
  } catch (err) {
    if (isEnoent(err)) {
      return { migrated: false, restoredFiles: 0 };
    }
    // Rethrow non-ENOENT existence probe errors unwrapped to preserve top-level err.code (e.g. EACCES).
    throw err;
  }

  // Phase 1: Validate all inputs before mutating anything (fail closed).
  if (backupDirStats.isSymbolicLink() || !backupDirStats.isDirectory()) {
    throw new Error(
      formatMigrationError('Phase 1 verify', 'legacy backup directory must be a regular directory')
    );
  }

  const filesDir = path.join(candidateLegacyBackupDir, 'files');
  const manifestPath = path.join(candidateLegacyBackupDir, 'manifest.json');

  try {
    await assertContainedPath(addonDataDir, filesDir, { lstatFn, realpathFn });
    await assertContainedPath(addonDataDir, manifestPath, { lstatFn, realpathFn });
  } catch (err) {
    throw wrapPhaseError('Phase 1 verify', err, 'backup path failed containment check', undefined, signal);
  }

  let filesDirStats: Stats;
  try {
    filesDirStats = await lstatFn(filesDir);
  } catch (err) {
    throw wrapPhaseError('Phase 1 verify', err, 'failed to stat backup files directory', undefined, signal);
  }
  if (filesDirStats.isSymbolicLink() || !filesDirStats.isDirectory()) {
    throw new Error(
      formatMigrationError(
        'Phase 1 verify',
        'legacy backup files/ entry must be a regular directory'
      )
    );
  }

  let manifestStats: Stats;
  try {
    manifestStats = await lstatFn(manifestPath);
  } catch (err) {
    throw wrapPhaseError('Phase 1 verify', err, 'failed to stat manifest.json', undefined, signal);
  }
  if (
    manifestStats.isSymbolicLink() ||
    !manifestStats.isFile() ||
    manifestStats.size > MAX_BACKUP_MANIFEST_BYTES
  ) {
    throw new Error(
      formatMigrationError(
        'Phase 1 verify',
        `manifest.json must be a regular file within ${MAX_BACKUP_MANIFEST_BYTES} bytes`
      )
    );
  }

  signal?.throwIfAborted();
  let manifestRaw: Buffer;
  try {
    manifestRaw = await readManifestBytes(manifestPath, readFileFn, signal);
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw err;
    }
    if (err instanceof Error && err.message.startsWith('Legacy v1 backup migration failed during ')) {
      throw err;
    }
    throw wrapPhaseError('Phase 1 verify', err, 'failed to read manifest.json', undefined, signal);
  }

  const { layout, entries } = parseAndValidateManifest(manifestRaw, gameHash, detectedLayout);
  const destDir = path.join(gameDir, ...layout.split('/'));

  for (const [fileName, entry] of entries) {
    signal?.throwIfAborted();
    const backupEntryPath = path.join(filesDir, fileName);
    const destPath = path.join(destDir, fileName);

    await assertDestPathSafe(gameDir, destPath, fileName, 'Phase 1 verify', lstatFn, realpathFn);
    await assertBackupEntryStatsSafe(
      addonDataDir,
      backupEntryPath,
      fileName,
      entry.size,
      'Phase 1 verify',
      lstatFn,
      realpathFn
    );

    const hash = createHash('sha256');
    let bytesRead: number;
    try {
      bytesRead = await streamBackupEntry({
        backupEntryPath,
        fileName,
        expectedSize: entry.size,
        phase: 'Phase 1 verify',
        signal,
        createReadStreamFn,
        onChunk: (chunk) => {
          hash.update(chunk);
        },
      });
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw err;
      }
      if (err instanceof Error && err.message.startsWith('Legacy v1 backup migration failed during ')) {
        throw err;
      }
      throw wrapPhaseError('Phase 1 verify', err, 'failed to read backup file', fileName, signal);
    }

    if (bytesRead !== entry.size) {
      throw new Error(
        formatMigrationError(
          'Phase 1 verify',
          `backup file size mismatch after streaming (expected ${entry.size}, got ${bytesRead})`,
          fileName
        )
      );
    }

    const digest = hash.digest('hex');
    if (digest !== entry.sha256) {
      throw new Error(
        formatMigrationError('Phase 1 verify', 'backup file SHA-256 mismatch', fileName)
      );
    }
  }

  // Phase 2: Atomic restore (O(maxSingleFileBytes), TOCTOU-defended).
  progress?.({
    percent: 2,
    step: `Restoring ${entries.size} file(s) from legacy v1 backup`,
  });
  warnFn?.(
    `Detected legacy v1 backup (${entries.size} file(s)); restoring original game files before v2 sidecar translation.`
  );

  let restoredFiles = 0;
  for (const [fileName, entry] of entries) {
    signal?.throwIfAborted();
    const backupEntryPath = path.join(filesDir, fileName);
    const destPath = path.join(destDir, fileName);

    await assertBackupEntryStatsSafe(
      addonDataDir,
      backupEntryPath,
      fileName,
      entry.size,
      'Phase 2 restore',
      lstatFn,
      realpathFn
    );
    await assertDestPathSafe(gameDir, destPath, fileName, 'Phase 2 restore', lstatFn, realpathFn);

    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let bytesRead: number;
    try {
      bytesRead = await streamBackupEntry({
        backupEntryPath,
        fileName,
        expectedSize: entry.size,
        phase: 'Phase 2 restore',
        signal,
        createReadStreamFn,
        onChunk: (chunk) => {
          hash.update(chunk);
          chunks.push(chunk);
        },
      });
    } catch (err) {
      if (isAbortError(err, signal)) {
        throw err;
      }
      if (err instanceof Error && err.message.startsWith('Legacy v1 backup migration failed during ')) {
        throw err;
      }
      throw wrapPhaseError('Phase 2 restore', err, 'failed to read backup file', fileName, signal);
    }

    if (bytesRead !== entry.size) {
      throw new Error(
        formatMigrationError(
          'Phase 2 restore',
          `backup file size mismatch after streaming (expected ${entry.size}, got ${bytesRead})`,
          fileName
        )
      );
    }

    const digest = hash.digest('hex');
    if (digest !== entry.sha256) {
      throw new Error(
        formatMigrationError('Phase 2 restore', 'backup file SHA-256 mismatch', fileName)
      );
    }

    const content = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytesRead);
    try {
      await writeAtomicFn(destPath, content, { signal });
    } catch (err) {
      throw wrapPhaseError('Phase 2 restore', err, 'failed to restore game file', fileName, signal);
    }

    restoredFiles += 1;
    progress?.({
      percent: 2,
      step: `Restored legacy v1 backup (${restoredFiles}/${entries.size}): ${fileName}`,
    });
  }

  // Phase 3: Remove legacy backup directory only after all files are restored cleanly.
  signal?.throwIfAborted();
  try {
    await rmFn(candidateLegacyBackupDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch (err) {
    throw wrapPhaseError('Phase 3 cleanup', err, 'failed to remove legacy backup directory', undefined, signal);
  }

  warnFn?.(`Legacy v1 backup restore complete (${restoredFiles} file(s) restored).`);
  return { migrated: true, restoredFiles };
}
