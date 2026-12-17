import { getEventListeners } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic } from '../src/storage/atomic-fs.js';
import {
  BackupIntegrityError,
  ensureBackup,
  parseBackupManifestV1,
  restoreBackup,
  type ReadFileBufferFn,
} from '../src/storage/backup-store.js';
import { computeGameHash } from '../src/utils/path-safety.js';
import { cancellableSleep, MAX_SLEEP_MS } from '../src/utils/sleep.js';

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

describe('cancellableSleep', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('detaches abort listeners across 15 consecutive completed sleeps', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();

    for (let i = 0; i < 15; i++) {
      const p = cancellableSleep(10, controller.signal);
      await vi.advanceTimersByTimeAsync(10);
      await p;
    }

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects immediately on mid-sleep abort with zero leaked listeners or timers', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();

    const p = cancellableSleep(5_000, controller.signal);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();

    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects immediately on pre-aborted signal with zero timers', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();

    await expect(cancellableSleep(100, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves immediately for ms === 0 with zero timers and zero listeners', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();

    await expect(cancellableSleep(0, controller.signal)).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('rejects out-of-range durations with RangeError and zero timers or listeners', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const invalidValues = [-1, Number.NaN, Number.POSITIVE_INFINITY, MAX_SLEEP_MS + 1];

    for (const ms of invalidValues) {
      await expect(cancellableSleep(ms, controller.signal)).rejects.toThrow(RangeError);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    }
  });
});

describe('writeFileAtomic', () => {
  it('recovers from transient EBUSY/EPERM rename errors via injected renameFn and sleepFn', async () => {
    const dir = await makeTempDir('rpgm-atomic-retry-');
    const target = path.join(dir, 'System.json');
    let attempts = 0;
    const sleepCalls: number[] = [];

    await writeFileAtomic(target, '{"ok":true}', {
      maxRenameAttempts: 5,
      retryDelayMs: 10,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      renameFn: async (oldPath, newPath) => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        }
        if (attempts === 2) {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
        await fs.rename(oldPath, newPath);
      },
    });

    expect(attempts).toBe(3);
    expect(sleepCalls).toEqual([10, 20]);
    expect(await fs.readFile(target, 'utf8')).toBe('{"ok":true}');
    const remaining = await fs.readdir(dir);
    expect(remaining).toEqual(['System.json']);
  });

  it('cleans up unique .tmp files on rename failure and rejects pre-aborted signals without creating .tmp', async () => {
    const dir = await makeTempDir('rpgm-atomic-cleanup-');
    const target = path.join(dir, 'System.json');

    // Pre-aborted signal creates zero files
    const abortedController = new AbortController();
    abortedController.abort();
    await expect(
      writeFileAtomic(target, '{}', { signal: abortedController.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.readdir(dir)).toEqual([]);

    // Non-retryable rename failure cleans up .tmp file
    await expect(
      writeFileAtomic(target, '{}', {
        renameFn: async () => {
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        },
      })
    ).rejects.toThrow(/ENOSPC/);
    expect(await fs.readdir(dir)).toEqual([]);

    // Mid-retry AbortSignal cleans up .tmp file
    const midController = new AbortController();
    await expect(
      writeFileAtomic(target, '{}', {
        signal: midController.signal,
        sleepFn: async () => {
          midController.abort();
          throw new DOMException('Aborted', 'AbortError');
        },
        renameFn: async () => {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        },
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

async function createSampleGame(
  layout: 'data' | 'www/data' = 'data'
): Promise<{ gameDir: string; dataDir: string; files: Record<string, string> }> {
  const gameDir = await makeTempDir('rpgm-game-');
  const dataDir =
    layout === 'www/data' ? path.join(gameDir, 'www', 'data') : path.join(gameDir, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const files: Record<string, string> = {
    'System.json': '{"gameTitle":"テスト"}',
    'Map001.json': '{"displayName":"森","events":[]}',
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dataDir, name), content, 'utf8');
  }
  return { gameDir, dataDir, files };
}

describe('ensureBackup, restoreBackup, and parseBackupManifestV1', () => {
  it('creates immutable first-run backup when addonDataDir does not yet exist and never persists gameDir', async () => {
    const { gameDir, dataDir, files } = await createSampleGame('data');
    const base = await makeTempDir('rpgm-addon-base-');
    const addonDataDir = path.join(base, 'nonexistent-addon-data');

    const first = await ensureBackup(addonDataDir, gameDir, 'data', ['System.json', 'Map001.json']);
    expect(first.status).toBe('created');
    expect(first.gameHash).toBe(computeGameHash(gameDir));
    expect(Object.keys(first.manifest.files).sort()).toEqual(['Map001.json', 'System.json']);

    const manifestPath = path.join(addonDataDir, 'backups', first.gameHash, 'manifest.json');
    const manifestText = await fs.readFile(manifestPath, 'utf8');
    expect(manifestText).toContain(first.gameHash);
    expect(manifestText).not.toContain(gameDir);

    // Mutate gameDir; second ensureBackup must return existing pristine snapshot without overwriting
    await fs.writeFile(path.join(dataDir, 'System.json'), '{"gameTitle":"TRANSLATED"}', 'utf8');
    const second = await ensureBackup(addonDataDir, gameDir, 'data', [
      'System.json',
      'Map001.json',
    ]);
    expect(second.status).toBe('existing');
    expect(
      await fs.readFile(path.join(second.backupFilesDir, 'System.json'), 'utf8')
    ).toBe(files['System.json']);
  });

  it('rejects EISDIR probe on manifest.json with BackupIntegrityError without mutating gameDir', async () => {
    const { gameDir, dataDir, files } = await createSampleGame('data');
    const addonDataDir = await makeTempDir('rpgm-addon-eisdir-');
    const gameHash = computeGameHash(gameDir);
    const manifestDir = path.join(addonDataDir, 'backups', gameHash, 'manifest.json');
    await fs.mkdir(manifestDir, { recursive: true });

    await expect(
      ensureBackup(addonDataDir, gameDir, 'data', ['System.json'])
    ).rejects.toBeInstanceOf(BackupIntegrityError);
    expect((await fs.stat(manifestDir)).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe(
      files['System.json']
    );
  });

  it('rejects symlinked <addonDataDir>/backups escape before reading or creating files', async () => {
    const { gameDir, dataDir, files } = await createSampleGame('data');
    const addonDataDir = await makeTempDir('rpgm-addon-sym-');
    const externalDir = await makeTempDir('rpgm-ext-backups-');
    const gameHash = computeGameHash(gameDir);

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(externalDir, path.join(addonDataDir, 'backups'), linkType);

    // (a) Seed malformed JSON in externalDir; containment must reject BEFORE JSON.parse
    const extGameDir = path.join(externalDir, gameHash);
    await fs.mkdir(extGameDir, { recursive: true });
    await fs.writeFile(path.join(extGameDir, 'manifest.json'), '{corrupt', 'utf8');

    for (const op of [
      () => ensureBackup(addonDataDir, gameDir, 'data', ['System.json']),
      () => restoreBackup(addonDataDir, gameDir),
    ]) {
      let caught: unknown;
      try {
        await op();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BackupIntegrityError);
      const cause = (caught as Error & { cause?: unknown }).cause;
      expect(cause).not.toBeInstanceOf(SyntaxError);
      expect((caught as Error).message).toMatch(/containment/i);
    }

    // (b) First-run ensureBackup against empty externalDir creates zero files externally
    await fs.rm(extGameDir, { recursive: true, force: true });
    await expect(
      ensureBackup(addonDataDir, gameDir, 'data', ['System.json'])
    ).rejects.toBeInstanceOf(BackupIntegrityError);
    expect(await fs.readdir(externalDir)).toEqual([]);
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe(
      files['System.json']
    );
  });

  it('rejects corrupted existing backup and mismatched layout in ensureBackup', async () => {
    const { gameDir } = await createSampleGame('www/data');
    const addonDataDir = await makeTempDir('rpgm-addon-corrupt-');
    const created = await ensureBackup(addonDataDir, gameDir, 'www/data', ['System.json']);

    // Mismatched layout ('data' when manifest has 'www/data')
    await expect(
      ensureBackup(addonDataDir, gameDir, 'data', ['System.json'])
    ).rejects.toBeInstanceOf(BackupIntegrityError);

    // Corrupt backed-up file
    await fs.writeFile(path.join(created.backupFilesDir, 'System.json'), '{"tampered":1}', 'utf8');
    await expect(
      ensureBackup(addonDataDir, gameDir, 'www/data', ['System.json'])
    ).rejects.toBeInstanceOf(BackupIntegrityError);
  });

  it('validates parseBackupManifestV1 strictly on both ensureBackup and restoreBackup', async () => {
    const { gameDir, dataDir, files } = await createSampleGame('data');
    const addonDataDir = await makeTempDir('rpgm-addon-manifest-');
    const gameHash = computeGameHash(gameDir);
    const manifestPath = path.join(addonDataDir, 'backups', gameHash, 'manifest.json');
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });

    const validSha = 'a'.repeat(64);
    const invalidManifestPayloads = [
      '{truncated',
      JSON.stringify({
        schemaVersion: 1,
        gameHash,
        layout: 'img',
        createdAt: '2026-01-01T00:00:00.000Z',
        files: { 'System.json': { sha256: validSha, size: 2 } },
      }),
      JSON.stringify({
        schemaVersion: 1,
        gameHash: 'b'.repeat(64),
        layout: 'data',
        createdAt: '2026-01-01T00:00:00.000Z',
        files: { 'System.json': { sha256: validSha, size: 2 } },
      }),
      JSON.stringify({
        schemaVersion: 1,
        gameHash,
        layout: 'data',
        createdAt: '2026-01-01T00:00:00.000Z',
        files: {},
      }),
      `{"schemaVersion":1,"gameHash":"${gameHash}","layout":"data","createdAt":"2026-01-01T00:00:00.000Z","__proto__":{"polluted":true},"files":{"System.json":{"sha256":"${validSha}","size":2}}}`,
      ...['../package.json', '..\\escape.json', 'sub/System.json', '.', 'evil.js'].map((badKey) =>
        JSON.stringify({
          schemaVersion: 1,
          gameHash,
          layout: 'data',
          createdAt: '2026-01-01T00:00:00.000Z',
          files: { [badKey]: { sha256: validSha, size: 2 } },
        })
      ),
    ];

    for (const payload of invalidManifestPayloads) {
      await fs.writeFile(manifestPath, payload, 'utf8');
      await expect(
        ensureBackup(addonDataDir, gameDir, 'data', ['System.json'])
      ).rejects.toBeInstanceOf(BackupIntegrityError);
      await expect(restoreBackup(addonDataDir, gameDir)).rejects.toBeInstanceOf(
        BackupIntegrityError
      );
    }

    // First-run ensureBackup rejects empty and non-whitelisted targetFiles
    const freshAddonDir = await makeTempDir('rpgm-addon-fresh-');
    await expect(ensureBackup(freshAddonDir, gameDir, 'data', [])).rejects.toBeInstanceOf(
      BackupIntegrityError
    );
    await expect(
      ensureBackup(freshAddonDir, gameDir, 'data', ['../package.json'])
    ).rejects.toBeInstanceOf(BackupIntegrityError);
    await expect(
      ensureBackup(freshAddonDir, gameDir, 'data', ['evil.js'])
    ).rejects.toBeInstanceOf(BackupIntegrityError);

    // Direct parseBackupManifestV1 check for uppercase sha256 normalization
    const parsed = parseBackupManifestV1(
      {
        schemaVersion: 1,
        gameHash,
        layout: 'data',
        createdAt: '2026-01-01T00:00:00.000Z',
        files: { 'System.json': { sha256: 'A'.repeat(64), size: 2 } },
      },
      gameHash
    );
    expect(parsed.files['System.json'].sha256).toBe('a'.repeat(64));
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe(
      files['System.json']
    );
  });

  it('restores byte-identical originals, recreates deleted data dir, and rejects missing dirs, symlink escapes, and corruption', async () => {
    const { gameDir, dataDir, files } = await createSampleGame('data');
    const addonDataDir = await makeTempDir('rpgm-addon-restore-');

    // Missing addonDataDir -> BackupIntegrityError
    await expect(
      restoreBackup(path.join(addonDataDir, 'missing'), gameDir)
    ).rejects.toBeInstanceOf(BackupIntegrityError);

    const created = await ensureBackup(addonDataDir, gameDir, 'data', [
      'System.json',
      'Map001.json',
    ]);

    // Mutate and delete gameDir/data entirely -> restoreBackup recreates it cleanly
    await fs.rm(dataDir, { recursive: true, force: true });
    const restored = await restoreBackup(addonDataDir, gameDir);
    expect(restored).toEqual({ restoredFiles: 2, layout: 'data' });
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe(
      files['System.json']
    );
    expect(await fs.readFile(path.join(dataDir, 'Map001.json'), 'utf8')).toBe(
      files['Map001.json']
    );

    // Symlinked gameDir/data escaping gameDir -> rejected with zero mutations to target
    const outsideTarget = await makeTempDir('rpgm-ext-restore-target-');
    await fs.writeFile(path.join(outsideTarget, 'System.json'), '{"sentinel":true}', 'utf8');
    await fs.rm(dataDir, { recursive: true, force: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(outsideTarget, dataDir, linkType);

    await expect(restoreBackup(addonDataDir, gameDir)).rejects.toBeInstanceOf(
      BackupIntegrityError
    );
    expect(await fs.readFile(path.join(outsideTarget, 'System.json'), 'utf8')).toBe(
      '{"sentinel":true}'
    );

    // Replace symlink with real data dir, then corrupt backup file #2 -> zero partial writes
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, 'System.json'), '{"modified":1}', 'utf8');
    await fs.writeFile(path.join(dataDir, 'Map001.json'), '{"modified":2}', 'utf8');
    await fs.writeFile(path.join(created.backupFilesDir, 'Map001.json'), '{"corrupt":true}', 'utf8');

    await expect(restoreBackup(addonDataDir, gameDir)).rejects.toBeInstanceOf(
      BackupIntegrityError
    );
    // File #1 must NOT have been restored when file #2 failed verification
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe('{"modified":1}');

    // Missing backupFilesDir -> BackupIntegrityError
    await fs.rm(created.backupFilesDir, { recursive: true, force: true });
    await expect(restoreBackup(addonDataDir, gameDir)).rejects.toBeInstanceOf(
      BackupIntegrityError
    );
  });

  it('propagates pre-aborted and deterministic mid-loop AbortSignal without BackupIntegrityError wrapping', async () => {
    const { gameDir, dataDir } = await createSampleGame('data');
    const addonDataDir = await makeTempDir('rpgm-addon-abort-');

    // Pre-aborted signal on ensureBackup & restoreBackup
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      ensureBackup(addonDataDir, gameDir, 'data', ['System.json', 'Map001.json'], preAborted.signal)
    ).rejects.toSatisfy((err: unknown) => !(err instanceof BackupIntegrityError));
    await expect(restoreBackup(addonDataDir, gameDir, preAborted.signal)).rejects.toSatisfy(
      (err: unknown) => !(err instanceof BackupIntegrityError)
    );

    // Mid-loop abort during ensureBackup first-run creation (file #2)
    const c1 = new AbortController();
    let reads1 = 0;
    const abortOnSecondRead: ReadFileBufferFn = async (srcPath, opts) => {
      reads1++;
      if (reads1 === 2) {
        c1.abort();
      }
      return fs.readFile(srcPath, opts);
    };

    await expect(
      ensureBackup(
        addonDataDir,
        gameDir,
        'data',
        ['System.json', 'Map001.json'],
        c1.signal,
        { readFileFn: abortOnSecondRead }
      )
    ).rejects.toSatisfy((err: unknown) => !(err instanceof BackupIntegrityError));

    // Zero partial manifest.json committed on first-run abort
    const manifestPath = path.join(addonDataDir, 'backups', computeGameHash(gameDir), 'manifest.json');
    await expect(fs.stat(manifestPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // Create valid backup cleanly
    await ensureBackup(addonDataDir, gameDir, 'data', ['System.json', 'Map001.json']);
    await fs.writeFile(path.join(dataDir, 'System.json'), '{"translated":true}', 'utf8');

    // Mid-loop abort during ensureBackup existing-backup verification (manifest = read #1, file #1 = read #2, file #2 = read #3)
    const c2 = new AbortController();
    let reads2 = 0;
    const abortExistingOnFile2: ReadFileBufferFn = async (srcPath, opts) => {
      reads2++;
      if (reads2 === 3) {
        c2.abort();
      }
      return fs.readFile(srcPath, opts);
    };
    await expect(
      ensureBackup(
        addonDataDir,
        gameDir,
        'data',
        ['System.json', 'Map001.json'],
        c2.signal,
        { readFileFn: abortExistingOnFile2 }
      )
    ).rejects.toSatisfy((err: unknown) => !(err instanceof BackupIntegrityError));

    // Mid-loop abort during restoreBackup pre-mutation verification (manifest = read #1, file #1 = read #2, file #2 = read #3)
    const c3 = new AbortController();
    let reads3 = 0;
    const abortRestoreOnFile2: ReadFileBufferFn = async (srcPath, opts) => {
      reads3++;
      if (reads3 === 3) {
        c3.abort();
      }
      return fs.readFile(srcPath, opts);
    };
    await expect(
      restoreBackup(addonDataDir, gameDir, c3.signal, { readFileFn: abortRestoreOnFile2 })
    ).rejects.toSatisfy((err: unknown) => !(err instanceof BackupIntegrityError));

    // Zero gameDir mutations occurred when restoreBackup aborted during verification
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe(
      '{"translated":true}'
    );
  });
});
