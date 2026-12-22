import { spawn, type ChildProcess } from 'node:child_process';
import * as fsSync from 'node:fs';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import { getEventListeners } from 'node:events';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/storage/atomic-fs.js';
import {
  BERGAMOT_MODEL_MANIFEST,
  planBergamotRoute,
  type BergamotModelManifestEntry,
} from '../src/storage/bergamot-manifest.js';
import {
  MAX_REDIRECTS,
  WRITE_BUFFER_SIZE,
  assertAllowlistedHttpsUrl,
  cancelStreamBounded,
  fetchWithAllowlistedRedirects,
  resolveBergamotModelDirs,
  verifyInstalledPairDir,
} from '../src/storage/bergamot-models.js';
import type { ProgressEvent } from '../src/progress.js';
import { ProviderError } from '../src/translate/types.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const SIBLING_YUMESHELF_MANIFEST = path.resolve(
  THIS_DIR,
  '..',
  '..',
  'YumeShelf',
  'packages',
  'yume-translator',
  'src',
  'bergamot',
  'model-manifest.ts'
);

const tempDirs: string[] = [];
const activeChildren: ChildProcess[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFixtureEntry(
  pairId: string,
  modelBytes: Buffer,
  vocabBytes: Buffer,
  overrides?: Partial<BergamotModelManifestEntry> & { modelFilename?: string; modelUrl?: string }
): BergamotModelManifestEntry {
  const modelFilename = overrides?.modelFilename ?? `model.${pairId.replace('-', '')}.bin.gz`;
  const vocabFilename = `vocab.${pairId.replace('-', '')}.spm.gz`;
  const modelUrl =
    overrides?.modelUrl ?? `https://storage.googleapis.com/test-models/${pairId}/${modelFilename}`;
  const vocabUrl = `https://storage.googleapis.com/test-models/${pairId}/${vocabFilename}`;
  return {
    pairId,
    from: pairId.split('-')[0],
    to: pairId.split('-')[1],
    version: 'v1',
    license: 'MPL-2.0',
    totalBytes: modelBytes.byteLength + vocabBytes.byteLength,
    artifacts: [
      {
        role: 'model',
        filename: modelFilename,
        url: modelUrl,
        bytes: modelBytes.byteLength,
        sha256: sha256Hex(modelBytes),
      },
      {
        role: 'vocab',
        filename: vocabFilename,
        url: vocabUrl,
        bytes: vocabBytes.byteLength,
        sha256: sha256Hex(vocabBytes),
      },
    ],
    ...overrides,
  };
}

async function seedPairDir(
  rootDir: string,
  entry: BergamotModelManifestEntry,
  contents: Record<string, Buffer>
): Promise<string> {
  const pairDir = path.join(rootDir, entry.pairId);
  await fs.mkdir(pairDir, { recursive: true });
  for (const [name, buf] of Object.entries(contents)) {
    await fs.writeFile(path.join(pairDir, name), buf);
  }
  return pairDir;
}

async function snapshotDir(rootDir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        out.set(rel, sha256Hex(await fs.readFile(full)));
      }
    }
  };
  await walk(rootDir);
  return out;
}

function readZipEntry(zipBuf: Buffer, targetName: string): Buffer | null {
  // Locate End of Central Directory (EOCD)
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= 0; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return null;
  const cdCount = zipBuf.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < cdCount; i++) {
    if (zipBuf.readUInt32LE(cdOffset) !== 0x02014b50) break;
    const compSize = zipBuf.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuf.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cdOffset + 42);
    const name = zipBuf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
    if (name === targetName) {
      const lfhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
      const lfhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      const compressed = zipBuf.subarray(dataStart, dataStart + compSize);
      return zlib.inflateRawSync(compressed);
    }
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

function runNodeProcess(
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Child process timed out after ${options.timeoutMs ?? 15_000}ms`));
    }, options.timeoutMs ?? 15_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (activeChildren.length > 0) {
    const child = activeChildren.pop()!;
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Bergamot manifest parity and route planning', () => {
  it.skipIf(!fsSync.existsSync(SIBLING_YUMESHELF_MANIFEST))(
    'matches YumeShelf/packages/yume-translator/src/bergamot/model-manifest.ts exactly',
    async () => {
      const siblingMod = (await import(pathToFileURL(SIBLING_YUMESHELF_MANIFEST).href)) as {
        BERGAMOT_MODEL_MANIFEST: readonly BergamotModelManifestEntry[];
      };
      expect(BERGAMOT_MODEL_MANIFEST.length).toBe(siblingMod.BERGAMOT_MODEL_MANIFEST.length);
      for (let i = 0; i < BERGAMOT_MODEL_MANIFEST.length; i++) {
        const local = BERGAMOT_MODEL_MANIFEST[i];
        const remote = siblingMod.BERGAMOT_MODEL_MANIFEST[i];
        expect(local.pairId).toBe(remote.pairId);
        expect(local.version).toBe(remote.version);
        expect(local.totalBytes).toBe(remote.totalBytes);
        expect(local.artifacts).toEqual(remote.artifacts);
      }
    }
  );

  it('plans direct, English-pivot, noop, and unsupported routes', () => {
    expect(planBergamotRoute('ja', 'en', ['ja-en'])).toEqual({ kind: 'direct', pairs: ['ja-en'] });
    expect(planBergamotRoute('ja', 'vi', ['ja-en', 'en-vi'])).toEqual({
      kind: 'pivot',
      pairs: ['ja-en', 'en-vi'],
    });
    expect(planBergamotRoute('ja', 'vi', [])).toEqual({
      kind: 'missing',
      requiredPairs: ['ja-en', 'en-vi'],
      missingPairs: ['ja-en', 'en-vi'],
      isPivot: true,
    });
    expect(planBergamotRoute('en', 'en', [])).toEqual({ kind: 'noop' });
    expect(planBergamotRoute('zh-CN', 'zh-TW', [])).toEqual({ kind: 'noop' });
    expect(planBergamotRoute('xx', 'yy', [])).toMatchObject({ kind: 'unsupported' });
  });
});


describe('verifyInstalledPairDir and Step A/B/C resolution', () => {
  it('validates catalog entries before filesystem checks and throws MODEL_VERIFICATION_FAILED on invalid catalog', async () => {
    const root = await makeTempDir('rpgm-verify-cat-');
    const badEntry: BergamotModelManifestEntry = {
      pairId: '../bad',
      from: 'ja',
      to: 'en',
      version: 'v1',
      license: 'MPL-2.0',
      totalBytes: 0,
      artifacts: [],
    };
    await expect(verifyInstalledPairDir(root, '../bad', badEntry)).rejects.toMatchObject({
      code: 'MODEL_VERIFICATION_FAILED',
      retryable: false,
    });

    const missingVocab: BergamotModelManifestEntry = {
      pairId: 'ja-en',
      from: 'ja',
      to: 'en',
      version: 'v1',
      license: 'MPL-2.0',
      totalBytes: 4,
      artifacts: [
        {
          role: 'model',
          filename: 'model.jaen.bin',
          url: 'https://storage.googleapis.com/x/model.jaen.bin',
          bytes: 4,
          sha256: 'a'.repeat(64),
        },
      ],
    };
    await expect(verifyInstalledPairDir(root, 'ja-en', missingVocab)).rejects.toMatchObject({
      code: 'MODEL_VERIFICATION_FAILED',
      retryable: false,
    });
  });

  it('Step A reuses valid sharedModelsDir read-only, warns and falls back on invalid/EACCES without mutating sharedModelsDir', async () => {
    const sharedDir = await makeTempDir('rpgm-shared-');
    const addonDataDir = await makeTempDir('rpgm-addon-data-');
    const modelBytes = Buffer.from('MODEL_CONTENT_AAA');
    const vocabBytes = Buffer.from('VOCAB_CONTENT_BBB');
    const entry = makeFixtureEntry('ja-en', modelBytes, vocabBytes);
    await seedPairDir(sharedDir, entry, {
      [entry.artifacts[0].filename]: modelBytes,
      [entry.artifacts[1].filename]: vocabBytes,
    });

    const beforeSnap = await snapshotDir(sharedDir);
    const fetchFn = vi.fn();
    const resolved = await resolveBergamotModelDirs({
      pairIds: ['ja-en'],
      addonDataDir,
      sharedModelsDir: sharedDir,
      catalog: [entry],
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(resolved[0].source).toBe('shared');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(await snapshotDir(sharedDir)).toEqual(beforeSnap);

    // EACCES in Step A -> redacted warnFn + fallback to Step C download
    const warnings: string[] = [];
    const eaccesLstat = async (targetPath: string): Promise<Stats> => {
      if (targetPath === path.join(sharedDir, 'ja-en')) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return fs.lstat(targetPath);
    };
    const dlFetch = vi.fn(async (input: RequestInfo | URL) => {
      const data = String(input).includes('model.') ? modelBytes : vocabBytes;
      return new Response(new Uint8Array(data), { status: 200 });
    }) as unknown as typeof fetch;

    const fallbackResolved = await resolveBergamotModelDirs({
      pairIds: ['ja-en'],
      addonDataDir,
      sharedModelsDir: sharedDir,
      catalog: [entry],
      lstatFn: eaccesLstat,
      fetchFn: dlFetch,
      warnFn: (msg) => warnings.push(msg),
    });
    expect(fallbackResolved[0].source).toBe('downloaded');
    expect(dlFetch).toHaveBeenCalledTimes(2);
    expect(warnings.some((w) => w.includes('ja-en') && w.includes('EACCES'))).toBe(true);
    expect(warnings.some((w) => w.includes(sharedDir))).toBe(false);
    expect(await snapshotDir(sharedDir)).toEqual(beforeSnap);
  });

  it('Step B leaves non-existent addonDataDir ENOENT, rejects symlinked addonDataDir and localModelsRoot, and reuses local cache', async () => {
    const base = await makeTempDir('rpgm-stepb-');
    const missingAddonData = path.join(base, 'does-not-exist');
    const modelBytes = Buffer.from('MODEL_B');
    const vocabBytes = Buffer.from('VOCAB_B');
    const entry = makeFixtureEntry('ja-en', modelBytes, vocabBytes);

    // Verify Step B does not mkdir when fetch fails before Step C writes
    const failFetch = vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    await expect(
      resolveBergamotModelDirs({
        pairIds: ['ja-en'],
        addonDataDir: missingAddonData,
        catalog: [entry],
        fetchFn: failFetch,
      })
    ).rejects.toMatchObject({ code: 'MODEL_VERIFICATION_FAILED' });

    // Symlinked addonDataDir rejected in Step B even when cache exists
    const realAddonData = await makeTempDir('rpgm-stepb-real-');
    const localModelsRoot = path.join(realAddonData, 'bergamot-models');
    await seedPairDir(localModelsRoot, entry, {
      [entry.artifacts[0].filename]: modelBytes,
      [entry.artifacts[1].filename]: vocabBytes,
    });
    const fetchSpy = vi.fn();
    await expect(
      resolveBergamotModelDirs({
        pairIds: ['ja-en'],
        addonDataDir: realAddonData,
        catalog: [entry],
        fetchFn: fetchSpy as unknown as typeof fetch,
        lstatFn: async (p) => {
          const st = await fs.lstat(p);
          if (p === realAddonData) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              isSymbolicLink: () => true,
            }) as Stats;
          }
          return st;
        },
      })
    ).rejects.toMatchObject({ code: 'MODEL_VERIFICATION_FAILED', retryable: false });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Symlinked localModelsRoot rejected with 'bergamot-models' message
    await expect(
      resolveBergamotModelDirs({
        pairIds: ['ja-en'],
        addonDataDir: realAddonData,
        catalog: [entry],
        fetchFn: fetchSpy as unknown as typeof fetch,
        lstatFn: async (p) => {
          const st = await fs.lstat(p);
          if (p === localModelsRoot) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              isSymbolicLink: () => true,
            }) as Stats;
          }
          return st;
        },
      })
    ).rejects.toThrow(/bergamot-models/);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Valid local cache reuse without network
    const localOk = await resolveBergamotModelDirs({
      pairIds: ['ja-en'],
      addonDataDir: realAddonData,
      catalog: [entry],
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    expect(localOk[0].source).toBe('local');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Corrupt local leaf file recovers via atomic replace and emits redacted warning
    await fs.writeFile(path.join(localModelsRoot, 'ja-en', entry.artifacts[0].filename), Buffer.from('CORRUPT'));
    const warnings: string[] = [];
    const repairFetch = vi.fn(async (input: RequestInfo | URL) => {
      const data = String(input).includes('model.') ? modelBytes : vocabBytes;
      return new Response(new Uint8Array(data), { status: 200 });
    }) as unknown as typeof fetch;
    const repaired = await resolveBergamotModelDirs({
      pairIds: ['ja-en'],
      addonDataDir: realAddonData,
      catalog: [entry],
      fetchFn: repairFetch,
      warnFn: (m) => warnings.push(m),
    });
    expect(repaired[0].source).toBe('downloaded');
    expect(warnings.some((w) => w.includes('ja-en'))).toBe(true);
    const remainingFiles = await fs.readdir(path.join(localModelsRoot, 'ja-en'));
    expect(remainingFiles.some((f) => f.endsWith('.tmp'))).toBe(false);
  });
});

describe('Download safety guards, timeouts, write coalescing, and progress throttling', () => {
  it('enforces assertAllowlistedHttpsUrl and fetchWithAllowlistedRedirects invariants', async () => {
    expect(() => assertAllowlistedHttpsUrl('http://storage.googleapis.com/a')).toThrow(ProviderError);
    expect(() => assertAllowlistedHttpsUrl('https://user:pass@storage.googleapis.com/a')).toThrow(ProviderError);
    expect(() => assertAllowlistedHttpsUrl('https://storage.googleapis.com:8443/a')).toThrow(ProviderError);
    expect(() => assertAllowlistedHttpsUrl('https://evil.example.com/a')).toThrow(ProviderError);

    // Multi-hop 302 -> 302 -> 200 OK with Accept-Encoding: identity and zero leftover timers
    vi.useFakeTimers();
    const seenHeaders: Array<string | null> = [];
    let hop = 0;
    const redirectFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenHeaders.push(new Headers(init?.headers).get('accept-encoding'));
      hop += 1;
      if (hop <= 2) {
        return new Response('redir', {
          status: 302,
          headers: { location: `https://storage.googleapis.com/hop-${hop}` },
        });
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const res = await fetchWithAllowlistedRedirects(
      redirectFetch,
      'https://storage.googleapis.com/start',
      controller,
      { requestTimeoutMs: 50, pairId: 'ja-en', filename: 'model.bin' }
    );
    expect(res.status).toBe(200);
    expect(seenHeaders).toEqual(['identity', 'identity', 'identity']);
    expect(vi.getTimerCount()).toBe(0);

    // Exceeding MAX_REDIRECTS cancels body and throws MODEL_VERIFICATION_FAILED
    const cancelSpy = vi.fn(async () => {});
    const loopFetch = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({ cancel: cancelSpy });
      return new Response(body, {
        status: 302,
        headers: { location: 'https://storage.googleapis.com/loop' },
      });
    }) as unknown as typeof fetch;
    await expect(
      fetchWithAllowlistedRedirects(loopFetch, 'https://storage.googleapis.com/loop', new AbortController(), {
        requestTimeoutMs: 50,
        pairId: 'ja-en',
        filename: 'model.bin',
      })
    ).rejects.toMatchObject({ code: 'MODEL_VERIFICATION_FAILED', retryable: false });
    expect(cancelSpy).toHaveBeenCalledTimes(MAX_REDIRECTS + 1);
  });

  it('handles pre-aborted signal, empty body, hung/sync-throw cancel, oversize .bin.gz hint, and 256 KiB coalescing', async () => {
    const addonDataDir = await makeTempDir('rpgm-dl-');
    const modelBytes = Buffer.alloc(WRITE_BUFFER_SIZE + 512, 0x42);
    const vocabBytes = Buffer.from('V');
    const entry = makeFixtureEntry('ja-en', modelBytes, vocabBytes);

    // Pre-aborted signal -> 0 fetch calls, 0 listeners
    const preAbort = new AbortController();
    preAbort.abort(new DOMException('Pre-aborted', 'AbortError'));
    const zeroFetch = vi.fn() as unknown as typeof fetch;
    await expect(
      resolveBergamotModelDirs({
        pairIds: ['ja-en'],
        addonDataDir,
        catalog: [entry],
        fetchFn: zeroFetch,
        signal: preAbort.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(zeroFetch).not.toHaveBeenCalled();
    expect(getEventListeners(preAbort.signal, 'abort')).toHaveLength(0);

    // cancelStreamBounded handles sync throws and hung cancels cleanly
    vi.useFakeTimers();
    const syncThrowCancel = vi.fn(() => {
      throw new Error('sync cancel boom');
    });
    await cancelStreamBounded(syncThrowCancel, 100);
    expect(syncThrowCancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const hungPromise = cancelStreamBounded(() => new Promise(() => {}), 50);
    await vi.advanceTimersByTimeAsync(50);
    await hungPromise;
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();

    // 200 OK with body: null
    const nullBodyFetch = vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
    await expect(
      resolveBergamotModelDirs({
        pairIds: ['ja-en'],
        addonDataDir,
        catalog: [entry],
        fetchFn: nullBodyFetch,
      })
    ).rejects.toMatchObject({ code: 'TRANSIENT', retryable: true });

    // Oversize .bin.gz with Content-Encoding: gzip surfaces diagnostic hint and aborts downloadController
    let sawAborted = false;
    const oversizeFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        sawAborted = true;
      });
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(modelBytes.byteLength + 10));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-encoding': 'gzip' },
      });
    }) as unknown as typeof fetch;
    await expect(
      resolveBergamotModelDirs({
        pairIds: ['ja-en'],
        addonDataDir,
        catalog: [entry],
        fetchFn: oversizeFetch,
      })
    ).rejects.toThrow(/Content-Encoding: gzip/);
    expect(sawAborted).toBe(true);

    // 256 KiB coalesced write count + throttled progress over 200 chunks
    const smallChunkCount = 200;
    const chunkSize = 200;
    const coalescedPayload = Buffer.alloc(smallChunkCount * chunkSize, 0x55);
    const coalescedEntry = makeFixtureEntry('ja-en', coalescedPayload, vocabBytes);
    let writeCalls = 0;
    const realOpen = fs.open;
    const openSpy = async (targetPath: string, flags: string) => {
      const handle = await realOpen(targetPath, flags);
      const origWrite = handle.write.bind(handle);
      handle.write = (async (...args: Parameters<typeof handle.write>) => {
        writeCalls += 1;
        return origWrite(...args);
      }) as typeof handle.write;
      return handle;
    };
    let fakeNow = 0;
    const progressEvents: ProgressEvent[] = [];
    const coalescedFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('vocab.')) {
        return new Response(new Uint8Array(vocabBytes), { status: 200 });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < smallChunkCount; i++) {
            c.enqueue(new Uint8Array(chunkSize).fill(0x55));
          }
          c.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;

    const dlAddonDir = await makeTempDir('rpgm-dl-coalesce-');
    await resolveBergamotModelDirs({
      pairIds: ['ja-en'],
      addonDataDir: dlAddonDir,
      catalog: [coalescedEntry],
      fetchFn: coalescedFetch,
      openFn: openSpy as typeof fs.open,
      nowFn: () => {
        fakeNow += 1;
        return fakeNow;
      },
      progress: (ev) => progressEvents.push(ev),
    });
    expect(writeCalls).toBeLessThan(10); // 200 chunks coalesced into < 10 writes
    expect(progressEvents.length).toBeLessThan(20);
    expect(progressEvents[progressEvents.length - 1].percent).toBe(9);
  });
});

describe('dist/cli.mjs Bergamot packaging parity and offline isolation', () => {
  it('ships byte-for-byte identical worker/WASM buffers in dist ZIP and loads initBergamotWasmRuntime offline with zero node_modules', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    const zipPath = path.join(REPO_ROOT, 'dist', `rpgm-pretranslator-v${pkg.version}.zip`);
    const zipBuf = await fs.readFile(zipPath);

    const req = createRequire(import.meta.url);
    const pkgDir = path.dirname(req.resolve('@browsermt/bergamot-translator/package.json'));

    for (const fileName of ['bergamot-translator-worker.js', 'bergamot-translator-worker.wasm']) {
      const expected = await fs.readFile(path.join(pkgDir, 'worker', fileName));
      const actual = readZipEntry(zipBuf, `dist/bergamot/${fileName}`);
      expect(actual, `Missing ZIP entry dist/bergamot/${fileName}`).not.toBeNull();
      expect(actual!.equals(expected), `Byte mismatch for ${fileName}`).toBe(true);
    }

    // Copy dist/cli.mjs and dist/bergamot/* into an isolated temp dir with zero node_modules
    const isoDir = await makeTempDir('rpgm-iso-bergamot-');
    await fs.mkdir(path.join(isoDir, 'dist', 'bergamot'), { recursive: true });
    await fs.copyFile(path.join(REPO_ROOT, 'dist', 'cli.mjs'), path.join(isoDir, 'dist', 'cli.mjs'));
    for (const fileName of ['bergamot-translator-worker.js', 'bergamot-translator-worker.wasm']) {
      await fs.copyFile(
        path.join(REPO_ROOT, 'dist', 'bergamot', fileName),
        path.join(isoDir, 'dist', 'bergamot', fileName)
      );
    }

    const cliPath = path.join(isoDir, 'dist', 'cli.mjs');

    // Missing/auto --source-lang -> exit code 2
    const autoRes = await runNodeProcess(
      [
        cliPath,
        'translate',
        '--game-dir',
        path.join(isoDir, 'g'),
        '--addon-data-dir',
        path.join(isoDir, 'd'),
        '--target-lang',
        'en',
        '--source-lang',
        'auto',
        '--provider',
        'bergamot',
      ],
      { cwd: isoDir }
    );
    expect(autoRes.code).toBe(2);
    expect(autoRes.stderr).toMatch(/source-lang/i);

    // Unsupported pair -> non-zero exit code with [UNSUPPORTED_LANGUAGE_PAIR] before Step C
    const gameDir = path.join(isoDir, 'game');
    await fs.mkdir(path.join(gameDir, 'data'), { recursive: true });
    await fs.writeFile(path.join(gameDir, 'data', 'System.json'), '{}', 'utf8');
    const unsupRes = await runNodeProcess(
      [
        cliPath,
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        path.join(isoDir, 'd'),
        '--target-lang',
        'yy',
        '--source-lang',
        'xx',
        '--provider',
        'bergamot',
      ],
      { cwd: isoDir }
    );
    expect(unsupRes.code).toBe(1);
    expect(unsupRes.stderr).toContain('[UNSUPPORTED_LANGUAGE_PAIR]');
    expect(unsupRes.stderr).not.toContain('MODULE_NOT_FOUND');

    // Isolated default-resolution initBergamotWasmRuntime smoke load
    const smokeRes = await runNodeProcess(
      [
        '--input-type=module',
        '-e',
        "const { initBergamotWasmRuntime } = await import(process.env.CLI_MODULE_URL); await initBergamotWasmRuntime();",
      ],
      {
        cwd: isoDir,
        env: { ...process.env, CLI_MODULE_URL: pathToFileURL(cliPath).href },
        timeoutMs: 20_000,
      }
    );
    expect(smokeRes.code, smokeRes.stderr).toBe(0);
  });

  it.skipIf(!process.env['BERGAMOT_E2E_MODELS_DIR'])(
    'runs full dist/cli.mjs translate with real Bergamot model weights when BERGAMOT_E2E_MODELS_DIR is set',
    async () => {
      const isoDir = await makeTempDir('rpgm-e2e-bergamot-');
      const gameDir = path.join(isoDir, 'game');
      await fs.mkdir(path.join(gameDir, 'data'), { recursive: true });
      await fs.writeFile(
        path.join(gameDir, 'data', 'System.json'),
        JSON.stringify({ gameTitle: 'こんにちは' }),
        'utf8'
      );
      const res = await runNodeProcess(
        [
          path.join(REPO_ROOT, 'dist', 'cli.mjs'),
          'translate',
          '--game-dir',
          gameDir,
          '--addon-data-dir',
          path.join(isoDir, 'addon-data'),
          '--target-lang',
          'en',
          '--source-lang',
          'ja',
          '--provider',
          'bergamot',
          '--shared-models-dir',
          process.env['BERGAMOT_E2E_MODELS_DIR']!,
        ],
        { cwd: isoDir, timeoutMs: 60_000 }
      );
      expect(res.code, res.stderr).toBe(0);
    }
  );
});
