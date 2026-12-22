import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTranslateAction } from '../src/actions.js';
import type { TranslateCommand } from '../src/cli-args.js';
import { readBoundedFromHandle, sha256Hex } from '../src/storage/atomic-fs.js';
import {
  MAX_BACKUP_MANIFEST_BYTES,
  migrateLegacyV1BackupIfPresent,
} from '../src/storage/legacy-v1-migration.js';
import { assertContainedPath, computeGameHash } from '../src/utils/path-safety.js';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeStats(overrides: Partial<{
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size: number;
}>): Stats {
  return {
    isFile: () => overrides.isFile ?? false,
    isDirectory: () => overrides.isDirectory ?? false,
    isSymbolicLink: () => overrides.isSymbolicLink ?? false,
    size: overrides.size ?? 0,
  } as unknown as Stats;
}

async function seedLegacyBackup(params: {
  addonDataDir: string;
  gameHash: string;
  layout: 'data' | 'www/data';
  files: Record<string, string | Buffer>;
  manifestOverride?: unknown;
  rawManifestText?: string;
}): Promise<{
  backupDir: string;
  filesDir: string;
  manifestPath: string;
}> {
  const backupDir = path.join(params.addonDataDir, 'backups', params.gameHash);
  const filesDir = path.join(backupDir, 'files');
  await fs.mkdir(filesDir, { recursive: true });

  const manifestFiles: Record<string, { size: number; sha256: string }> = {};
  for (const [name, content] of Object.entries(params.files)) {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    await fs.writeFile(path.join(filesDir, name), buf);
    manifestFiles[name] = { size: buf.byteLength, sha256: sha256Hex(buf) };
  }

  const manifestPath = path.join(backupDir, 'manifest.json');
  if (params.rawManifestText !== undefined) {
    await fs.writeFile(manifestPath, params.rawManifestText, 'utf8');
  } else {
    const manifestObj = params.manifestOverride ?? {
      schemaVersion: 1,
      gameHash: params.gameHash,
      layout: params.layout,
      files: manifestFiles,
    };
    await fs.writeFile(manifestPath, JSON.stringify(manifestObj), 'utf8');
  }

  return { backupDir, filesDir, manifestPath };
}

async function startMockOpenAiServer(): Promise<{ url: string; getCalls: () => number }> {
  let calls = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      calls += 1;
      const body = Buffer.concat(chunks).toString('utf8');
      const parsed = JSON.parse(body) as {
        messages: Array<{ role: string; content: string }>;
      };
      const userContent = parsed.messages.find((m) => m.role === 'user')?.content ?? '{}';
      const userPayload = JSON.parse(userContent) as {
        items: Array<{ id: number; text: string }>;
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: userPayload.items.map((it) => ({ id: it.id, text: `EN:${it.text}` })),
                }),
              },
            },
          ],
        })
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}/v1`, getCalls: () => calls };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        })
    )
  );
  await Promise.all(
    tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {}))
  );
});

describe('readBoundedFromHandle & assertContainedPath lstatFn seam', () => {
  it('reassembles multi-chunk short reads cleanly without truncation', async () => {
    const payload = Buffer.from('hello-world-short-read-test-payload', 'utf8');
    let readCalls = 0;
    const fakeHandle = {
      read: async (buf: Buffer, offset: number, length: number, position: number) => {
        readCalls += 1;
        if (position >= payload.byteLength) {
          return { bytesRead: 0, buffer: buf };
        }
        const chunkLen = Math.min(5, length, payload.byteLength - position);
        payload.copy(buf, offset, position, position + chunkLen);
        return { bytesRead: chunkLen, buffer: buf };
      },
    } as unknown as fs.FileHandle;

    const result = await readBoundedFromHandle(fakeHandle, payload.byteLength + 10);
    expect(result.equals(payload)).toBe(true);
    expect(readCalls).toBeGreaterThan(2);
  });

  it('caps readBoundedFromHandle at maxBytes + 1 bytes', async () => {
    const payload = Buffer.alloc(32, 0x41);
    const fakeHandle = {
      read: async (buf: Buffer, offset: number, length: number, position: number) => {
        const chunkLen = Math.min(6, length, payload.byteLength - position);
        if (chunkLen <= 0) return { bytesRead: 0, buffer: buf };
        payload.copy(buf, offset, position, position + chunkLen);
        return { bytesRead: chunkLen, buffer: buf };
      },
    } as unknown as fs.FileHandle;

    const result = await readBoundedFromHandle(fakeHandle, 10);
    expect(result.byteLength).toBe(11);
  });

  it('rejects dangling symlink via injected lstatFn in assertContainedPath ENOENT branch', async () => {
    const rootDir = path.resolve('/virtual/root');
    const candidate = path.join(rootDir, 'dangling-link');
    const lstatSpy = vi.fn(async (targetPath: string) => {
      if (path.resolve(targetPath) === path.resolve(candidate)) {
        return makeFakeStats({ isSymbolicLink: true });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const realpathSpy = vi.fn(async (targetPath: string) => {
      if (path.resolve(targetPath) === path.resolve(rootDir)) {
        return rootDir;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    await expect(
      assertContainedPath(rootDir, candidate, { realpathFn: realpathSpy, lstatFn: lstatSpy })
    ).rejects.toThrow(/dangling symbolic link/);
    expect(lstatSpy).toHaveBeenCalledTimes(1);
  });

  it('does not call lstatFn on live paths in assertContainedPath', async () => {
    const dir = await makeTempDir('rpgm-live-path-');
    const file = path.join(dir, 'System.json');
    await fs.writeFile(file, '{}', 'utf8');
    const lstatSpy = vi.fn(async (targetPath: string) => fs.lstat(targetPath));

    const resolved = await assertContainedPath(dir, file, { lstatFn: lstatSpy });
    expect(resolved).toBe(await fs.realpath(file));
    expect(lstatSpy).not.toHaveBeenCalled();
  });
});

describe('migrateLegacyV1BackupIfPresent', () => {
  it('returns migrated:false as a clean no-op when no legacy backup exists', async () => {
    const gameDir = await makeTempDir('rpgm-v1-noop-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-noop-data-');
    const res = await migrateLegacyV1BackupIfPresent({
      gameDir,
      addonDataDir,
      gameHash: computeGameHash(gameDir),
      detectedLayout: 'data',
    });
    expect(res).toEqual({ migrated: false, restoredFiles: 0 });
  });

  it('rethrows non-ENOENT errors from initial backup dir lstatFn unwrapped', async () => {
    const gameDir = await makeTempDir('rpgm-v1-eacces-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-eacces-data-');
    const gameHash = computeGameHash(gameDir);
    const lstatFn = async (targetPath: string) => {
      if (targetPath.includes(path.join('backups', gameHash))) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return fs.lstat(targetPath);
    };

    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        lstatFn,
      })
    ).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('restores data and www/data layouts and removes backup directory', async () => {
    for (const layout of ['data', 'www/data'] as const) {
      const gameDir = await makeTempDir(`rpgm-v1-restore-${layout.replace('/', '-')}-`);
      const addonDataDir = await makeTempDir('rpgm-v1-restore-data-');
      const dataDir = path.join(gameDir, ...layout.split('/'));
      await fs.mkdir(dataDir, { recursive: true });
      await fs.writeFile(path.join(dataDir, 'System.json'), '{"gameTitle":"MODIFIED"}', 'utf8');

      const originalSystem = JSON.stringify({ gameTitle: 'ORIGINAL' });
      const originalMap = JSON.stringify({ displayName: 'MAP2' });
      const gameHash = computeGameHash(gameDir);
      const { backupDir } = await seedLegacyBackup({
        addonDataDir,
        gameHash,
        layout,
        files: {
          'System.json': originalSystem,
          'Map002.json': originalMap,
        },
      });

      const res = await migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: layout,
      });

      expect(res).toEqual({ migrated: true, restoredFiles: 2 });
      expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe(originalSystem);
      expect(await fs.readFile(path.join(dataDir, 'Map002.json'), 'utf8')).toBe(originalMap);
      await expect(fs.stat(backupDir)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('auto-restores missing Map002.json during runTranslateAction and promotes it into v2 sidecar', async () => {
    const gameDir = await makeTempDir('rpgm-v1-e2e-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-e2e-data-');
    const dataDir = path.join(gameDir, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, 'System.json'), '{"gameTitle":"MUTATED"}', 'utf8');

    const gameHash = computeGameHash(gameDir);
    const { backupDir } = await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: {
        'System.json': JSON.stringify({ gameTitle: 'OriginalTitle' }),
        'Map002.json': JSON.stringify({ displayName: 'OriginalMap' }),
      },
    });

    const mockServer = await startMockOpenAiServer();
    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: mockServer.url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    await runTranslateAction(cmd, { progress: () => {} });

    expect(mockServer.getCalls()).toBeGreaterThan(0);
    await expect(fs.stat(backupDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8'))).toEqual({
      gameTitle: 'OriginalTitle',
    });
    expect(JSON.parse(await fs.readFile(path.join(dataDir, 'Map002.json'), 'utf8'))).toEqual({
      displayName: 'OriginalMap',
    });

    const sidecarDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    expect(JSON.parse(await fs.readFile(path.join(sidecarDir, 'System.json'), 'utf8'))).toEqual({
      gameTitle: 'EN:OriginalTitle',
    });
    expect(JSON.parse(await fs.readFile(path.join(sidecarDir, 'Map002.json'), 'utf8'))).toEqual({
      displayName: 'EN:OriginalMap',
    });
  });

  it('rejects symlinked or non-directory addonDataDir before reading manifest.json or restoring', async () => {
    const gameDir = await makeTempDir('rpgm-v1-addondir-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-addondir-data-');
    const dataDir = path.join(gameDir, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, 'System.json'), '{"gameTitle":"KEEP"}', 'utf8');

    const gameHash = computeGameHash(gameDir);
    const { backupDir } = await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: { 'System.json': '{"gameTitle":"ORIG"}' },
    });

    const mockServer = await startMockOpenAiServer();
    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: mockServer.url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    for (const badStats of [
      makeFakeStats({ isDirectory: true, isSymbolicLink: true }),
      makeFakeStats({ isFile: true, isDirectory: false, isSymbolicLink: false }),
    ]) {
      const lstatFn = async (targetPath: string) => {
        if (path.resolve(targetPath) === path.resolve(addonDataDir)) {
          return badStats;
        }
        return fs.lstat(targetPath);
      };
      await expect(runTranslateAction(cmd, { progress: () => {}, lstatFn })).rejects.toThrow(
        /addonDataDir must be a regular directory/
      );
      expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe(
        '{"gameTitle":"KEEP"}'
      );
      await expect(fs.stat(backupDir)).resolves.toBeDefined();
    }
  });

  it('rejects corrupt JSON manifest with SyntaxError cause and array manifest, preserving backup', async () => {
    const gameDir = await makeTempDir('rpgm-v1-corrupt-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-corrupt-data-');
    const gameHash = computeGameHash(gameDir);
    const { backupDir, manifestPath } = await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: { 'System.json': '{}' },
      rawManifestText: '{not-json',
    });

    let caught: unknown;
    try {
      await migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/Phase 1 verify/);
    expect((caught as Error).cause).toBeInstanceOf(SyntaxError);
    await expect(fs.stat(backupDir)).resolves.toBeDefined();

    await fs.writeFile(manifestPath, '[]', 'utf8');
    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
      })
    ).rejects.toThrow(/plain object/);
    await expect(fs.stat(backupDir)).resolves.toBeDefined();
  });

  it('rejects oversized manifest via both lstatFn spy (before readFileFn) and default descriptor-bound read', async () => {
    const gameDir = await makeTempDir('rpgm-v1-oversize-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-oversize-data-');
    const gameHash = computeGameHash(gameDir);
    const { backupDir, manifestPath } = await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: { 'System.json': '{}' },
    });

    const readFileSpy = vi.fn(async () => Buffer.from('{}', 'utf8'));
    const lstatOversize = async (targetPath: string) => {
      if (path.resolve(targetPath) === path.resolve(manifestPath)) {
        return makeFakeStats({ isFile: true, size: MAX_BACKUP_MANIFEST_BYTES + 1 });
      }
      return fs.lstat(targetPath);
    };

    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        lstatFn: lstatOversize,
        readFileFn: readFileSpy,
      })
    ).rejects.toThrow(/Phase 1 verify/);
    expect(readFileSpy).not.toHaveBeenCalled();

    // Default runtime path without readFileFn on an actually oversized on-disk manifest
    await fs.writeFile(manifestPath, 'x'.repeat(MAX_BACKUP_MANIFEST_BYTES + 1), 'utf8');
    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
      })
    ).rejects.toThrow(/Phase 1 verify/);
    await expect(fs.stat(backupDir)).resolves.toBeDefined();
  });

  it('rejects non-file manifest.json, non-directory files/, and non-directory backup dir without calling readFileFn', async () => {
    const gameDir = await makeTempDir('rpgm-v1-types-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-types-data-');
    const gameHash = computeGameHash(gameDir);
    const { backupDir, filesDir, manifestPath } = await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: { 'System.json': '{}' },
    });

    const readFileSpy = vi.fn(async () => Buffer.from('{}', 'utf8'));
    const cases: Array<{ target: string; stats: Stats }> = [
      { target: manifestPath, stats: makeFakeStats({ isFile: false, isSymbolicLink: false, size: 0 }) },
      { target: filesDir, stats: makeFakeStats({ isFile: true, isDirectory: false, isSymbolicLink: false }) },
      { target: backupDir, stats: makeFakeStats({ isFile: true, isDirectory: false, isSymbolicLink: false }) },
    ];

    for (const c of cases) {
      readFileSpy.mockClear();
      const lstatFn = async (targetPath: string) => {
        if (path.resolve(targetPath) === path.resolve(c.target)) {
          return c.stats;
        }
        return fs.lstat(targetPath);
      };
      await expect(
        migrateLegacyV1BackupIfPresent({
          gameDir,
          addonDataDir,
          gameHash,
          detectedLayout: 'data',
          lstatFn,
          readFileFn: readFileSpy,
        })
      ).rejects.toThrow(/Phase 1 verify/);
      expect(readFileSpy).not.toHaveBeenCalled();
    }
  });

  it('validates schema strictly: empty/invalid files, nested FORBIDDEN_KEYS, hash/layout/whitelist/size/sha256', async () => {
    const gameDir = await makeTempDir('rpgm-v1-schema-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-schema-data-');
    const gameHash = computeGameHash(gameDir);
    const validContent = '{"gameTitle":"OK"}';
    const validSha = sha256Hex(validContent);
    const { manifestPath } = await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: { 'System.json': validContent },
    });

    const invalidManifests: Array<{ label: string; raw: string; detectedLayout?: 'data' | 'bin/data' }> = [
      {
        label: 'empty files',
        raw: JSON.stringify({ schemaVersion: 1, gameHash, layout: 'data', files: {} }),
      },
      {
        label: 'array files',
        raw: JSON.stringify({ schemaVersion: 1, gameHash, layout: 'data', files: [] }),
      },
      {
        label: 'array entry',
        raw: JSON.stringify({ schemaVersion: 1, gameHash, layout: 'data', files: { 'System.json': [] } }),
      },
      {
        label: 'forbidden key inside files',
        raw: `{"schemaVersion":1,"gameHash":"${gameHash}","layout":"data","files":{"__proto__":{"size":0,"sha256":"${validSha}"}}}`,
      },
      {
        label: 'forbidden key inside entry',
        raw: `{"schemaVersion":1,"gameHash":"${gameHash}","layout":"data","files":{"System.json":{"size":${validContent.length},"sha256":"${validSha}","constructor":{}}}}`,
      },
      {
        label: 'gameHash mismatch',
        raw: JSON.stringify({
          schemaVersion: 1,
          gameHash: '0'.repeat(64),
          layout: 'data',
          files: { 'System.json': { size: validContent.length, sha256: validSha } },
        }),
      },
      {
        label: 'bin/data layout mismatch',
        raw: JSON.stringify({
          schemaVersion: 1,
          gameHash,
          layout: 'data',
          files: { 'System.json': { size: validContent.length, sha256: validSha } },
        }),
        detectedLayout: 'bin/data',
      },
      {
        label: 'non-whitelisted filename',
        raw: JSON.stringify({
          schemaVersion: 1,
          gameHash,
          layout: 'data',
          files: { '../evil.json': { size: 0, sha256: validSha } },
        }),
      },
      {
        label: 'uppercase sha256',
        raw: JSON.stringify({
          schemaVersion: 1,
          gameHash,
          layout: 'data',
          files: { 'System.json': { size: validContent.length, sha256: validSha.toUpperCase() } },
        }),
      },
      {
        label: 'negative size',
        raw: JSON.stringify({
          schemaVersion: 1,
          gameHash,
          layout: 'data',
          files: { 'System.json': { size: -1, sha256: validSha } },
        }),
      },
      {
        label: 'float size',
        raw: JSON.stringify({
          schemaVersion: 1,
          gameHash,
          layout: 'data',
          files: { 'System.json': { size: 1.5, sha256: validSha } },
        }),
      },
      {
        label: 'lstat size mismatch',
        raw: JSON.stringify({
          schemaVersion: 1,
          gameHash,
          layout: 'data',
          files: { 'System.json': { size: validContent.length + 1, sha256: validSha } },
        }),
      },
      {
        label: 'sha256 content mismatch',
        raw: JSON.stringify({
          schemaVersion: 1,
          gameHash,
          layout: 'data',
          files: { 'System.json': { size: validContent.length, sha256: 'a'.repeat(64) } },
        }),
      },
    ];

    for (const tc of invalidManifests) {
      await fs.writeFile(manifestPath, tc.raw, 'utf8');
      await expect(
        migrateLegacyV1BackupIfPresent({
          gameDir,
          addonDataDir,
          gameHash,
          detectedLayout: tc.detectedLayout ?? 'data',
        }),
        tc.label
      ).rejects.toThrow(/Phase 1 verify/);
    }
  });

  it('defends against Phase 1 -> Phase 2 TOCTOU content mutation and symlink flip', async () => {
    const gameDir = await makeTempDir('rpgm-v1-toctou-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-toctou-data-');
    const dataDir = path.join(gameDir, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, 'System.json'), '{"gameTitle":"KEEP"}', 'utf8');

    const gameHash = computeGameHash(gameDir);
    const { backupDir, filesDir } = await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: { 'System.json': '{"gameTitle":"ORIG"}' },
    });

    // (1) Content mutation between Phase 1 and Phase 2
    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        progress: () => {
          void fs.writeFile(path.join(filesDir, 'System.json'), '{"gameTitle":"EVIL"}', 'utf8');
        },
      })
    ).rejects.toThrow(/Phase 2 restore/);
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe('{"gameTitle":"KEEP"}');
    await expect(fs.stat(backupDir)).resolves.toBeDefined();

    // Restore valid content for (2) symlink flip between Phase 1 and Phase 2
    await fs.writeFile(path.join(filesDir, 'System.json'), '{"gameTitle":"ORIG"}', 'utf8');
    let srcLstatCount = 0;
    const targetSrc = path.join(filesDir, 'System.json');
    const flipLstat = async (targetPath: string) => {
      if (path.resolve(targetPath) === path.resolve(targetSrc)) {
        srcLstatCount += 1;
        if (srcLstatCount >= 2) {
          return makeFakeStats({ isFile: false, isSymbolicLink: true });
        }
      }
      return fs.lstat(targetPath);
    };

    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        lstatFn: flipLstat,
      })
    ).rejects.toThrow(/Phase 2 restore/);
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe('{"gameTitle":"KEEP"}');
    await expect(fs.stat(backupDir)).resolves.toBeDefined();
  });

  it('rejects symlinked destination on entry #2 before mutating entry #1 and preserves backup', async () => {
    const gameDir = await makeTempDir('rpgm-v1-dest-sym-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-dest-sym-data-');
    const dataDir = path.join(gameDir, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, 'System.json'), '{"gameTitle":"UNTOUCHED"}', 'utf8');

    const gameHash = computeGameHash(gameDir);
    const { backupDir } = await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: {
        'System.json': '{"gameTitle":"NEW1"}',
        'Map002.json': '{"displayName":"NEW2"}',
      },
    });

    const destMap = path.join(dataDir, 'Map002.json');
    const lstatFn = async (targetPath: string) => {
      if (path.resolve(targetPath) === path.resolve(destMap)) {
        return makeFakeStats({ isSymbolicLink: true });
      }
      return fs.lstat(targetPath);
    };

    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        lstatFn,
      })
    ).rejects.toThrow(/Map002\.json/);
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe(
      '{"gameTitle":"UNTOUCHED"}'
    );
    await expect(fs.stat(backupDir)).resolves.toBeDefined();
  });

  it('rejects escaped realpath in assertContainedPath check', async () => {
    const gameDir = await makeTempDir('rpgm-v1-escape-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-escape-data-');
    const gameHash = computeGameHash(gameDir);
    await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: { 'System.json': '{}' },
    });

    const backupDir = path.join(addonDataDir, 'backups', gameHash);
    const realpathFn = async (targetPath: string) => {
      if (path.resolve(targetPath) === path.resolve(backupDir)) {
        return path.resolve(addonDataDir, '..', 'outside');
      }
      return fs.realpath(targetPath);
    };

    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        realpathFn,
      })
    ).rejects.toThrow(/escapes root directory/);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects real symlinked backup file via O_NOFOLLOW/ELOOP or lstat on POSIX',
    async () => {
      const gameDir = await makeTempDir('rpgm-v1-posix-sym-game-');
      const addonDataDir = await makeTempDir('rpgm-v1-posix-sym-data-');
      const outsideFile = path.join(gameDir, 'outside.json');
      await fs.writeFile(outsideFile, '{"gameTitle":"OUTSIDE"}', 'utf8');

      const gameHash = computeGameHash(gameDir);
      const { filesDir } = await seedLegacyBackup({
        addonDataDir,
        gameHash,
        layout: 'data',
        files: { 'System.json': '{"gameTitle":"OUTSIDE"}' },
      });
      await fs.unlink(path.join(filesDir, 'System.json'));
      await fs.symlink(outsideFile, path.join(filesDir, 'System.json'));

      await expect(
        migrateLegacyV1BackupIfPresent({
          gameDir,
          addonDataDir,
          gameHash,
          detectedLayout: 'data',
        })
      ).rejects.toThrow(/Phase 1 verify/);
    }
  );

  it('honors AbortSignal before run, after file #1, and right before Phase 3 cleanup', async () => {
    const gameDir = await makeTempDir('rpgm-v1-abort-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-abort-data-');
    await fs.mkdir(path.join(gameDir, 'data'), { recursive: true });
    const gameHash = computeGameHash(gameDir);
    const { backupDir } = await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: {
        'System.json': '{"gameTitle":"ONE"}',
        'Map002.json': '{"displayName":"TWO"}',
      },
    });

    // Already aborted
    const ac0 = new AbortController();
    ac0.abort();
    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        signal: ac0.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fs.stat(backupDir)).resolves.toBeDefined();

    // Abort after file #1
    const ac1 = new AbortController();
    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        signal: ac1.signal,
        progress: (ev) => {
          if (ev.step.includes('(1/2)')) ac1.abort();
        },
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fs.stat(backupDir)).resolves.toBeDefined();

    // Abort after final Phase 2 file (right before Phase 3 rm)
    const ac2 = new AbortController();
    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        signal: ac2.signal,
        progress: (ev) => {
          if (ev.step.includes('(2/2)')) ac2.abort();
        },
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fs.stat(backupDir)).resolves.toBeDefined();
  });

  it('destroys stream cleanly on mid-stream oversize and preserves cause on read errors', async () => {
    const gameDir = await makeTempDir('rpgm-v1-stream-game-');
    const addonDataDir = await makeTempDir('rpgm-v1-stream-data-');
    const gameHash = computeGameHash(gameDir);
    await seedLegacyBackup({
      addonDataDir,
      gameHash,
      layout: 'data',
      files: { 'System.json': '12345' },
    });

    let streamClosed = false;
    await expect(
      migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        createReadStreamFn: () => {
          const s = Readable.from([Buffer.from('123456', 'utf8')]);
          s.on('close', () => {
            streamClosed = true;
          });
          return s;
        },
      })
    ).rejects.toThrow(/exceeded expected size/);
    expect(streamClosed).toBe(true);

    const readErr = Object.assign(new Error('disk error'), { code: 'EIO' });
    let caught: unknown;
    try {
      await migrateLegacyV1BackupIfPresent({
        gameDir,
        addonDataDir,
        gameHash,
        detectedLayout: 'data',
        readFileFn: async () => {
          throw readErr;
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).cause).toBe(readErr);
  });
});
