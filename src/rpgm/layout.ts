import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { assertContainedPath } from '../utils/path-safety.js';

export type RpgmLayoutKind = 'data' | 'www/data';

export interface RpgmLayout {
  readonly layout: RpgmLayoutKind;
  readonly dataDir: string;
  readonly files: readonly string[];
}

export interface WireMetadata {
  readonly hasBom: boolean;
  readonly lineEnding: '\r\n' | '\n';
  readonly indent: number | null;
}

const STATIC_WHITELISTED_DATA_FILES: ReadonlySet<string> = new Set([
  'System.json',
  'Actors.json',
  'Classes.json',
  'Skills.json',
  'Items.json',
  'Weapons.json',
  'Armors.json',
  'Enemies.json',
  'States.json',
  'CommonEvents.json',
  'Troops.json',
]);

const MAP_FILE_RE = /^Map\d+\.json$/;
const WIRE_PREFIX_BYTES = 4096;

/**
 * Returns true iff `fileName` is a bare filename (no path separators, colons,
 * NUL bytes, or dot-segments) matching the strict RPGM MV/MZ data JSON whitelist.
 */
export function isWhitelistedRpgmDataFile(fileName: string): boolean {
  if (
    fileName.length === 0 ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes(':') ||
    fileName.includes('\0')
  ) {
    return false;
  }

  return STATIC_WHITELISTED_DATA_FILES.has(fileName) || MAP_FILE_RE.test(fileName);
}

function isNotFoundError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function probeLayout(
  gameDir: string,
  layout: RpgmLayoutKind
): Promise<string | null> {
  const candidateDataDir =
    layout === 'www/data' ? path.join(gameDir, 'www', 'data') : path.join(gameDir, 'data');
  const candidateSystem = path.join(candidateDataDir, 'System.json');

  const safeSystemPath = await assertContainedPath(gameDir, candidateSystem);
  try {
    const stats = await fs.stat(safeSystemPath);
    if (!stats.isFile()) {
      return null;
    }
  } catch (err) {
    if (isNotFoundError(err)) {
      return null;
    }
    throw err;
  }

  return assertContainedPath(gameDir, candidateDataDir);
}

/**
 * Detects whether `gameDir` uses RPG Maker MV (`www/data`) or MZ/MV (`data`) layout
 * and enumerates only contained regular files matching `isWhitelistedRpgmDataFile`.
 */
export async function detectLayout(gameDir: string): Promise<RpgmLayout> {
  let layout: RpgmLayoutKind | null = null;
  let safeDataDir: string | null = null;

  const mvDataDir = await probeLayout(gameDir, 'www/data');
  if (mvDataDir !== null) {
    layout = 'www/data';
    safeDataDir = mvDataDir;
  } else {
    const mzDataDir = await probeLayout(gameDir, 'data');
    if (mzDataDir !== null) {
      layout = 'data';
      safeDataDir = mzDataDir;
    }
  }

  if (layout === null || safeDataDir === null) {
    throw new Error('RPG Maker MV/MZ data directory (www/data/System.json or data/System.json) not found');
  }

  const entries = await fs.readdir(safeDataDir);
  const files: string[] = [];

  for (const fileName of entries) {
    if (!isWhitelistedRpgmDataFile(fileName)) {
      continue;
    }
    const safeFilePath = await assertContainedPath(gameDir, path.join(safeDataDir, fileName));
    try {
      const stats = await fs.stat(safeFilePath);
      if (stats.isFile()) {
        files.push(fileName);
      }
    } catch (err) {
      if (isNotFoundError(err)) {
        continue;
      }
      throw err;
    }
  }

  files.sort();
  return { layout, dataDir: safeDataDir, files };
}

/**
 * Captures UTF-8 BOM, dominant line ending, and JSON indentation from only the
 * leading 4 KiB prefix of `raw` without decoding or splitting multi-megabyte buffers.
 */
export function captureWireMetadata(raw: Buffer): WireMetadata {
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  const startOffset = hasBom ? 3 : 0;
  const prefix = raw
    .subarray(startOffset, Math.min(raw.length, startOffset + WIRE_PREFIX_BYTES))
    .toString('utf8');

  const firstLf = prefix.indexOf('\n');
  if (firstLf === -1) {
    return { hasBom, lineEnding: '\n', indent: null };
  }

  const lineEnding: '\r\n' | '\n' =
    firstLf > 0 && prefix.charCodeAt(firstLf - 1) === 0x0d ? '\r\n' : '\n';

  let pos = firstLf + 1;
  let indent: number | null = null;

  while (pos < prefix.length) {
    let end = prefix.indexOf('\n', pos);
    if (end === -1) {
      end = prefix.length;
    }
    const lineEnd = end > pos && prefix.charCodeAt(end - 1) === 0x0d ? end - 1 : end;
    let spaces = 0;
    while (pos + spaces < lineEnd && prefix.charCodeAt(pos + spaces) === 0x20) {
      spaces++;
    }

    if (pos + spaces < lineEnd) {
      indent = spaces > 0 ? spaces : null;
      break;
    }

    pos = end + 1;
  }

  return { hasBom, lineEnding, indent };
}
