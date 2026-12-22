import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic } from '../src/storage/atomic-fs.js';
import {
  computeBergamotModelDigest,
  type BergamotModelManifestEntry,
} from '../src/storage/bergamot-manifest.js';
import {
  clearCache,
  computeModelHash,
  TranslationCache,
  type TranslationCacheKeyInput,
} from '../src/storage/translation-cache.js';
import { computeGameHash } from '../src/utils/path-safety.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('computeModelHash and TranslationCache key/ingress validation', () => {
  it('produces distinct hashes and cache paths when promptVersion changes', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-hash-');
    const gameDir = await makeTempDir('rpgm-game-hash-');

    const v1: TranslationCacheKeyInput = {
      provider: 'openai',
      normalizedBaseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4o-mini',
      promptVersion: 'v1',
    };
    const v2: TranslationCacheKeyInput = { ...v1, promptVersion: 'v2' };

    expect(computeModelHash(v1)).not.toBe(computeModelHash(v2));
    expect(computeModelHash({ provider: 'google-gtx' })).toBe('default');
    expect(computeModelHash({ provider: 'deepl' })).toBe('default');

    const ollamaKey: TranslationCacheKeyInput = {
      provider: 'ollama',
      normalizedBaseUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'gemma4:12b',
      promptVersion: 'v2',
    };
    const openaiSame: TranslationCacheKeyInput = {
      ...ollamaKey,
      provider: 'openai',
    };
    const cOllama = new TranslationCache({ addonDataDir, gameDir, targetLang: 'en', keyInput: ollamaKey });
    const cOpenai = new TranslationCache({ addonDataDir, gameDir, targetLang: 'en', keyInput: openaiSame });
    expect(cOllama.cachePath).not.toBe(cOpenai.cachePath);
    expect(path.basename(cOllama.cachePath)).toMatch(/^ollama-/);

    const c1 = new TranslationCache({ addonDataDir, gameDir, targetLang: 'en', keyInput: v1 });
    const c2 = new TranslationCache({ addonDataDir, gameDir, targetLang: 'en', keyInput: v2 });
    expect(c1.cachePath).not.toBe(c2.cachePath);
  });

  it('validates targetLang and normalizes cache filename to lowercase', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-lang-');
    const gameDir = await makeTempDir('rpgm-game-lang-');
    const keyInput: TranslationCacheKeyInput = { provider: 'google-gtx' };

    for (const badLang of [
      '../en',
      'a',
      'a'.repeat(17),
      'en/us',
      'en\\us',
      'CON',
      'con',
      'Com1',
      'NUL',
      'en.',
      'en ',
      '-ja',
      '_en',
      '--',
      '__',
    ]) {
      expect(
        () => new TranslationCache({ addonDataDir, gameDir, targetLang: badLang, keyInput }),
        badLang
      ).toThrow(RangeError);
    }

    const upper = new TranslationCache({ addonDataDir, gameDir, targetLang: 'zh-CN', keyInput });
    const lower = new TranslationCache({ addonDataDir, gameDir, targetLang: 'zh-cn', keyInput });
    expect(upper.cachePath).toBe(lower.cachePath);
    expect(path.basename(upper.cachePath)).toBe('google-gtx-default-zh-cn.json');

    // sourceLang isolation: 'auto' preserves legacy filename; explicit tags use .src-<safeSourceLang>.json
    const autoCache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      sourceLang: '  AUTO  ',
      keyInput,
    });
    expect(path.basename(autoCache.cachePath)).toBe('google-gtx-default-en.json');

    const jaCache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      sourceLang: 'ja-JP',
      keyInput,
    });
    expect(path.basename(jaCache.cachePath)).toBe('google-gtx-default-en.src-ja-jp.json');
    expect(jaCache.cachePath).not.toBe(autoCache.cachePath);

    for (const badSource of ['-ja', '-en', '_en', '--', '__']) {
      expect(
        () =>
          new TranslationCache({
            addonDataDir,
            gameDir,
            targetLang: 'en',
            sourceLang: badSource,
            keyInput,
          }),
        badSource
      ).toThrow(RangeError);
    }
  });

  it('rejects invalid throttling bounds with RangeError at construction', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-bounds-');
    const gameDir = await makeTempDir('rpgm-game-bounds-');
    const keyInput: TranslationCacheKeyInput = { provider: 'google-gtx' };

    for (const badInterval of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () =>
          new TranslationCache({
            addonDataDir,
            gameDir,
            targetLang: 'en',
            keyInput,
            flushMinIntervalMs: badInterval,
          })
      ).toThrow(RangeError);
    }

    for (const badDirty of [0, -5, 1.5, Number.NaN]) {
      expect(
        () =>
          new TranslationCache({
            addonDataDir,
            gameDir,
            targetLang: 'en',
            keyInput,
            flushMinDirtyEntries: badDirty,
          })
      ).toThrow(RangeError);
    }
  });
});

describe('TranslationCache containment, EISDIR, and quarantine behavior', () => {
  it('rejects symlinked <addonDataDir>/cache escape across load and clearCache without touching external files', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-sym-');
    const externalDir = await makeTempDir('rpgm-cache-ext-');
    const gameDir = await makeTempDir('rpgm-game-sym-');
    const gameHash = computeGameHash(gameDir);

    const extGameCacheDir = path.join(externalDir, gameHash);
    await fs.mkdir(extGameCacheDir, { recursive: true });
    const sentinelPath = path.join(extGameCacheDir, 'sentinel.txt');
    const targetCacheFile = path.join(extGameCacheDir, 'google-gtx-default-en.json');
    await fs.writeFile(sentinelPath, 'keep-me', 'utf8');
    await fs.writeFile(targetCacheFile, '{corrupt', 'utf8');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(externalDir, path.join(addonDataDir, 'cache'), linkType);

    const cache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
    });

    await expect(cache.load()).rejects.toThrow(/escapes/i);
    await expect(clearCache(addonDataDir, { scope: 'this-game', gameDir })).rejects.toThrow(
      /escapes/i
    );
    await expect(clearCache(addonDataDir, { scope: 'all' })).rejects.toThrow(/escapes/i);

    expect(await fs.readFile(sentinelPath, 'utf8')).toBe('keep-me');
    expect(await fs.readFile(targetCacheFile, 'utf8')).toBe('{corrupt');
    const siblings = await fs.readdir(extGameCacheDir);
    expect(siblings.filter((f) => f.includes('.corrupt.'))).toEqual([]);
  });

  it('propagates non-ENOENT EISDIR I/O error on load without quarantining or falling back to empty', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-eisdir-');
    const gameDir = await makeTempDir('rpgm-game-eisdir-');

    const cache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
    });

    await fs.mkdir(cache.cachePath, { recursive: true });
    await expect(cache.load()).rejects.toMatchObject({ code: 'EISDIR' });
    expect((await fs.stat(cache.cachePath)).isDirectory()).toBe(true);

    const siblings = await fs.readdir(path.dirname(cache.cachePath));
    expect(siblings.filter((f) => f.includes('.corrupt.'))).toEqual([]);
  });

  it('quarantines corrupt JSON and malformed envelopes with basename-only warning and survives throwing warnFn', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-quarantine-');
    const gameDir = await makeTempDir('rpgm-game-quarantine-');
    const warnings: string[] = [];

    const cache1 = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
      warnFn: (msg) => warnings.push(msg),
    });

    await fs.mkdir(path.dirname(cache1.cachePath), { recursive: true });
    await fs.writeFile(cache1.cachePath, '{not-json', 'utf8');
    await cache1.load();

    expect(cache1.size).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(path.basename(cache1.cachePath));
    expect(warnings[0]).toContain('JSON parse error');
    expect(warnings[0]).not.toContain(addonDataDir);

    // Malformed envelope + throwing warnFn must still recover cleanly
    await fs.writeFile(
      cache1.cachePath,
      JSON.stringify({ schemaVersion: 1, entries: { good: 'ok', bad: 123 } }),
      'utf8'
    );
    const cache2 = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
      warnFn: (msg) => {
        warnings.push(msg);
        throw new Error('telemetry failure');
      },
    });
    await expect(cache2.load()).resolves.toBeUndefined();
    expect(cache2.size).toBe(0);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain(path.basename(cache2.cachePath));
    expect(warnings[1]).toContain('invalid cache envelope');
    expect(warnings[1]).not.toContain(addonDataDir);

    const files = await fs.readdir(path.dirname(cache1.cachePath));
    expect(files.filter((f) => f.includes('.corrupt.') && f.endsWith('.bak')).length).toBeGreaterThanOrEqual(
      1
    );
  });
});

describe('TranslationCache throttling, single-snapshot non-reentry, rollback, and clearCache', () => {
  it('throttles scheduleFlush below thresholds and triggers on crossing dirty count or time interval', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-throttle-');
    const gameDir = await makeTempDir('rpgm-game-throttle-');
    let now = 0;
    const writeAtomicFn = vi.fn(async () => {});

    const cache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
      writeAtomicFn,
      flushMinDirtyEntries: 3,
      flushMinIntervalMs: 10_000,
      nowFn: () => now,
    });

    // Below both thresholds -> 0 writes
    cache.set('k1', 'v1');
    cache.scheduleFlush();
    cache.set('k2', 'v2');
    cache.scheduleFlush();
    expect(writeAtomicFn).toHaveBeenCalledTimes(0);

    // Crossing dirty count threshold -> 1 write
    cache.set('k3', 'v3');
    cache.scheduleFlush();
    await cache.waitForIdle();
    expect(writeAtomicFn).toHaveBeenCalledTimes(1);

    // Below dirty count, but crossing time interval -> 1 write
    cache.set('k4', 'v4');
    now = 10_000;
    cache.scheduleFlush();
    await cache.waitForIdle();
    expect(writeAtomicFn).toHaveBeenCalledTimes(2);

    // Below both thresholds, waitForIdle() flushes unconditionally
    cache.set('k5', 'v5');
    cache.scheduleFlush();
    expect(writeAtomicFn).toHaveBeenCalledTimes(2);
    await cache.waitForIdle();
    expect(writeAtomicFn).toHaveBeenCalledTimes(3);
  });

  it('restores dirtyEntriesSinceFlush additively on write error so subsequent scheduleFlush fires immediately', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-additive-');
    const gameDir = await makeTempDir('rpgm-game-additive-');
    const write1Started = createDeferred<void>();
    const gate = createDeferred<void>();
    const write2Started = createDeferred<void>();
    let callCount = 0;

    const writeAtomicFn = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        write1Started.resolve();
        await gate.promise;
      } else if (callCount === 2) {
        write2Started.resolve();
      }
    });

    const cache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
      writeAtomicFn,
      flushMinDirtyEntries: 3,
      flushMinIntervalMs: 60_000,
      nowFn: () => 0,
    });

    cache.set('k1', 'v1');
    cache.set('k2', 'v2');
    const firstFlush = cache.flush();
    await write1Started.promise;

    // Concurrent set while write #1 is in flight (dirtyEntriesSinceFlush becomes 1)
    cache.set('k3', 'v3');

    // Reject write #1 -> additive rollback restores 1 + 2 = 3
    gate.reject(new Error('ENOSPC'));
    await firstFlush.catch(() => {});

    // Now scheduleFlush() must trigger write #2 immediately because 3 >= 3
    cache.scheduleFlush();
    await write2Started.promise;
    expect(writeAtomicFn).toHaveBeenCalledTimes(2);
    await cache.waitForIdle();
  });

  it('enforces single-snapshot scheduleFlush non-reentry under concurrent in-flight set()', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-single-snap-');
    const gameDir = await makeTempDir('rpgm-game-single-snap-');
    const write1Started = createDeferred<void>();
    const write1Gate = createDeferred<void>();
    const payloads: string[] = [];

    const nowFn = vi.fn(() => 0);
    const writeAtomicFn = vi.fn(async (_targetPath: string, data: Buffer | string) => {
      payloads.push(typeof data === 'string' ? data : data.toString('utf8'));
      if (payloads.length === 1) {
        write1Started.resolve();
        await write1Gate.promise;
      }
    });

    const cache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
      writeAtomicFn,
      flushMinDirtyEntries: 2,
      flushMinIntervalMs: 60_000,
      nowFn,
    });

    cache.set('k1', 'v1');
    cache.set('k2', 'v2');
    cache.scheduleFlush();
    await write1Started.promise;

    // Concurrent set while write #1 is in flight -> dirty === true, dirtyEntriesSinceFlush === 1 < 2
    cache.set('k3', 'v3');

    write1Gate.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));

    const nowCallsBefore = nowFn.mock.calls.length;
    cache.scheduleFlush();
    expect(nowFn).toHaveBeenCalledTimes(nowCallsBefore + 1);
    expect(writeAtomicFn).toHaveBeenCalledTimes(1);
    expect((JSON.parse(payloads[0]) as { entries: Record<string, string> }).entries).toEqual({
      k1: 'v1',
      k2: 'v2',
    });

    await cache.waitForIdle();
    expect(writeAtomicFn).toHaveBeenCalledTimes(2);
    expect((JSON.parse(payloads[1]) as { entries: Record<string, string> }).entries).toEqual({
      k1: 'v1',
      k2: 'v2',
      k3: 'v3',
    });
  });

  it('recovers from transient write failure on waitForIdle and rejects on persistent write failure', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-recover-');
    const gameDir = await makeTempDir('rpgm-game-recover-');
    let failedOnce = false;

    const transientWrite: typeof writeFileAtomic = async (targetPath, data, opts) => {
      if (!failedOnce) {
        failedOnce = true;
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      await writeFileAtomic(targetPath, data, opts);
    };

    const cache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
      writeAtomicFn: transientWrite,
    });

    cache.set('hello', 'こんにちは');
    await cache.flush().catch(() => {});
    await cache.waitForIdle();

    const reloaded = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
    });
    await reloaded.load();
    expect(reloaded.get('hello')).toBe('こんにちは');

    // Persistent failure rejects waitForIdle()
    const failingCache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'deepl' },
      writeAtomicFn: async () => {
        throw new Error('persistent disk failure');
      },
    });
    failingCache.set('a', 'b');
    await expect(failingCache.waitForIdle()).rejects.toThrow(/persistent disk failure/);
  });

  it('handles overlapping set+flush, prototype-named keys, incremental resume, and clearCache scopes', async () => {
    const base = await makeTempDir('rpgm-cache-full-');
    const addonDataDir = path.join(base, 'nonexistent-addon-data');
    const gameA = await makeTempDir('rpgm-game-a-');
    const gameB = await makeTempDir('rpgm-game-b-');

    const cacheA = new TranslationCache({
      addonDataDir,
      gameDir: gameA,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
    });

    // Overlapping set + flush with legitimate prototype-named keys & forbidden keys
    cacheA.set('toString', 'TO_STRING');
    cacheA.set('valueOf', 'VALUE_OF');
    cacheA.set('hasOwnProperty', 'HAS_OWN');
    cacheA.set('__proto__', 'FORBIDDEN');
    cacheA.set('constructor', 'FORBIDDEN');
    cacheA.set('prototype', 'FORBIDDEN');
    const f1 = cacheA.flush();
    cacheA.set('lateKey', 'LATE_VAL');
    const f2 = cacheA.flush();
    await Promise.all([f1, f2]);
    await cacheA.waitForIdle();

    // Zero leftover .tmp files
    const dirEntries = await fs.readdir(path.dirname(cacheA.cachePath));
    expect(dirEntries.filter((f) => f.endsWith('.tmp'))).toEqual([]);

    // Reload across restart (incremental resume)
    const resumedA = new TranslationCache({
      addonDataDir,
      gameDir: gameA,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
    });
    await resumedA.load();
    expect(resumedA.get('toString')).toBe('TO_STRING');
    expect(resumedA.get('valueOf')).toBe('VALUE_OF');
    expect(resumedA.get('hasOwnProperty')).toBe('HAS_OWN');
    expect(resumedA.get('lateKey')).toBe('LATE_VAL');
    expect(resumedA.has('__proto__')).toBe(false);
    expect(resumedA.has('constructor')).toBe(false);
    expect(resumedA.has('prototype')).toBe(false);

    // Populate gameB cache
    const cacheB = new TranslationCache({
      addonDataDir,
      gameDir: gameB,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
    });
    cacheB.set('bKey', 'bVal');
    await cacheB.waitForIdle();

    // Pre-aborted signal on clearCache leaves cache files intact
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      clearCache(addonDataDir, { scope: 'this-game', gameDir: gameA, signal: aborted.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fs.stat(cacheA.cachePath)).resolves.toBeDefined();

    // clearCache scope: 'this-game' removes only gameA, preserving gameB
    await clearCache(addonDataDir, { scope: 'this-game', gameDir: gameA });
    await expect(fs.stat(cacheA.cachePath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(cacheB.cachePath)).resolves.toBeDefined();

    // clearCache scope: 'all' removes remaining gameB cache
    await clearCache(addonDataDir, { scope: 'all' });
    await expect(fs.stat(cacheB.cachePath)).rejects.toMatchObject({ code: 'ENOENT' });

    // clearCache on missing addonDataDir is a clean no-op
    await expect(
      clearCache(path.join(base, 'does-not-exist'), { scope: 'all' })
    ).resolves.toBeUndefined();
  });
});

describe('Bergamot TranslationCache key isolation and computeBergamotModelDigest', () => {
  const sampleJaEn: BergamotModelManifestEntry = {
    pairId: 'ja-en',
    from: 'ja',
    to: 'en',
    version: 'v1',
    license: 'MPL-2.0',
    totalBytes: 2,
    artifacts: [
      {
        role: 'vocab',
        filename: 'vocab.jaen.spm.gz',
        url: 'https://storage.googleapis.com/example/vocab.jaen.spm.gz',
        bytes: 1,
        sha256: 'b'.repeat(64),
      },
      {
        role: 'model',
        filename: 'model.jaen.bin.gz',
        url: 'https://storage.googleapis.com/example/model.jaen.bin.gz',
        bytes: 1,
        sha256: 'a'.repeat(64),
      },
    ],
  };

  const sampleEnVi: BergamotModelManifestEntry = {
    pairId: 'en-vi',
    from: 'en',
    to: 'vi',
    version: 'v1',
    license: 'MPL-2.0',
    totalBytes: 2,
    artifacts: [
      {
        role: 'model',
        filename: 'model.envi.bin.gz',
        url: 'https://storage.googleapis.com/example/model.envi.bin.gz',
        bytes: 1,
        sha256: 'c'.repeat(64),
      },
      {
        role: 'vocab',
        filename: 'vocab.envi.spm.gz',
        url: 'https://storage.googleapis.com/example/vocab.envi.spm.gz',
        bytes: 1,
        sha256: 'd'.repeat(64),
      },
    ],
  };

  it('throws RangeError for empty manifest entries and sorts artifacts deterministically', () => {
    expect(() => computeBergamotModelDigest([])).toThrow(RangeError);
    const reversed: BergamotModelManifestEntry = {
      ...sampleJaEn,
      artifacts: [...sampleJaEn.artifacts].reverse(),
    };
    const digestA = computeBergamotModelDigest([sampleJaEn]);
    const digestB = computeBergamotModelDigest([reversed]);
    expect(digestA).toBe(digestB);
    expect(digestA).toMatch(/^[a-f0-9]{64}$/);
  });

  it('isolates routeKey, artifact sha256 changes, and validates inputs with a concrete hex literal', async () => {
    const addonDataDir = await makeTempDir('rpgm-cache-bergamot-');
    const gameDir = await makeTempDir('rpgm-game-bergamot-');

    const digestDirect = computeBergamotModelDigest([sampleJaEn]);
    const digestPivot = computeBergamotModelDigest([sampleJaEn, sampleEnVi]);
    const tamperedJaEn: BergamotModelManifestEntry = {
      ...sampleJaEn,
      artifacts: [
        sampleJaEn.artifacts[0],
        { ...sampleJaEn.artifacts[1], sha256: 'e'.repeat(64) },
      ],
    };
    const digestTampered = computeBergamotModelDigest([tamperedJaEn]);

    const hashDirect = computeModelHash({
      provider: 'bergamot',
      routeKey: 'ja-en',
      modelDigest: digestDirect,
    });
    const hashPivot = computeModelHash({
      provider: 'bergamot',
      routeKey: 'ja-en>en-vi',
      modelDigest: digestPivot,
    });
    const hashTampered = computeModelHash({
      provider: 'bergamot',
      routeKey: 'ja-en',
      modelDigest: digestTampered,
    });

    expect(hashDirect).toMatch(/^[a-f0-9]{12}$/);
    expect(hashDirect).not.toBe(hashPivot);
    expect(hashDirect).not.toBe(hashTampered);

    // Concrete pre-calculated literal for sha256('ja-en|' + 'a'.repeat(64)).slice(0, 12)
    expect(
      computeModelHash({
        provider: 'bergamot',
        routeKey: 'ja-en',
        modelDigest: 'a'.repeat(64),
      })
    ).toBe('8c2d6ce802d1');

    expect(() =>
      computeModelHash({ provider: 'bergamot', routeKey: '', modelDigest: 'a'.repeat(64) })
    ).toThrow(RangeError);
    expect(() =>
      computeModelHash({ provider: 'bergamot', routeKey: 'ja-en', modelDigest: 'NOT-HEX' })
    ).toThrow(RangeError);

    const cacheBergamot = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      sourceLang: 'ja',
      keyInput: { provider: 'bergamot', routeKey: 'ja-en', modelDigest: digestDirect },
    });
    expect(path.basename(cacheBergamot.cachePath)).toMatch(/^bergamot-[a-f0-9]{12}-en\.src-ja\.json$/);
    expect(cacheBergamot.cachePath).not.toBe(
      new TranslationCache({
        addonDataDir,
        gameDir,
        targetLang: 'en',
        sourceLang: 'ja',
        keyInput: { provider: 'google-gtx' },
      }).cachePath
    );
  });
});
