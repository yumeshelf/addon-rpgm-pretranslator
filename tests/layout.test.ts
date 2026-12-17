import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertContainedPath,
  computeGameHash,
  normalizeGameDir,
  type RealpathFn,
} from '../src/utils/path-safety.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('normalizeGameDir and computeGameHash', () => {
  it('normalizes separators, trailing slashes, and case on win32', () => {
    const a = normalizeGameDir('D:\\Games\\X\\', 'win32');
    const b = normalizeGameDir('d:/Games/X', 'win32');
    expect(a).toBe('d:\\games\\x');
    expect(a).toBe(b);
    expect(computeGameHash('D:\\Games\\X\\', 'win32')).toBe(
      computeGameHash('d:/Games/X', 'win32')
    );
  });

  it('normalizes case on darwin and preserves case sensitivity on linux', () => {
    expect(normalizeGameDir('/Games/X/', 'darwin')).toBe(normalizeGameDir('/games/x', 'darwin'));
    expect(computeGameHash('/Games/X/', 'darwin')).toBe(computeGameHash('/games/x', 'darwin'));

    expect(normalizeGameDir('/Games/X/', 'linux')).toBe('/Games/X');
    expect(normalizeGameDir('/games/x', 'linux')).toBe('/games/x');
    expect(computeGameHash('/Games/X/', 'linux')).not.toBe(computeGameHash('/games/x', 'linux'));
  });

  it('preserves filesystem root paths across platforms', () => {
    expect(normalizeGameDir('D:\\', 'win32')).toBe('d:\\');
    expect(normalizeGameDir('/', 'darwin')).toBe('/');
    expect(normalizeGameDir('/', 'linux')).toBe('/');
  });

  it('normalizes macOS NFD and NFC Japanese directory names identically', () => {
    const nfc = '/Users/player/ゲーム/テスト';
    const nfd = nfc.normalize('NFD');
    expect(nfd).not.toBe(nfc);
    expect(normalizeGameDir(nfd, 'darwin')).toBe(normalizeGameDir(nfc, 'darwin'));
    expect(computeGameHash(nfd, 'darwin')).toBe(computeGameHash(nfc, 'darwin'));
  });
});

describe('assertContainedPath', () => {
  it('accepts existing paths and not-yet-created nested destinations inside rootDir', async () => {
    const root = await makeTempDir('rpgm-path-safe-');
    const existingFile = path.join(root, 'System.json');
    await fs.writeFile(existingFile, '{}', 'utf8');

    const resolvedExisting = await assertContainedPath(root, existingFile);
    const realRoot = await fs.realpath(root);
    expect(resolvedExisting).toBe(path.join(realRoot, 'System.json'));

    const futureDest = path.join(root, 'backups', 'abc123', 'files', 'System.json.tmp');
    const resolvedFuture = await assertContainedPath(root, futureDest);
    expect(resolvedFuture).toBe(
      path.join(realRoot, 'backups', 'abc123', 'files', 'System.json.tmp')
    );
  });

  it('rejects NUL bytes, traversal escapes, and sibling prefix bypasses', async () => {
    const base = await makeTempDir('rpgm-path-prefix-');
    const root = path.join(base, 'game');
    const sibling = path.join(base, 'game-evil');
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(sibling, { recursive: true });

    await expect(assertContainedPath(root, path.join(root, 'System.json\0'))).rejects.toThrow(
      /NUL/i
    );
    await expect(assertContainedPath(root, path.join(root, '..', 'outside.json'))).rejects.toThrow(
      /escapes/i
    );
    await expect(assertContainedPath(root, path.join(sibling, 'System.json'))).rejects.toThrow(
      /escapes/i
    );
  });

  it('rejects directory symlinks/junctions escaping rootDir', async () => {
    const base = await makeTempDir('rpgm-path-symlink-');
    const root = path.join(base, 'game');
    const outside = path.join(base, 'outside');
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'secret.json'), '{}', 'utf8');

    const linkDir = path.join(root, 'escape-link');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(outside, linkDir, linkType);

    await expect(assertContainedPath(root, path.join(linkDir, 'secret.json'))).rejects.toThrow(
      /escapes/i
    );
    await expect(assertContainedPath(root, path.join(linkDir, 'new-file.json'))).rejects.toThrow(
      /escapes/i
    );
  });

  it('rejects intermediate dangling directory symlink/junction', async () => {
    const base = await makeTempDir('rpgm-path-dangling-dir-');
    const root = path.join(base, 'game');
    const missingTarget = path.join(base, 'does-not-exist');
    await fs.mkdir(root, { recursive: true });

    const danglingDir = path.join(root, 'dangling-dir');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(missingTarget, danglingDir, linkType);

    await expect(
      assertContainedPath(root, path.join(danglingDir, 'System.json'))
    ).rejects.toThrow(/dangling symbolic link/i);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects leaf dangling file symlink on POSIX',
    async () => {
      const base = await makeTempDir('rpgm-path-dangling-file-');
      const root = path.join(base, 'game');
      const missingTarget = path.join(base, 'missing-target.json');
      await fs.mkdir(root, { recursive: true });

      const danglingLeaf = path.join(root, 'System.json');
      await fs.symlink(missingTarget, danglingLeaf, 'file');

      await expect(assertContainedPath(root, danglingLeaf)).rejects.toThrow(
        /dangling symbolic link/i
      );
    }
  );

  it('terminates at filesystem root with ENOENT cause when no ancestor exists (injected realpathFn)', async () => {
    const root = await makeTempDir('rpgm-path-root-term-');
    const resolvedRoot = path.resolve(root);
    const enoentErr = Object.assign(new Error('ENOENT: no such file or directory'), {
      code: 'ENOENT',
    });

    const fakeRealpath: RealpathFn = async (targetPath: string) => {
      if (targetPath === resolvedRoot) {
        return resolvedRoot;
      }
      throw enoentErr;
    };

    const candidate = path.join(
      path.parse(resolvedRoot).root,
      '__nonexistent_root_term__',
      'nested',
      'file.json'
    );
    let caught: unknown;
    try {
      await assertContainedPath(root, candidate, { realpathFn: fakeRealpath });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/no existing ancestor directory/i);
    expect((caught as Error & { cause?: unknown }).cause).toBe(enoentErr);
  });

  it.skipIf(process.platform !== 'win32')(
    'terminates immediately on an unmounted Windows drive letter',
    async () => {
      const root = await makeTempDir('rpgm-path-win-drive-');
      let unmountedDrive: string | undefined;
      for (let code = 'Z'.charCodeAt(0); code >= 'D'.charCodeAt(0); code--) {
        const letter = String.fromCharCode(code);
        if (!fsSync.existsSync(`${letter}:\\`)) {
          unmountedDrive = letter;
          break;
        }
      }

      expect(unmountedDrive).toBeDefined();
      let caught: unknown;
      try {
        await assertContainedPath(root, `${unmountedDrive}:\\nonexistent\\file.json`);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/no existing ancestor directory/i);
      expect(((caught as Error & { cause?: NodeJS.ErrnoException }).cause)?.code).toBe('ENOENT');
    }
  );
});
