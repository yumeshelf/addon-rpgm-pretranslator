import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isWhitelistedRpgmDataFile, type RpgmLayoutKind } from '../rpgm/layout.js';
import { sanitizeTargetLangSegment } from '../utils/lang.js';
import { assertContainedPath, isEnoent } from '../utils/path-safety.js';
import { CONTROL_CHAR_RE, FORBIDDEN_KEYS } from '../utils/validation.js';
import { renameWithRetry, writeFileAtomic } from './atomic-fs.js';

export const DESCRIPTOR_FILE_NAME = '.yumeshelf-item.json';
export const MAX_DESCRIPTOR_STRING_CHARS = 1024;
export const MAX_DESCRIPTOR_METADATA_ENTRIES = 32;
export const MAX_DESCRIPTOR_BYTES = 65_536;

const VALID_SWAP_TARGETS: ReadonlySet<RpgmLayoutKind> = new Set([
  'data',
  'www/data',
  'bin/data',
  'bin/www/data',
]);

export interface SidecarDescriptor {
  readonly label: string;
  readonly swapTarget: RpgmLayoutKind;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface BuildSidecarDescriptorInput {
  readonly label: string;
  readonly swapTarget: RpgmLayoutKind;
  readonly targetLang: string;
  readonly sourceLang: string;
  readonly provider: string;
  readonly model?: string;
  readonly createdAt: string;
  readonly redact?: (text: string) => string;
}

export interface StageAndPromoteSidecarOptions {
  readonly gameDir: string;
  readonly layout: RpgmLayoutKind;
  readonly sourceDataDir: string;
  readonly targetLang: string;
  readonly descriptor: SidecarDescriptor;
  readonly signal?: AbortSignal;
  /** Streams translated/unchanged whitelisted JSON files into `stagingDir`; returns count written. */
  readonly populateWhitelisted: (stagingDir: string) => Promise<number>;
  readonly renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly lstatFn?: (targetPath: string) => Promise<Stats>;
  readonly rmFn?: typeof fs.rm;
  /** Caller-supplied redacting warning callback (e.g. `emitWarning` from `src/actions.ts`). */
  readonly warnFn?: (message: string) => void;
}

export interface StageAndPromoteSidecarResult {
  readonly targetSidecarDir: string;
  readonly writtenFiles: number;
}

function validateDescriptorString(fieldName: string, value: string, requireNonEmpty: boolean): string {
  if (typeof value !== 'string') {
    throw new RangeError(`Sidecar descriptor field "${fieldName}" must be a string`);
  }
  const trimmed = value.trim();
  if (requireNonEmpty && trimmed.length === 0) {
    throw new RangeError(`Sidecar descriptor field "${fieldName}" must be non-empty`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new RangeError(`Sidecar descriptor field "${fieldName}" must not contain control characters`);
  }
  if (trimmed.length > MAX_DESCRIPTOR_STRING_CHARS) {
    throw new RangeError(
      `Sidecar descriptor field "${fieldName}" exceeds ${MAX_DESCRIPTOR_STRING_CHARS} characters`
    );
  }
  return trimmed;
}

function serializeAndValidateDescriptor(descriptor: SidecarDescriptor): string {
  if (!VALID_SWAP_TARGETS.has(descriptor.swapTarget)) {
    throw new RangeError(`Invalid sidecar descriptor swapTarget: "${String(descriptor.swapTarget)}"`);
  }

  const label = validateDescriptorString('label', descriptor.label, true);

  if (
    typeof descriptor.metadata !== 'object' ||
    descriptor.metadata === null ||
    Array.isArray(descriptor.metadata)
  ) {
    throw new RangeError('Sidecar descriptor metadata must be a plain object');
  }

  const rawEntries = Object.entries(descriptor.metadata);
  if (rawEntries.length > MAX_DESCRIPTOR_METADATA_ENTRIES) {
    throw new RangeError(
      `Sidecar descriptor metadata exceeds ${MAX_DESCRIPTOR_METADATA_ENTRIES} entries`
    );
  }

  const cleanMetadata = Object.create(null) as Record<string, string>;
  for (const [key, value] of rawEntries) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new RangeError(`Sidecar descriptor metadata contains forbidden key "${key}"`);
    }
    const validKey = validateDescriptorString(`metadata key "${key}"`, key, true);
    const validValue = validateDescriptorString(`metadata.${validKey}`, value, false);
    cleanMetadata[validKey] = validValue;
  }

  const serialized = JSON.stringify(
    {
      label,
      swapTarget: descriptor.swapTarget,
      metadata: cleanMetadata,
    },
    null,
    2
  );

  if (Buffer.byteLength(serialized, 'utf8') > MAX_DESCRIPTOR_BYTES) {
    throw new RangeError(`Sidecar descriptor exceeds ${MAX_DESCRIPTOR_BYTES} UTF-8 bytes`);
  }

  return serialized;
}

/**
 * Builds and validates a YumeShelf ManagedItemsService-compatible `.yumeshelf-item.json` descriptor.
 * Applies optional `redact` to `label` and `metadata.model` prior to bounds checking.
 */
export function buildSidecarDescriptor(input: BuildSidecarDescriptorInput): SidecarDescriptor {
  const applyRedact = input.redact ?? ((text: string): string => text);
  const redactedLabel = applyRedact(input.label);

  const metadata: Record<string, string> = {
    targetLang: input.targetLang,
    sourceLang: input.sourceLang,
    provider: input.provider,
  };
  if (input.model !== undefined) {
    metadata['model'] = applyRedact(input.model);
  }
  metadata['createdAt'] = input.createdAt;

  const descriptor: SidecarDescriptor = {
    label: redactedLabel.trim(),
    swapTarget: input.swapTarget,
    metadata,
  };

  // Validate eagerly before returning
  serializeAndValidateDescriptor(descriptor);
  return descriptor;
}

function extractErrnoCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return 'UNKNOWN';
}

function safeWarn(warnFn: ((message: string) => void) | undefined, message: string): void {
  if (!warnFn) {
    return;
  }
  try {
    warnFn(message);
  } catch {
    // Fault-isolated warning emission
  }
}

async function copyStaticFiles(
  sourceRoot: string,
  stagingRoot: string,
  currentSourceDir: string,
  currentDestDir: string,
  depth: number,
  lstatFn: (targetPath: string) => Promise<Stats>,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const entries = await fs.readdir(currentSourceDir, { withFileTypes: true });

  for (const entry of entries) {
    signal?.throwIfAborted();

    if (depth === 0 && entry.name.toLowerCase() === DESCRIPTOR_FILE_NAME) {
      continue;
    }
    if (depth === 0 && isWhitelistedRpgmDataFile(entry.name)) {
      continue;
    }

    const srcEntryPath = path.join(currentSourceDir, entry.name);
    const destEntryPath = path.join(currentDestDir, entry.name);

    await assertContainedPath(sourceRoot, srcEntryPath);
    const stats = await lstatFn(srcEntryPath);

    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing to copy symbolic link during sidecar staging: ${entry.name}`);
    }

    if (stats.isDirectory()) {
      const safeDestDir = await assertContainedPath(stagingRoot, destEntryPath);
      await fs.mkdir(safeDestDir, { recursive: true });
      await copyStaticFiles(
        sourceRoot,
        stagingRoot,
        srcEntryPath,
        safeDestDir,
        depth + 1,
        lstatFn,
        signal
      );
    } else if (stats.isFile()) {
      const safeDestFile = await assertContainedPath(stagingRoot, destEntryPath);
      await fs.copyFile(srcEntryPath, safeDestFile);
    } else {
      throw new Error(`Refusing to copy non-regular file during sidecar staging: ${entry.name}`);
    }
  }
}

/**
 * Stages a complete translated RPGM data directory in a non-colliding sibling
 * (`<layout>.tmp-yumeshelf-<rand>`), streams whitelisted JSON files via `populateWhitelisted`,
 * writes `.yumeshelf-item.json`, and promotes it into `<layout>.yumeshelf-lang-<safeTargetLang>`
 * via a 5-step atomic directory swap state machine.
 */
export async function stageAndPromoteSidecarDir(
  options: StageAndPromoteSidecarOptions
): Promise<StageAndPromoteSidecarResult> {
  const safeTargetLang = sanitizeTargetLangSegment(options.targetLang);
  const serializedDescriptor = serializeAndValidateDescriptor(options.descriptor);
  const lstatFn = options.lstatFn ?? fs.lstat;
  const renameFn = options.renameFn ?? fs.rename;
  const rmFn = options.rmFn ?? fs.rm;

  const rand = randomBytes(8).toString('hex');
  const stagingDir = path.join(options.gameDir, `${options.layout}.tmp-yumeshelf-${rand}`);
  const oldBackupDir = path.join(options.gameDir, `${options.layout}.tmp-yumeshelf-old-${rand}`);
  const targetSidecarDir = path.join(
    options.gameDir,
    `${options.layout}.yumeshelf-lang-${safeTargetLang}`
  );

  await assertContainedPath(options.gameDir, stagingDir);
  await assertContainedPath(options.gameDir, oldBackupDir);
  await assertContainedPath(options.gameDir, targetSidecarDir);

  let promoted = false;
  let movedExistingToOld = false;

  try {
    options.signal?.throwIfAborted();

    // 1. Create fresh CSPRNG stagingDir via non-recursive mkdir for EEXIST collision safety
    await fs.mkdir(stagingDir);
    await assertContainedPath(options.gameDir, stagingDir);

    // 2. Copy non-whitelisted static files from sourceDataDir
    await copyStaticFiles(
      options.sourceDataDir,
      stagingDir,
      options.sourceDataDir,
      stagingDir,
      0,
      lstatFn,
      options.signal
    );

    // 3. Stream translated/unchanged whitelisted JSON files into stagingDir
    const writtenFiles = await options.populateWhitelisted(stagingDir);

    // 4. Atomically write `.yumeshelf-item.json` descriptor
    const safeDescriptorPath = await assertContainedPath(
      stagingDir,
      path.join(stagingDir, DESCRIPTOR_FILE_NAME)
    );
    await writeFileAtomic(safeDescriptorPath, serializedDescriptor, {
      signal: options.signal,
    });

    // 5. Promote stagingDir -> targetSidecarDir via 5-step swap state machine
    // Step 1: Verify targetSidecarDir containment & move existing dir to oldBackupDir if present
    await assertContainedPath(options.gameDir, targetSidecarDir);
    let existingTargetStats: Stats | null = null;
    try {
      existingTargetStats = await lstatFn(targetSidecarDir);
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }
    }

    if (existingTargetStats !== null) {
      if (existingTargetStats.isSymbolicLink() || !existingTargetStats.isDirectory()) {
        throw new Error(
          `Existing sidecar target "${path.basename(targetSidecarDir)}" must be a regular directory (not a symlink or file)`
        );
      }
      await renameWithRetry(targetSidecarDir, oldBackupDir, {
        signal: options.signal,
        renameFn,
        sleepFn: options.sleepFn,
      });
      movedExistingToOld = true;
    }

    // Step 2: Move stagingDir -> targetSidecarDir
    try {
      await renameWithRetry(stagingDir, targetSidecarDir, {
        signal: options.signal,
        renameFn,
        sleepFn: options.sleepFn,
      });
    } catch (promoteErr) {
      // Step 3: Roll back oldBackupDir -> targetSidecarDir with signal: undefined
      if (movedExistingToOld) {
        try {
          await renameWithRetry(oldBackupDir, targetSidecarDir, {
            signal: undefined,
            renameFn,
            sleepFn: options.sleepFn,
          });
        } catch (rollbackErr) {
          const code = extractErrnoCode(rollbackErr);
          safeWarn(
            options.warnFn,
            `Warning: failed to roll back sidecar directory "${path.basename(oldBackupDir)}" to "${path.basename(targetSidecarDir)}" (${code})`
          );
        }
      }
      throw promoteErr;
    }

    // Step 4: Mark promoted and best-effort remove oldBackupDir
    promoted = true;
    if (movedExistingToOld) {
      try {
        await rmFn(oldBackupDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        const code = extractErrnoCode(cleanupErr);
        safeWarn(
          options.warnFn,
          `Warning: failed to remove previous sidecar backup "${path.basename(oldBackupDir)}" (${code})`
        );
      }
    }

    return { targetSidecarDir, writtenFiles };
  } finally {
    // Step 5: Remove unpromoted stagingDir on any error or abort
    if (!promoted) {
      await rmFn(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
