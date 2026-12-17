import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isWhitelistedRpgmDataFile } from '../rpgm/layout.js';
import { assertContainedPath, computeGameHash } from '../utils/path-safety.js';
import { sha256Hex, writeFileAtomic } from './atomic-fs.js';

export class BackupIntegrityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BackupIntegrityError';
  }
}

export interface BackupManifestV1 {
  readonly schemaVersion: 1;
  readonly gameHash: string;
  readonly layout: 'data' | 'www/data';
  readonly createdAt: string;
  readonly files: Readonly<Record<string, { readonly sha256: string; readonly size: number }>>;
}

export interface BackupReadyResult {
  readonly status: 'created' | 'existing';
  readonly gameHash: string;
  readonly backupFilesDir: string;
  readonly manifest: BackupManifestV1;
}

export interface RestoreBackupResult {
  readonly restoredFiles: number;
  readonly layout: 'data' | 'www/data';
}

export type ReadFileBufferFn = (
  filePath: string,
  options?: { readonly signal?: AbortSignal }
) => Promise<Buffer>;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (err instanceof Error && err.name === 'AbortError');
}

function assertNoForbiddenKeysRecursive(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenKeysRecursive(item);
    }
    return;
  }
  if (typeof value !== 'object' || value === null) {
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new BackupIntegrityError(`Backup manifest contains forbidden key: ${key}`);
    }
    assertNoForbiddenKeysRecursive(obj[key]);
  }
}

/**
 * Validates an untrusted parsed backup manifest object against BackupManifestV1,
 * throwing `BackupIntegrityError` on any schema, hash, layout, whitelist, or
 * prototype-pollution violation.
 */
export function parseBackupManifestV1(raw: unknown, expectedGameHash: string): BackupManifestV1 {
  if (!isPlainObject(raw)) {
    throw new BackupIntegrityError('Backup manifest root must be a plain object');
  }

  assertNoForbiddenKeysRecursive(raw);

  if (raw['schemaVersion'] !== 1) {
    throw new BackupIntegrityError(
      `Unsupported backup manifest schemaVersion: ${String(raw['schemaVersion'])}`
    );
  }

  const gameHash = raw['gameHash'];
  if (typeof gameHash !== 'string' || !SHA256_HEX_RE.test(gameHash) || gameHash !== expectedGameHash) {
    throw new BackupIntegrityError('Backup manifest gameHash mismatch');
  }

  const layout = raw['layout'];
  if (layout !== 'data' && layout !== 'www/data') {
    throw new BackupIntegrityError(`Invalid backup manifest layout: ${String(layout)}`);
  }

  const createdAt = raw['createdAt'];
  if (typeof createdAt !== 'string' || createdAt.length === 0) {
    throw new BackupIntegrityError('Backup manifest createdAt must be a non-empty string');
  }

  const rawFiles = raw['files'];
  if (!isPlainObject(rawFiles)) {
    throw new BackupIntegrityError('Backup manifest files must be a plain object');
  }

  const fileKeys = Object.keys(rawFiles);
  if (fileKeys.length === 0) {
    throw new BackupIntegrityError('Backup manifest files map must not be empty');
  }

  const validatedFiles = Object.create(null) as Record<
    string,
    { readonly sha256: string; readonly size: number }
  >;

  for (const relPath of fileKeys) {
    if (!isWhitelistedRpgmDataFile(relPath)) {
      throw new BackupIntegrityError(`Backup manifest contains non-whitelisted file: ${relPath}`);
    }
    const entry = rawFiles[relPath];
    if (!isPlainObject(entry)) {
      throw new BackupIntegrityError(`Backup manifest entry for ${relPath} must be an object`);
    }
    const sha256 = entry['sha256'];
    const size = entry['size'];
    if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
      throw new BackupIntegrityError(`Invalid sha256 digest for ${relPath}`);
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new BackupIntegrityError(`Invalid byte size for ${relPath}`);
    }
    validatedFiles[relPath] = { sha256: sha256.toLowerCase(), size };
  }

  return {
    schemaVersion: 1,
    gameHash,
    layout,
    createdAt,
    files: validatedFiles,
  };
}

async function anchorPathOrIntegrityError(
  rootDir: string,
  candidatePath: string,
  label: string
): Promise<string> {
  try {
    return await assertContainedPath(rootDir, candidatePath);
  } catch (err) {
    throw new BackupIntegrityError(`Containment check failed for ${label}`, { cause: err });
  }
}

function parseManifestBuffer(buf: Buffer, expectedGameHash: string): BackupManifestV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw new BackupIntegrityError('Backup manifest contains invalid JSON', { cause: err });
  }
  return parseBackupManifestV1(parsed, expectedGameHash);
}

/**
 * Ensures an immutable SHA-256 verified backup exists for `gameDir` under
 * `<addonDataDir>/backups/<gameHash>/`. Never overwrites an existing backup.
 */
export async function ensureBackup(
  addonDataDir: string,
  gameDir: string,
  layout: 'data' | 'www/data',
  targetFiles: readonly string[],
  signal?: AbortSignal,
  deps?: { readonly readFileFn?: ReadFileBufferFn }
): Promise<BackupReadyResult> {
  signal?.throwIfAborted();

  const readFileFn: ReadFileBufferFn = deps?.readFileFn ?? fs.readFile;
  const gameHash = computeGameHash(gameDir);
  const backupRootDir = path.join(addonDataDir, 'backups', gameHash);
  const manifestPath = path.join(backupRootDir, 'manifest.json');
  const backupFilesDir = path.join(backupRootDir, 'files');

  let addonDataDirExists = true;
  try {
    await fs.stat(addonDataDir);
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    if (isEnoent(err)) {
      addonDataDirExists = false;
    } else {
      throw new BackupIntegrityError('Failed to stat addonDataDir', { cause: err });
    }
  }

  let existingManifestBuf: Buffer | null = null;
  if (addonDataDirExists) {
    const safeManifestPath = await anchorPathOrIntegrityError(
      addonDataDir,
      manifestPath,
      'backup manifest'
    );
    try {
      existingManifestBuf = await readFileFn(safeManifestPath, { signal });
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      if (!isEnoent(err)) {
        throw new BackupIntegrityError('Failed to read backup manifest', { cause: err });
      }
    }
  }

  // Existing backup path: validate manifest, layout, containment, size, and SHA-256 of every file
  if (existingManifestBuf !== null) {
    const manifest = parseManifestBuffer(existingManifestBuf, gameHash);
    if (manifest.layout !== layout) {
      throw new BackupIntegrityError(
        `Backup manifest layout (${manifest.layout}) does not match detected layout (${layout})`
      );
    }

    const safeBackupFilesDir = await anchorPathOrIntegrityError(
      addonDataDir,
      backupFilesDir,
      'backup files directory'
    );
    try {
      const stats = await fs.stat(safeBackupFilesDir);
      if (!stats.isDirectory()) {
        throw new BackupIntegrityError('Backup files path is not a directory');
      }
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      if (err instanceof BackupIntegrityError) throw err;
      throw new BackupIntegrityError('Backup files directory is missing or unreadable', {
        cause: err,
      });
    }

    // Anchor gameDir/<layout> to verify containment
    await anchorPathOrIntegrityError(gameDir, path.join(gameDir, layout), 'game data directory');

    for (const [relPath, entry] of Object.entries(manifest.files)) {
      signal?.throwIfAborted();
      const safeBackupFile = await anchorPathOrIntegrityError(
        safeBackupFilesDir,
        path.join(safeBackupFilesDir, relPath),
        `backup file ${relPath}`
      );
      let buf: Buffer;
      try {
        buf = await readFileFn(safeBackupFile, { signal });
      } catch (err) {
        if (isAbortError(err, signal)) throw err;
        throw new BackupIntegrityError(`Failed to read backed-up file: ${relPath}`, {
          cause: err,
        });
      }
      if (buf.length !== entry.size || sha256Hex(buf) !== entry.sha256) {
        throw new BackupIntegrityError(`Backup integrity check failed for ${relPath}`);
      }
    }

    return {
      status: 'existing',
      gameHash,
      backupFilesDir: safeBackupFilesDir,
      manifest,
    };
  }

  // First-run creation path
  if (targetFiles.length === 0) {
    throw new BackupIntegrityError('Cannot create backup: targetFiles must not be empty');
  }
  for (const relPath of targetFiles) {
    if (!isWhitelistedRpgmDataFile(relPath)) {
      throw new BackupIntegrityError(`Cannot back up non-whitelisted file: ${relPath}`);
    }
  }

  await fs.mkdir(addonDataDir, { recursive: true });
  const safeManifestPath = await anchorPathOrIntegrityError(
    addonDataDir,
    manifestPath,
    'backup manifest'
  );
  const safeBackupFilesDir = await anchorPathOrIntegrityError(
    addonDataDir,
    backupFilesDir,
    'backup files directory'
  );
  const safeGameDataDir = await anchorPathOrIntegrityError(
    gameDir,
    path.join(gameDir, layout),
    'game data directory'
  );

  await fs.mkdir(safeBackupFilesDir, { recursive: true });
  const verifiedBackupFilesDir = await anchorPathOrIntegrityError(
    addonDataDir,
    safeBackupFilesDir,
    'backup files directory'
  );

  const filesMap = Object.create(null) as Record<
    string,
    { readonly sha256: string; readonly size: number }
  >;

  for (const relPath of targetFiles) {
    signal?.throwIfAborted();
    const safeSrc = await anchorPathOrIntegrityError(
      safeGameDataDir,
      path.join(safeGameDataDir, relPath),
      `source game file ${relPath}`
    );
    const safeDest = await anchorPathOrIntegrityError(
      verifiedBackupFilesDir,
      path.join(verifiedBackupFilesDir, relPath),
      `backup destination ${relPath}`
    );

    let buf: Buffer;
    try {
      buf = await readFileFn(safeSrc, { signal });
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      throw new BackupIntegrityError(`Failed to read source game file: ${relPath}`, {
        cause: err,
      });
    }

    const sha256 = sha256Hex(buf);
    const size = buf.length;
    await writeFileAtomic(safeDest, buf, { signal });
    filesMap[relPath] = { sha256, size };
  }

  signal?.throwIfAborted();
  const manifest: BackupManifestV1 = {
    schemaVersion: 1,
    gameHash,
    layout,
    createdAt: new Date().toISOString(),
    files: filesMap,
  };

  await writeFileAtomic(safeManifestPath, JSON.stringify(manifest, null, 2) + '\n', { signal });

  return {
    status: 'created',
    gameHash,
    backupFilesDir: verifiedBackupFilesDir,
    manifest,
  };
}

/**
 * Verifies backup manifest and SHA-256 digests of every backed-up file in memory
 * before atomically restoring all files into `gameDir/<manifest.layout>/`.
 */
export async function restoreBackup(
  addonDataDir: string,
  gameDir: string,
  signal?: AbortSignal,
  deps?: { readonly readFileFn?: ReadFileBufferFn }
): Promise<RestoreBackupResult> {
  signal?.throwIfAborted();

  const readFileFn: ReadFileBufferFn = deps?.readFileFn ?? fs.readFile;
  const gameHash = computeGameHash(gameDir);
  const backupRootDir = path.join(addonDataDir, 'backups', gameHash);
  const manifestPath = path.join(backupRootDir, 'manifest.json');
  const backupFilesDir = path.join(backupRootDir, 'files');

  const safeManifestPath = await anchorPathOrIntegrityError(
    addonDataDir,
    manifestPath,
    'backup manifest'
  );

  let manifestBuf: Buffer;
  try {
    manifestBuf = await readFileFn(safeManifestPath, { signal });
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    throw new BackupIntegrityError('Backup manifest is missing or unreadable', { cause: err });
  }

  const manifest = parseManifestBuffer(manifestBuf, gameHash);

  const safeBackupFilesDir = await anchorPathOrIntegrityError(
    addonDataDir,
    backupFilesDir,
    'backup files directory'
  );
  try {
    const stats = await fs.stat(safeBackupFilesDir);
    if (!stats.isDirectory()) {
      throw new BackupIntegrityError('Backup files path is not a directory');
    }
  } catch (err) {
    if (isAbortError(err, signal)) throw err;
    if (err instanceof BackupIntegrityError) throw err;
    throw new BackupIntegrityError('Backup files directory is missing or unreadable', {
      cause: err,
    });
  }

  const safeGameDataDir = await anchorPathOrIntegrityError(
    gameDir,
    path.join(gameDir, manifest.layout),
    'game data directory'
  );

  // Pre-mutation verification phase: verify every file in memory before mutating gameDir
  const verifiedBuffers = new Map<string, Buffer>();
  for (const [relPath, entry] of Object.entries(manifest.files)) {
    signal?.throwIfAborted();
    const safeBackupFile = await anchorPathOrIntegrityError(
      safeBackupFilesDir,
      path.join(safeBackupFilesDir, relPath),
      `backup file ${relPath}`
    );
    let buf: Buffer;
    try {
      buf = await readFileFn(safeBackupFile, { signal });
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      throw new BackupIntegrityError(`Failed to read backed-up file: ${relPath}`, { cause: err });
    }
    if (buf.length !== entry.size || sha256Hex(buf) !== entry.sha256) {
      throw new BackupIntegrityError(`Backup integrity check failed for ${relPath}`);
    }
    verifiedBuffers.set(relPath, buf);
  }

  // Post-verification atomic restore phase (un-aborted once mutations begin)
  await fs.mkdir(safeGameDataDir, { recursive: true });
  const verifiedGameDataDir = await anchorPathOrIntegrityError(
    gameDir,
    safeGameDataDir,
    'game data directory'
  );

  for (const [relPath, buf] of verifiedBuffers) {
    const safeTargetFile = await anchorPathOrIntegrityError(
      verifiedGameDataDir,
      path.join(verifiedGameDataDir, relPath),
      `restore target ${relPath}`
    );
    await writeFileAtomic(safeTargetFile, buf);
  }

  return {
    restoredFiles: verifiedBuffers.size,
    layout: manifest.layout,
  };
}
