import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { assertContainedPath } from '../utils/path-safety.js';

export type RpgmLayoutKind = 'data' | 'www/data' | 'bin/data' | 'bin/www/data';

export const RPGM_CONTENT_ROOTS: Readonly<Record<RpgmLayoutKind, readonly string[]>> = {
  'www/data': ['www'],
  data: [],
  'bin/www/data': ['bin', 'www'],
  'bin/data': ['bin'],
};

const LAYOUT_PROBE_ORDER: readonly RpgmLayoutKind[] = [
  'www/data',
  'data',
  'bin/www/data',
  'bin/data',
];

export function resolveContentRootSegments(layout: RpgmLayoutKind): readonly string[] {
  return RPGM_CONTENT_ROOTS[layout];
}

export interface DetectLayoutOptions {
  readonly lstatFn?: (targetPath: string) => Promise<Stats>;
}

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
  'MapInfos.json',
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
  layout: RpgmLayoutKind,
  lstatFn: (targetPath: string) => Promise<Stats>
): Promise<string | null> {
  const candidateDataDir = path.join(gameDir, ...RPGM_CONTENT_ROOTS[layout], 'data');
  const candidateSystem = path.join(candidateDataDir, 'System.json');

  await assertContainedPath(gameDir, candidateSystem);
  try {
    const stats = await lstatFn(candidateSystem);
    if (stats.isSymbolicLink() || !stats.isFile()) {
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
 * Detects whether `gameDir` uses RPG Maker MV/MZ layout (`www/data`, `data`,
 * `bin/www/data`, or `bin/data`) and enumerates only contained regular files
 * matching `isWhitelistedRpgmDataFile`.
 */
export async function detectLayout(
  gameDir: string,
  options?: DetectLayoutOptions
): Promise<RpgmLayout> {
  const lstatFn = options?.lstatFn ?? fs.lstat;
  let layout: RpgmLayoutKind | null = null;
  let safeDataDir: string | null = null;

  for (const candidateLayout of LAYOUT_PROBE_ORDER) {
    const foundDir = await probeLayout(gameDir, candidateLayout, lstatFn);
    if (foundDir !== null) {
      layout = candidateLayout;
      safeDataDir = foundDir;
      break;
    }
  }

  if (layout === null || safeDataDir === null) {
    throw new Error(
      'RPG Maker MV/MZ data directory (www/data/System.json, data/System.json, bin/www/data/System.json, or bin/data/System.json) not found'
    );
  }

  const entries = await fs.readdir(safeDataDir);
  const files: string[] = [];

  for (const fileName of entries) {
    if (!isWhitelistedRpgmDataFile(fileName)) {
      continue;
    }
    const candidateFilePath = path.join(safeDataDir, fileName);
    await assertContainedPath(gameDir, candidateFilePath);
    try {
      const stats = await lstatFn(candidateFilePath);
      if (!stats.isSymbolicLink() && stats.isFile()) {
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
