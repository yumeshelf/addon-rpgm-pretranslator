import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export type RealpathFn = (targetPath: string) => Promise<string>;
export type LstatFn = (targetPath: string) => Promise<Stats>;

export function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

/**
 * Resolves `candidatePath` and verifies it is contained within `rootDir`,
 * rejecting NUL bytes, path traversal escapes, live symlinks escaping `rootDir`,
 * and dangling symlinks along any non-existent leaf or intermediate segment.
 */
export async function assertContainedPath(
  rootDir: string,
  candidatePath: string,
  deps?: { readonly realpathFn?: RealpathFn; readonly lstatFn?: LstatFn }
): Promise<string> {
  if (rootDir.includes('\0') || candidatePath.includes('\0')) {
    throw new Error('Path containment check failed: path contains NUL byte');
  }

  const realpathFn: RealpathFn = deps?.realpathFn ?? fs.realpath;
  const lstatFn: LstatFn = deps?.lstatFn ?? fs.lstat;
  const safeRoot = await realpathFn(path.resolve(rootDir));
  const resolvedCandidate = path.resolve(candidatePath);

  const trailingSegments: string[] = [];
  let current = resolvedCandidate;
  let realAncestor: string;

  while (true) {
    try {
      realAncestor = await realpathFn(current);
      break;
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }

      try {
        const stats = await lstatFn(current);
        if (stats.isSymbolicLink()) {
          throw new Error('Path containment check failed: dangling symbolic link detected');
        }
      } catch (lstatErr) {
        if (!isEnoent(lstatErr)) {
          throw lstatErr;
        }
      }

      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error('Path containment check failed: no existing ancestor directory', {
          cause: err,
        });
      }

      trailingSegments.unshift(path.basename(current));
      current = parent;
    }
  }

  const resolved =
    trailingSegments.length === 0 ? realAncestor : path.join(realAncestor, ...trailingSegments);

  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  const normalizedRoot = caseInsensitive ? safeRoot.toLowerCase() : safeRoot;
  const normalizedResolved = caseInsensitive ? resolved.toLowerCase() : resolved;
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;

  if (normalizedResolved !== normalizedRoot && !normalizedResolved.startsWith(prefix)) {
    throw new Error('Path containment check failed: resolved path escapes root directory');
  }

  return resolved;
}

/**
 * Normalizes a game directory path deterministically for the target OS platform.
 */
export function normalizeGameDir(
  gameDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const normalizedSep =
    platform === 'win32' ? gameDir.replace(/\//g, '\\') : gameDir.replace(/\\/g, '/');
  const resolved = pathImpl.resolve(normalizedSep);
  const root = pathImpl.parse(resolved).root;

  let stripped = resolved;
  while (stripped.length > root.length && stripped.endsWith(pathImpl.sep)) {
    stripped = stripped.slice(0, -1);
  }

  const nfc = stripped.normalize('NFC');
  return platform === 'win32' || platform === 'darwin' ? nfc.toLowerCase() : nfc;
}

/**
 * Computes the deterministic SHA-256 hex digest of a normalized game directory path.
 */
export function computeGameHash(
  gameDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  return createHash('sha256').update(normalizeGameDir(gameDir, platform), 'utf8').digest('hex');
}
