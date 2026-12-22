import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureWireMetadata,
  detectLayout,
  isWhitelistedRpgmDataFile,
  resolveContentRootSegments,
  RPGM_CONTENT_ROOTS,
} from '../src/rpgm/layout.js';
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

describe('isWhitelistedRpgmDataFile', () => {
  it('accepts all 12 static DB JSON files and Map<digits>.json', () => {
    const valid = [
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
      'Map001.json',
      'Map1.json',
      'Map9999.json',
    ];
    for (const name of valid) {
      expect(isWhitelistedRpgmDataFile(name), name).toBe(true);
    }
  });

  it('rejects traversal, separators, drive prefixes, dot-segments, NUL bytes, and non-whitelisted files', () => {
    const invalid = [
      '../package.json',
      'sub/System.json',
      'sub\\System.json',
      'C:System.json',
      '.',
      '..',
      'Map.json',
      'System.json\0',
      'evil.js',
      'Animations.json',
      'Tilesets.json',
      'CustomPlugin.json',
      '',
    ];
    for (const name of invalid) {
      expect(isWhitelistedRpgmDataFile(name), name).toBe(false);
    }
  });
});

describe('detectLayout', () => {
  it('detects MV www/data layout, filters non-whitelisted files, and ignores non-regular entries', async () => {
    const gameDir = await makeTempDir('rpgm-mv-');
    const dataDir = path.join(gameDir, 'www', 'data');
    await fs.mkdir(dataDir, { recursive: true });

    await fs.writeFile(path.join(dataDir, 'System.json'), '{}', 'utf8');
    await fs.writeFile(path.join(dataDir, 'Actors.json'), '[]', 'utf8');
    await fs.writeFile(path.join(dataDir, 'Map002.json'), '{}', 'utf8');
    await fs.writeFile(path.join(dataDir, 'Animations.json'), '[]', 'utf8');
    await fs.writeFile(path.join(dataDir, 'MapInfos.json'), '[]', 'utf8');
    await fs.writeFile(path.join(dataDir, 'CustomPlugin.json'), '{}', 'utf8');
    // Directory masquerading as a whitelisted Map file must be ignored
    await fs.mkdir(path.join(dataDir, 'Map001.json'));

    const detected = await detectLayout(gameDir);
    expect(detected.layout).toBe('www/data');
    expect(detected.dataDir).toBe(await fs.realpath(dataDir));
    expect(detected.files).toEqual(['Actors.json', 'Map002.json', 'MapInfos.json', 'System.json']);
  });

  it('detects MZ/MV data layout and ignores non-whitelisted files', async () => {
    const gameDir = await makeTempDir('rpgm-mz-');
    const dataDir = path.join(gameDir, 'data');
    await fs.mkdir(dataDir, { recursive: true });

    await fs.writeFile(path.join(dataDir, 'System.json'), '{}', 'utf8');
    await fs.writeFile(path.join(dataDir, 'Map001.json'), '{}', 'utf8');
    await fs.writeFile(path.join(dataDir, 'Tilesets.json'), '[]', 'utf8');

    const detected = await detectLayout(gameDir);
    expect(detected.layout).toBe('data');
    expect(detected.dataDir).toBe(await fs.realpath(dataDir));
    expect(detected.files).toEqual(['Map001.json', 'System.json']);
  });

  it('rejects escaping symlinked data directory', async () => {
    const base = await makeTempDir('rpgm-symlink-layout-');
    const gameDir = path.join(base, 'game');
    const outsideData = path.join(base, 'outside-data');
    await fs.mkdir(gameDir, { recursive: true });
    await fs.mkdir(outsideData, { recursive: true });
    await fs.writeFile(path.join(outsideData, 'System.json'), '{}', 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(outsideData, path.join(gameDir, 'data'), linkType);

    await expect(detectLayout(gameDir)).rejects.toThrow(/escapes/i);
  });

  it('throws when neither www/data/System.json nor data/System.json exists', async () => {
    const emptyDir = await makeTempDir('rpgm-empty-');
    await expect(detectLayout(emptyDir)).rejects.toThrow(
      /www\/data\/System\.json.*data\/System\.json.*bin\/www\/data\/System\.json.*bin\/data\/System\.json/i
    );
  });

  it('exposes RPGM_CONTENT_ROOTS and detects all four layouts in v1 precedence order', async () => {
    expect(RPGM_CONTENT_ROOTS).toEqual({
      'www/data': ['www'],
      data: [],
      'bin/www/data': ['bin', 'www'],
      'bin/data': ['bin'],
    });
    expect(resolveContentRootSegments('www/data')).toEqual(['www']);
    expect(resolveContentRootSegments('data')).toEqual([]);
    expect(resolveContentRootSegments('bin/www/data')).toEqual(['bin', 'www']);
    expect(resolveContentRootSegments('bin/data')).toEqual(['bin']);

    const gameDir = await makeTempDir('rpgm-multi-layout-');
    const writeSystem = async (rel: string) => {
      const dir = path.join(gameDir, rel);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'System.json'), '{}', 'utf8');
    };

    await writeSystem(path.join('bin', 'data'));
    expect((await detectLayout(gameDir)).layout).toBe('bin/data');

    await writeSystem(path.join('bin', 'www', 'data'));
    expect((await detectLayout(gameDir)).layout).toBe('bin/www/data');

    await writeSystem('data');
    expect((await detectLayout(gameDir)).layout).toBe('data');

    await writeSystem(path.join('www', 'data'));
    expect((await detectLayout(gameDir)).layout).toBe('www/data');
  });

  it('rejects in-tree symlinked System.json via lstatFn with pre-resolution candidate path', async () => {
    const gameDir = await makeTempDir('rpgm-lstat-sys-');
    const dataDir = path.join(gameDir, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    const realTargetPath = path.join(dataDir, 'RealSystem.json');
    const systemPath = path.join(dataDir, 'System.json');
    await fs.writeFile(realTargetPath, '{}', 'utf8');
    await fs.writeFile(systemPath, '{}', 'utf8');

    const observedPaths: string[] = [];
    const lstatFn = async (targetPath: string) => {
      observedPaths.push(targetPath);
      const real = await fs.lstat(targetPath);
      if (targetPath.endsWith(path.join('data', 'System.json'))) {
        return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
          isSymbolicLink: () => true,
          isFile: () => false,
        });
      }
      return real;
    };

    await expect(detectLayout(gameDir, { lstatFn })).rejects.toThrow(/not found/i);
    const matching = observedPaths.filter((p) => p.endsWith(path.join('data', 'System.json')));
    expect(matching.length).toBeGreaterThanOrEqual(1);
    for (const calledPath of matching) {
      expect(calledPath).not.toBe(realTargetPath);
    }
  });

  it('excludes in-tree symlinked Map001.json via lstatFn with pre-resolution candidate path', async () => {
    const gameDir = await makeTempDir('rpgm-lstat-map-');
    const dataDir = path.join(gameDir, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    const realTargetPath = path.join(dataDir, 'RealMap.json');
    await fs.writeFile(realTargetPath, '{}', 'utf8');
    await fs.writeFile(path.join(dataDir, 'System.json'), '{}', 'utf8');
    await fs.writeFile(path.join(dataDir, 'Map001.json'), '{}', 'utf8');

    const observedPaths: string[] = [];
    const lstatFn = async (targetPath: string) => {
      observedPaths.push(targetPath);
      const real = await fs.lstat(targetPath);
      if (targetPath.endsWith(path.join('data', 'Map001.json'))) {
        return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
          isSymbolicLink: () => true,
          isFile: () => false,
        });
      }
      return real;
    };

    const detected = await detectLayout(gameDir, { lstatFn });
    expect(detected.files).toEqual(['System.json']);
    const matching = observedPaths.filter((p) => p.endsWith(path.join('data', 'Map001.json')));
    expect(matching).toHaveLength(1);
    expect(matching[0]).not.toBe(realTargetPath);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects real POSIX in-tree symlinked System.json and Map001.json',
    async () => {
      const gameDir = await makeTempDir('rpgm-posix-sym-');
      const dataDir = path.join(gameDir, 'data');
      await fs.mkdir(dataDir, { recursive: true });
      const targetFile = path.join(dataDir, 'RealTarget.json');
      await fs.writeFile(targetFile, '{}', 'utf8');
      await fs.symlink(targetFile, path.join(dataDir, 'System.json'), 'file');

      await expect(detectLayout(gameDir)).rejects.toThrow(/not found/i);

      await fs.unlink(path.join(dataDir, 'System.json'));
      await fs.writeFile(path.join(dataDir, 'System.json'), '{}', 'utf8');
      await fs.symlink(targetFile, path.join(dataDir, 'Map001.json'), 'file');

      const detected = await detectLayout(gameDir);
      expect(detected.files).toEqual(['System.json']);
    }
  );
});

describe('captureWireMetadata', () => {
  it('captures UTF-8 BOM, CRLF line endings, and 2-space indent', () => {
    const buf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{\r\n  "gameTitle": "Test"\r\n}\r\n', 'utf8'),
    ]);
    expect(captureWireMetadata(buf)).toEqual({
      hasBom: true,
      lineEnding: '\r\n',
      indent: 2,
    });
  });

  it('captures LF line endings without BOM and 4-space indent', () => {
    const buf = Buffer.from('{\n    "gameTitle": "Test"\n}\n', 'utf8');
    expect(captureWireMetadata(buf)).toEqual({
      hasBom: false,
      lineEnding: '\n',
      indent: 4,
    });
  });

  it('captures minified single-line JSON as LF with null indent', () => {
    const buf = Buffer.from('{"gameTitle":"Test"}', 'utf8');
    expect(captureWireMetadata(buf)).toEqual({
      hasBom: false,
      lineEnding: '\n',
      indent: null,
    });
  });

  it('captures compact per-row multiline JSON as null indent', () => {
    const buf = Buffer.from('[\r\nnull,\r\n{"id":1,"name":"Harold"}\r\n]\r\n', 'utf8');
    expect(captureWireMetadata(buf)).toEqual({
      hasBom: false,
      lineEnding: '\r\n',
      indent: null,
    });
  });
});
