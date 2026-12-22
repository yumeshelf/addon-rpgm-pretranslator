import { getEventListeners } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic } from '../src/storage/atomic-fs.js';
import { TranslationCache } from '../src/storage/translation-cache.js';
import {
  runTranslationPipeline,
  type PipelineTranslationItem,
  type TranslationPipelineResult,
} from '../src/translate/pipeline.js';
import {
  ProviderError,
  type ProviderBatchResult,
  type TranslationProvider,
} from '../src/translate/types.js';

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

async function makeCache(
  overrides: Partial<ConstructorParameters<typeof TranslationCache>[0]> = {}
): Promise<{ cache: TranslationCache; addonDataDir: string; gameDir: string }> {
  const addonDataDir = overrides.addonDataDir ?? (await makeTempDir('rpgm-pipe-data-'));
  const gameDir = overrides.gameDir ?? (await makeTempDir('rpgm-pipe-game-'));
  const cache = new TranslationCache({
    addonDataDir,
    gameDir,
    targetLang: 'en',
    keyInput: { provider: 'google-gtx' },
    ...overrides,
  });
  return { cache, addonDataDir, gameDir };
}

function makeItem(
  text: string,
  opts: Partial<Omit<PipelineTranslationItem, 'text'>> = {}
): PipelineTranslationItem {
  return {
    text,
    expectedTokenCount: opts.expectedTokenCount ?? 0,
    expectedSpeakerCount: opts.expectedSpeakerCount ?? 0,
    isChoice: opts.isChoice,
    isSpeaker: opts.isSpeaker,
  };
}

function makeMockProvider(
  impl: TranslationProvider['translateBatch'],
  overrides: Partial<Omit<TranslationProvider, 'translateBatch'>> = {}
): {
  provider: TranslationProvider;
  translateBatch: ReturnType<typeof vi.fn<TranslationProvider['translateBatch']>>;
} {
  const translateBatch = vi.fn<TranslationProvider['translateBatch']>(impl);
  const provider: TranslationProvider = {
    id: overrides.id ?? 'openai',
    maxItemsPerBatch: overrides.maxItemsPerBatch ?? 10,
    maxCharsPerBatch: overrides.maxCharsPerBatch ?? 10_000,
    interChunkDelayMs: overrides.interChunkDelayMs,
    supportsGlossary: overrides.supportsGlossary,
    translateBatch,
  };
  return { provider, translateBatch };
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('runTranslationPipeline ingress validation, deduplication & cache hydration', () => {
  it('rejects invalid concurrency values with RangeError and zero provider calls', async () => {
    const { cache } = await makeCache();
    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((s) => `${s}-en`),
    }));

    for (const badConcurrency of [0, -1, 1.5, Number.NaN]) {
      await expect(
        runTranslationPipeline([makeItem('こんにちは')], {
          provider,
          cache,
          targetLang: 'en',
          concurrency: badConcurrency,
        })
      ).rejects.toThrow(RangeError);
    }

    expect(translateBatch).not.toHaveBeenCalled();
  });

  it('short-circuits empty input immediately with zero provider calls', async () => {
    const { cache } = await makeCache();
    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items,
    }));

    const result = await runTranslationPipeline([], {
      provider,
      cache,
      targetLang: 'en',
      concurrency: 2,
    });

    expect(result.translations.size).toBe(0);
    expect(result.stats).toEqual({ total: 0, completed: 0, cached: 0, warnings: 0 });
    expect(translateBatch).not.toHaveBeenCalled();
  });

  it('short-circuits pre-aborted AbortSignal immediately with zero provider calls', async () => {
    const { cache } = await makeCache();
    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((s) => `${s}-en`),
    }));

    const controller = new AbortController();
    controller.abort(new DOMException('Pre-aborted', 'AbortError'));

    await expect(
      runTranslationPipeline([makeItem('テスト')], {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 2,
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(translateBatch).not.toHaveBeenCalled();
  });

  it('deduplicates shielded strings, hydrates valid cache hits, and re-translates corrupted placeholder cache entries', async () => {
    const { cache } = await makeCache();
    cache.set('キャッシュ済み', 'Cached hit');
    // Corrupted cached entries missing ⟦T0⟧ or ⟦S0⟧
    cache.set('⟦T0⟧勇者', 'Hero without token');
    cache.set('⟦S0⟧こんにちは', 'Hello without speaker');

    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((text) => {
        if (text === '⟦T0⟧勇者') return '⟦T0⟧Hero';
        if (text === '⟦S0⟧こんにちは') return '⟦S0⟧Hello';
        return `${text}-en`;
      }),
    }));

    const result = await runTranslationPipeline(
      [
        makeItem('キャッシュ済み'),
        makeItem('キャッシュ済み'),
        makeItem('⟦T0⟧勇者', { expectedTokenCount: 1 }),
        makeItem('⟦T0⟧勇者', { expectedTokenCount: 1 }),
        makeItem('⟦S0⟧こんにちは', { expectedSpeakerCount: 1 }),
      ],
      {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 2,
      }
    );

    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(translateBatch.mock.calls[0][0]).toEqual(['⟦T0⟧勇者', '⟦S0⟧こんにちは']);
    expect(result.translations.get('キャッシュ済み')).toBe('Cached hit');
    expect(result.translations.get('⟦T0⟧勇者')).toBe('⟦T0⟧Hero');
    expect(result.translations.get('⟦S0⟧こんにちは')).toBe('⟦S0⟧Hello');
    expect(cache.get('⟦T0⟧勇者')).toBe('⟦T0⟧Hero');
    expect(cache.get('⟦S0⟧こんにちは')).toBe('⟦S0⟧Hello');
    expect(result.stats).toEqual({ total: 3, completed: 2, cached: 1, warnings: 0 });
  });

  it('rejects immediately without provider calls when duplicate text has conflicting placeholder counts', async () => {
    const { cache } = await makeCache();
    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((s) => `${s}-en`),
    }));

    await expect(
      runTranslationPipeline(
        [
          makeItem('⟦T0⟧テスト', { expectedTokenCount: 1, expectedSpeakerCount: 0 }),
          makeItem('⟦T0⟧テスト', { expectedTokenCount: 2, expectedSpeakerCount: 0 }),
        ],
        { provider, cache, targetLang: 'en', concurrency: 2 }
      )
    ).rejects.toThrow();

    await expect(
      runTranslationPipeline(
        [
          makeItem('⟦S0⟧テスト', { expectedTokenCount: 0, expectedSpeakerCount: 1 }),
          makeItem('⟦S0⟧テスト', { expectedTokenCount: 0, expectedSpeakerCount: 0 }),
        ],
        { provider, cache, targetLang: 'en', concurrency: 2 }
      )
    ).rejects.toThrow();

    expect(translateBatch).not.toHaveBeenCalled();
  });
});

describe('runTranslationPipeline adversarial output, empty output, isChoice & isSpeaker guards', () => {
  it('treats poisoned cache entries (\\js[...] or <<...>> with isChoice) as misses, re-translates, and overwrites cache', async () => {
    const { cache } = await makeCache();
    cache.set('魔法を使う', 'Use \\js[evil()] magic');
    cache.set('選択肢A', 'Choice A <<v[1] == 1>>');

    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((t) => (t === '魔法を使う' ? 'Use magic' : 'Choice A')),
    }));

    const result = await runTranslationPipeline(
      [makeItem('魔法を使う'), makeItem('選択肢A', { isChoice: true })],
      { provider, cache, targetLang: 'en', concurrency: 2 }
    );

    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(result.translations.get('魔法を使う')).toBe('Use magic');
    expect(result.translations.get('選択肢A')).toBe('Choice A');
    expect(cache.get('魔法を使う')).toBe('Use magic');
    expect(cache.get('選択肢A')).toBe('Choice A');
    expect(result.stats).toEqual({ total: 2, completed: 2, cached: 0, warnings: 0 });
  });

  it('rejects poisoned provider outputs (\\js[...] or <<...>> with isChoice), falls back, increments warnings, and never caches them', async () => {
    const { cache } = await makeCache();
    const { provider } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((t) =>
        t === '攻撃' ? 'Attack \\js[alert(1)]' : 'Flee <<s[9]>>'
      ),
    }));

    const result = await runTranslationPipeline(
      [makeItem('攻撃'), makeItem('逃げる', { isChoice: true })],
      { provider, cache, targetLang: 'en', concurrency: 1 }
    );

    expect(result.translations.get('攻撃')).toBe('攻撃');
    expect(result.translations.get('逃げる')).toBe('逃げる');
    expect(cache.has('攻撃')).toBe(false);
    expect(cache.has('逃げる')).toBe(false);
    expect(result.stats).toEqual({ total: 2, completed: 2, cached: 0, warnings: 2 });
  });

  it('rejects empty, whitespace-only, and placeholder-only provider outputs with fallback and no cache persistence', async () => {
    const { cache } = await makeCache();
    const responses: Record<string, string> = {
      '空出力': '',
      '空白出力': '   \t  ',
      '⟦T0⟧プレースホルダのみ': '⟦T0⟧',
    };

    const { provider } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((t) => responses[t]),
    }));

    const result = await runTranslationPipeline(
      [
        makeItem('空出力'),
        makeItem('空白出力'),
        makeItem('⟦T0⟧プレースホルダのみ', { expectedTokenCount: 1 }),
      ],
      { provider, cache, targetLang: 'en', concurrency: 1 }
    );

    expect(result.translations.get('空出力')).toBe('空出力');
    expect(result.translations.get('空白出力')).toBe('空白出力');
    expect(result.translations.get('⟦T0⟧プレースホルダのみ')).toBe('⟦T0⟧プレースホルダのみ');
    expect(cache.size).toBe(0);
    expect(result.stats).toEqual({ total: 3, completed: 3, cached: 0, warnings: 3 });
  });

  it('treats pre-populated empty, whitespace-only, and placeholder-only cache entries as misses and overwrites once verified', async () => {
    const { cache } = await makeCache();
    cache.set('空キャッシュ', '');
    cache.set('空白キャッシュ', '   ');
    cache.set('⟦T0⟧トークンキャッシュ', '⟦T0⟧');

    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((t) =>
        t === '⟦T0⟧トークンキャッシュ' ? '⟦T0⟧Restored' : `${t}-fixed`
      ),
    }));

    const result = await runTranslationPipeline(
      [
        makeItem('空キャッシュ'),
        makeItem('空白キャッシュ'),
        makeItem('⟦T0⟧トークンキャッシュ', { expectedTokenCount: 1 }),
      ],
      { provider, cache, targetLang: 'en', concurrency: 2 }
    );

    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(result.translations.get('空キャッシュ')).toBe('空キャッシュ-fixed');
    expect(result.translations.get('空白キャッシュ')).toBe('空白キャッシュ-fixed');
    expect(result.translations.get('⟦T0⟧トークンキャッシュ')).toBe('⟦T0⟧Restored');
    expect(cache.get('空キャッシュ')).toBe('空キャッシュ-fixed');
    expect(cache.get('空白キャッシュ')).toBe('空白キャッシュ-fixed');
    expect(cache.get('⟦T0⟧トークンキャッシュ')).toBe('⟦T0⟧Restored');
    expect(result.stats).toEqual({ total: 3, completed: 3, cached: 0, warnings: 0 });
  });

  it('merges duplicate text with mixed isChoice flags and enforces choice-plugin guard on cache hits and provider outputs', async () => {
    const { cache } = await makeCache();
    cache.set('はい', 'Yes <<s[1]>>');

    let calls = 0;
    const { provider } = makeMockProvider(async (items) => {
      calls += 1;
      return {
        status: 'ok',
        translations: items.map(() => (calls === 1 ? 'Yes <<s[2]>>' : 'Yes')),
      };
    });

    const result = await runTranslationPipeline(
      [makeItem('はい'), makeItem('はい', { isChoice: true })],
      { provider, cache, targetLang: 'en', concurrency: 1 }
    );

    // Cache hit was rejected because merged item has isChoice: true;
    // first provider call returned <<s[2]>> (rejected), retry returned 'Yes' (accepted).
    expect(calls).toBe(2);
    expect(result.translations.get('はい')).toBe('Yes');
    expect(cache.get('はい')).toBe('Yes');
    expect(result.stats).toEqual({ total: 1, completed: 1, cached: 0, warnings: 0 });
  });

  it('merges isSpeaker flags and rejects speaker delimiters (\\n, >) on both cache hits and provider outputs', async () => {
    const { cache } = await makeCache();
    cache.set('受付嬢', 'Receptionist\nEvil');
    cache.set('魔王', 'Demon>King');

    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((t) => {
        if (t === '受付嬢') return 'Receptionist';
        return 'Demon>Lord'; // still contains '>' -> rejected
      }),
    }));

    const result = await runTranslationPipeline(
      [
        makeItem('受付嬢'),
        makeItem('受付嬢', { isSpeaker: true }),
        makeItem('魔王', { isSpeaker: true }),
      ],
      { provider, cache, targetLang: 'en', concurrency: 1 }
    );

    expect(translateBatch).toHaveBeenCalled();
    // 受付嬢 cache hit was rejected, re-translated cleanly, and overwritten in cache
    expect(result.translations.get('受付嬢')).toBe('Receptionist');
    expect(cache.get('受付嬢')).toBe('Receptionist');
    // 魔王 cache hit was rejected and provider output kept '>', so fell back and was not overwritten with bad output
    expect(result.translations.get('魔王')).toBe('魔王');
    expect(cache.get('魔王')).toBe('Demon>King'); // poisoned provider output never persisted
    expect(result.stats).toEqual({ total: 2, completed: 2, cached: 0, warnings: 1 });
  });
});

describe('runTranslationPipeline chunking, concurrency, listener teardown & pacing', () => {
  it('enforces bounded concurrency (maxObservedInFlight === 2 across >= 4 chunks)', async () => {
    const { cache } = await makeCache();
    let inFlight = 0;
    let maxObservedInFlight = 0;
    let totalDispatched = 0;
    const gates: ReturnType<typeof createDeferred<void>>[] = [];
    const twoInFlight = createDeferred<void>();

    const { provider } = makeMockProvider(
      async (items) => {
        inFlight += 1;
        totalDispatched += 1;
        maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
        if (inFlight === 2) {
          twoInFlight.resolve();
        }
        const gate = createDeferred<void>();
        gates.push(gate);
        await gate.promise;
        inFlight -= 1;
        return { status: 'ok', translations: items.map((s) => `${s}-en`) };
      },
      { maxItemsPerBatch: 1 }
    );

    const pipelinePromise = runTranslationPipeline(
      [makeItem('A'), makeItem('B'), makeItem('C'), makeItem('D')],
      { provider, cache, targetLang: 'en', concurrency: 2 }
    );

    await twoInFlight.promise;
    expect(maxObservedInFlight).toBe(2);

    // Release gates as chunks arrive until all 4 chunks have been dispatched
    while (totalDispatched < 4) {
      const nextGate = gates.shift();
      nextGate?.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
    while (gates.length > 0) {
      gates.shift()!.resolve();
    }

    const result = await pipelinePromise;
    expect(maxObservedInFlight).toBe(2);
    expect(result.stats).toEqual({ total: 4, completed: 4, cached: 0, warnings: 0 });
  });

  it('splits chunks by maxCharsPerBatch and dispatches overlong single items cleanly without dropping or looping', async () => {
    const { cache } = await makeCache();
    const observedChunks: string[][] = [];
    const { provider } = makeMockProvider(
      async (items) => {
        observedChunks.push([...items]);
        return { status: 'ok', translations: items.map((s) => `${s}-ok`) };
      },
      { maxItemsPerBatch: 10, maxCharsPerBatch: 20 }
    );

    const a12 = 'a'.repeat(12);
    const b12 = 'b'.repeat(12);
    const c25 = 'c'.repeat(25);

    const result = await runTranslationPipeline(
      [makeItem(a12), makeItem(b12), makeItem(c25)],
      { provider, cache, targetLang: 'en', concurrency: 1 }
    );

    expect(observedChunks).toEqual([[a12], [b12], [c25]]);
    expect(result.translations.get(a12)).toBe(`${a12}-ok`);
    expect(result.translations.get(b12)).toBe(`${b12}-ok`);
    expect(result.translations.get(c25)).toBe(`${c25}-ok`);
    expect(result.stats).toEqual({ total: 3, completed: 3, cached: 0, warnings: 0 });
  });

  it('detaches caller AbortSignal listener with exact handler reference on normal settlement and error rejection', async () => {
    const { cache } = await makeCache();

    // 1. Normal settlement
    const normalController = new AbortController();
    const addSpy1 = vi.spyOn(normalController.signal, 'addEventListener');
    const removeSpy1 = vi.spyOn(normalController.signal, 'removeEventListener');
    const { provider: okProvider } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((s) => `${s}-en`),
    }));

    await runTranslationPipeline([makeItem('正常')], {
      provider: okProvider,
      cache,
      targetLang: 'en',
      concurrency: 1,
      signal: normalController.signal,
    });

    expect(addSpy1).toHaveBeenCalledTimes(1);
    const registeredHandler1 = addSpy1.mock.calls[0][1];
    expect(removeSpy1).toHaveBeenCalledWith('abort', registeredHandler1);
    expect(getEventListeners(normalController.signal, 'abort')).toHaveLength(0);

    // 2. Non-retryable error rejection
    const errController = new AbortController();
    const addSpy2 = vi.spyOn(errController.signal, 'addEventListener');
    const removeSpy2 = vi.spyOn(errController.signal, 'removeEventListener');
    const { provider: errProvider } = makeMockProvider(async () => {
      throw new ProviderError('Unauthorized', 'AUTH', false);
    });

    await expect(
      runTranslationPipeline([makeItem('失敗')], {
        provider: errProvider,
        cache,
        targetLang: 'en',
        concurrency: 1,
        signal: errController.signal,
      })
    ).rejects.toThrow(ProviderError);

    expect(addSpy2).toHaveBeenCalledTimes(1);
    const registeredHandler2 = addSpy2.mock.calls[0][1];
    expect(removeSpy2).toHaveBeenCalledWith('abort', registeredHandler2);
    expect(getEventListeners(errController.signal, 'abort')).toHaveLength(0);
  });

  it('invokes injected sleepFn with (interChunkDelayMs, AbortSignal) between chunks', async () => {
    const { cache } = await makeCache();
    const sleepFn = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>(async () => {});
    const { provider } = makeMockProvider(
      async (items) => ({
        status: 'ok',
        translations: items.map((s) => `${s}-en`),
      }),
      { maxItemsPerBatch: 1, interChunkDelayMs: 250 }
    );

    const result = await runTranslationPipeline(
      [makeItem('one'), makeItem('two'), makeItem('three')],
      {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 1,
        sleepFn,
      }
    );

    expect(sleepFn).toHaveBeenCalledTimes(2);
    expect(sleepFn).toHaveBeenNthCalledWith(1, 250, expect.any(AbortSignal));
    expect(sleepFn).toHaveBeenNthCalledWith(2, 250, expect.any(AbortSignal));
    expect(result.stats.completed).toBe(3);
  });

  it('uses default cancellableSleep under fake timers and leaves zero abort listeners on completion', async () => {
    vi.useFakeTimers();
    const { cache } = await makeCache();
    const controller = new AbortController();
    const { provider } = makeMockProvider(
      async (items) => ({
        status: 'ok',
        translations: items.map((s) => `${s}-en`),
      }),
      { maxItemsPerBatch: 1, interChunkDelayMs: 300 }
    );

    const pipelinePromise = runTranslationPipeline(
      [makeItem('c1'), makeItem('c2'), makeItem('c3')],
      {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 1,
        signal: controller.signal,
      }
    );

    await vi.advanceTimersByTimeAsync(600);
    const result = await pipelinePromise;

    expect(result.stats).toEqual({ total: 3, completed: 3, cached: 0, warnings: 0 });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

describe('runTranslationPipeline bisecting, length mismatches & placeholder integrity', () => {
  it('bisects multi-item { status: bisect } chunks and terminates on single-item with max 1 retry + fallback', async () => {
    const { cache } = await makeCache();
    const callsByText = new Map<string, number>();

    const { provider } = makeMockProvider(
      async (items): Promise<ProviderBatchResult> => {
        if (items.length > 1) {
          return { status: 'bisect', reason: 'malformed JSON' };
        }
        const text = items[0];
        const count = (callsByText.get(text) ?? 0) + 1;
        callsByText.set(text, count);
        if (text === 'bad-forever') {
          return { status: 'bisect', reason: 'still malformed' };
        }
        if (text === 'recover-on-retry' && count === 1) {
          return { status: 'bisect', reason: 'transient parse drift' };
        }
        return { status: 'ok', translations: [`${text}-en`] };
      },
      { maxItemsPerBatch: 4 }
    );

    const result = await runTranslationPipeline(
      [makeItem('good'), makeItem('recover-on-retry'), makeItem('bad-forever')],
      { provider, cache, targetLang: 'en', concurrency: 1 }
    );

    expect(callsByText.get('good')).toBe(1);
    expect(callsByText.get('recover-on-retry')).toBe(2);
    expect(callsByText.get('bad-forever')).toBe(2); // initial + max 1 retry
    expect(result.translations.get('good')).toBe('good-en');
    expect(result.translations.get('recover-on-retry')).toBe('recover-on-retry-en');
    expect(result.translations.get('bad-forever')).toBe('bad-forever');
    expect(cache.has('bad-forever')).toBe(false);
    expect(result.stats).toEqual({ total: 3, completed: 3, cached: 0, warnings: 1 });
  });

  it('treats { status: ok } length mismatches identically to { status: bisect }', async () => {
    const { cache } = await makeCache();
    const { provider, translateBatch } = makeMockProvider(
      async (items) => {
        if (items.length === 2) {
          return { status: 'ok', translations: ['only-one'] };
        }
        return { status: 'ok', translations: [`${items[0]}-en`] };
      },
      { maxItemsPerBatch: 2 }
    );

    const result = await runTranslationPipeline([makeItem('A'), makeItem('B')], {
      provider,
      cache,
      targetLang: 'en',
      concurrency: 1,
    });

    expect(translateBatch).toHaveBeenCalledTimes(3); // [A, B], [A], [B]
    expect(result.translations.get('A')).toBe('A-en');
    expect(result.translations.get('B')).toBe('B-en');
    expect(result.stats).toEqual({ total: 2, completed: 2, cached: 0, warnings: 0 });
  });

  it('accepts preserved ⟦T0⟧+⟦S0⟧ strings and falls back safely when either ⟦T0⟧ or ⟦S0⟧ is dropped or duplicated', async () => {
    const { cache } = await makeCache();
    const { provider } = makeMockProvider(
      async (items) => ({
        status: 'ok',
        translations: items.map((text) => {
          if (text === '⟦S0⟧⟦T0⟧正常') return '⟦S0⟧⟦T0⟧Valid';
          if (text === '⟦S0⟧⟦T0⟧トークン欠落') return '⟦S0⟧MissingToken';
          if (text === '⟦S0⟧⟦T0⟧話者重複') return '⟦S0⟧⟦S0⟧⟦T0⟧DupSpeaker';
          return '⟦T0⟧⟦T0⟧DupToken';
        }),
      }),
      { maxItemsPerBatch: 4 }
    );

    const result = await runTranslationPipeline(
      [
        makeItem('⟦S0⟧⟦T0⟧正常', { expectedTokenCount: 1, expectedSpeakerCount: 1 }),
        makeItem('⟦S0⟧⟦T0⟧トークン欠落', { expectedTokenCount: 1, expectedSpeakerCount: 1 }),
        makeItem('⟦S0⟧⟦T0⟧話者重複', { expectedTokenCount: 1, expectedSpeakerCount: 1 }),
        makeItem('⟦T0⟧トークン重複', { expectedTokenCount: 1, expectedSpeakerCount: 0 }),
      ],
      { provider, cache, targetLang: 'en', concurrency: 1 }
    );

    expect(result.translations.get('⟦S0⟧⟦T0⟧正常')).toBe('⟦S0⟧⟦T0⟧Valid');
    expect(result.translations.get('⟦S0⟧⟦T0⟧トークン欠落')).toBe('⟦S0⟧⟦T0⟧トークン欠落');
    expect(result.translations.get('⟦S0⟧⟦T0⟧話者重複')).toBe('⟦S0⟧⟦T0⟧話者重複');
    expect(result.translations.get('⟦T0⟧トークン重複')).toBe('⟦T0⟧トークン重複');
    expect(cache.get('⟦S0⟧⟦T0⟧正常')).toBe('⟦S0⟧⟦T0⟧Valid');
    expect(cache.has('⟦S0⟧⟦T0⟧トークン欠落')).toBe(false);
    expect(cache.has('⟦S0⟧⟦T0⟧話者重複')).toBe(false);
    expect(cache.has('⟦T0⟧トークン重複')).toBe(false);
    expect(result.stats).toEqual({ total: 4, completed: 4, cached: 0, warnings: 3 });
  });
});

describe('runTranslationPipeline terminal worker-pool teardown & fatalError priority', () => {
  it('propagates non-retryable ProviderError(AUTH) over synchronous sibling AbortError with zero retries', async () => {
    const { cache } = await makeCache();
    let callCount = 0;
    const bothStarted = createDeferred<void>();
    const releaseWorker1 = createDeferred<void>();

    const { provider } = makeMockProvider(
      async (_items, { signal }) => {
        callCount += 1;
        const myCall = callCount;
        if (callCount === 2) {
          bothStarted.resolve();
        }
        if (myCall === 1) {
          await releaseWorker1.promise;
          throw new ProviderError('Invalid API key', 'AUTH', false);
        }
        return await new Promise<ProviderBatchResult>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Sibling aborted', 'AbortError')),
            { once: true }
          );
        });
      },
      { maxItemsPerBatch: 1 }
    );

    const pipelinePromise = runTranslationPipeline([makeItem('w1'), makeItem('w2'), makeItem('w3')], {
      provider,
      cache,
      targetLang: 'en',
      concurrency: 2,
    });

    await bothStarted.promise;
    releaseWorker1.resolve();

    await expect(pipelinePromise).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'AUTH',
      retryable: false,
    });
    expect(callCount).toBe(2);
  });

  it('waits deterministically for sibling worker cleanup (Promise.allSettled) and prevents post-abort cache/progress mutations', async () => {
    const { cache } = await makeCache();
    const cacheSetSpy = vi.spyOn(cache, 'set');
    const onProgress = vi.fn();

    let callCount = 0;
    const bothStarted = createDeferred<void>();
    const worker1FailGate = createDeferred<void>();
    const worker2SawAbort = createDeferred<void>();
    const worker2CleanupGate = createDeferred<void>();

    const { provider } = makeMockProvider(
      async (items, { signal }) => {
        callCount += 1;
        const myCall = callCount;
        if (callCount === 2) {
          bothStarted.resolve();
        }
        if (myCall === 1) {
          await worker1FailGate.promise;
          throw new ProviderError('Forbidden', 'AUTH', false);
        }
        // Worker 2 waits for abort, then stays alive until worker2CleanupGate resolves,
        // and even tries to return an 'ok' result afterward to verify post-abort commit guard.
        await new Promise<void>((resolve) => {
          signal?.addEventListener(
            'abort',
            () => {
              worker2SawAbort.resolve();
              resolve();
            },
            { once: true }
          );
        });
        await worker2CleanupGate.promise;
        return { status: 'ok', translations: items.map((s) => `${s}-zombie`) };
      },
      { maxItemsPerBatch: 1 }
    );

    const pipelinePromise = runTranslationPipeline([makeItem('w1'), makeItem('w2')], {
      provider,
      cache,
      targetLang: 'en',
      concurrency: 2,
      onProgress,
    });

    let pipelineSettled = false;
    const trackedPromise = pipelinePromise.finally(() => {
      pipelineSettled = true;
    });
    // Attach catch handler immediately to avoid unhandled rejection warning while awaiting gate
    const rejectionCapture = trackedPromise.catch((err) => err);

    await bothStarted.promise;
    worker1FailGate.resolve();
    await worker2SawAbort.promise;

    // Flush microtasks and prove pipeline has NOT settled while Worker 2 is still cleaning up
    await Promise.resolve();
    await Promise.resolve();
    expect(pipelineSettled).toBe(false);

    // Release Worker 2 cleanup gate and verify fatalError propagates with zero zombie commits
    worker2CleanupGate.resolve();
    const err = await rejectionCapture;
    expect(pipelineSettled).toBe(true);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('AUTH');
    expect(cacheSetSpy).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('aborts sibling workers immediately when a worker fails with an exhausted retryable ProviderError(TRANSIENT)', async () => {
    const { cache } = await makeCache();
    let callCount = 0;
    const bothStarted = createDeferred<void>();
    const worker1FailGate = createDeferred<void>();
    let worker2Aborted = false;

    const { provider } = makeMockProvider(
      async (_items, { signal }) => {
        callCount += 1;
        const myCall = callCount;
        if (callCount === 2) {
          bothStarted.resolve();
        }
        if (myCall === 1) {
          await worker1FailGate.promise;
          throw new ProviderError('Exhausted transient error', 'TRANSIENT', true);
        }
        return await new Promise<ProviderBatchResult>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              worker2Aborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true }
          );
        });
      },
      { maxItemsPerBatch: 1 }
    );

    const pipelinePromise = runTranslationPipeline(
      [makeItem('c1'), makeItem('c2'), makeItem('c3'), makeItem('c4')],
      { provider, cache, targetLang: 'en', concurrency: 2 }
    );

    await bothStarted.promise;
    worker1FailGate.resolve();

    await expect(pipelinePromise).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'TRANSIENT',
      retryable: true,
    });
    expect(worker2Aborted).toBe(true);
    expect(callCount).toBe(2); // c3 and c4 never dispatched
  });
});

describe('runTranslationPipeline throttled cache flushing, counter invariants & cancellation resume', () => {
  it('performs zero mid-run disk writes below thresholds and persists 100% of completed entries on waitForIdle() after cancellation for resume', async () => {
    const writeAtomicSpy = vi.fn(writeFileAtomic);
    const { cache, addonDataDir, gameDir } = await makeCache({
      writeAtomicFn: writeAtomicSpy,
      nowFn: () => 0,
      flushMinDirtyEntries: 100,
      flushMinIntervalMs: 60_000,
    });

    const controller = new AbortController();
    const progressEvents: TranslationPipelineResult['stats'][] = [];

    const { provider } = makeMockProvider(
      async (items, { signal }) => {
        signal?.throwIfAborted();
        if (items[0] === 'chunk-2') {
          controller.abort(new DOMException('User cancelled', 'AbortError'));
          signal?.throwIfAborted();
        }
        return { status: 'ok', translations: items.map((s) => `${s}-en`) };
      },
      { maxItemsPerBatch: 1 }
    );

    await expect(
      runTranslationPipeline([makeItem('chunk-1'), makeItem('chunk-2'), makeItem('chunk-3')], {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 1,
        signal: controller.signal,
        onProgress: (s) => progressEvents.push(s),
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    // Below threshold: zero mid-run disk writes
    expect(writeAtomicSpy).toHaveBeenCalledTimes(0);
    expect(progressEvents).toEqual([{ total: 3, completed: 1, cached: 0, warnings: 0 }]);

    // Drain durability flush on cancellation
    await cache.waitForIdle();
    expect(writeAtomicSpy).toHaveBeenCalledTimes(1);

    // Resume with a fresh TranslationCache instance
    const resumedCache = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
    });
    await resumedCache.load();
    expect(resumedCache.get('chunk-1')).toBe('chunk-1-en');
    expect(resumedCache.has('chunk-2')).toBe(false);

    const { provider: resumeProvider, translateBatch: resumeTranslate } = makeMockProvider(
      async (items) => ({
        status: 'ok',
        translations: items.map((s) => `${s}-en`),
      }),
      { maxItemsPerBatch: 2 }
    );

    const resumedResult = await runTranslationPipeline(
      [makeItem('chunk-1'), makeItem('chunk-2'), makeItem('chunk-3')],
      {
        provider: resumeProvider,
        cache: resumedCache,
        targetLang: 'en',
        concurrency: 1,
      }
    );

    expect(resumeTranslate).toHaveBeenCalledTimes(1);
    expect(resumeTranslate.mock.calls[0][0]).toEqual(['chunk-2', 'chunk-3']);
    expect(resumedResult.stats).toEqual({ total: 3, completed: 2, cached: 1, warnings: 0 });
  });

  it('triggers mid-run scheduleFlush() write strictly before runTranslationPipeline resolves when flushMinDirtyEntries is crossed', async () => {
    const firstMidRunWriteStarted = createDeferred<void>();
    let writeCount = 0;

    const writeAtomicFn: typeof writeFileAtomic = async (filePath, content, options) => {
      writeCount += 1;
      if (writeCount === 1) {
        firstMidRunWriteStarted.resolve();
      }
      return writeFileAtomic(filePath, content, options);
    };

    const { cache, addonDataDir, gameDir } = await makeCache({
      writeAtomicFn,
      nowFn: () => 0,
      flushMinDirtyEntries: 1,
      flushMinIntervalMs: 60_000,
    });

    const { provider } = makeMockProvider(
      async (items) => {
        if (items[0] === 'second-chunk') {
          await firstMidRunWriteStarted.promise;
        }
        return { status: 'ok', translations: items.map((s) => `${s}-en`) };
      },
      { maxItemsPerBatch: 1 }
    );

    const result = await runTranslationPipeline(
      [makeItem('first-chunk'), makeItem('second-chunk')],
      {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 1,
      }
    );

    // Strictly before cache.waitForIdle() is ever called, scheduleFlush() already wrote mid-run
    expect(writeCount).toBeGreaterThanOrEqual(1);
    expect(result.stats).toEqual({ total: 2, completed: 2, cached: 0, warnings: 0 });

    // Drain remaining dirty entries and verify full persistence on disk
    await cache.waitForIdle();
    const verifier = new TranslationCache({
      addonDataDir,
      gameDir,
      targetLang: 'en',
      keyInput: { provider: 'google-gtx' },
    });
    await verifier.load();
    expect(verifier.get('first-chunk')).toBe('first-chunk-en');
    expect(verifier.get('second-chunk')).toBe('second-chunk-en');
  });

  it('emits post-hydration progress and preserves disjoint cached/completed invariants on a 5-item partial-cache run', async () => {
    const { cache } = await makeCache();
    cache.set('hit-1', 'Hit 1');
    cache.set('hit-2', 'Hit 2');

    const progressEvents: TranslationPipelineResult['stats'][] = [];
    const { provider } = makeMockProvider(
      async (items) => ({
        status: 'ok',
        translations: items.map((t) => (t === 'warn-1' ? '' : `${t}-en`)),
      }),
      { maxItemsPerBatch: 1 }
    );

    const result = await runTranslationPipeline(
      [
        makeItem('hit-1'),
        makeItem('hit-2'),
        makeItem('miss-1'),
        makeItem('miss-2'),
        makeItem('warn-1'),
      ],
      {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 1,
        onProgress: (stats) => progressEvents.push(stats),
      }
    );

    expect(progressEvents[0]).toEqual({ total: 5, completed: 0, cached: 2, warnings: 0 });
    expect(progressEvents.at(-1)).toEqual({ total: 5, completed: 3, cached: 2, warnings: 1 });
    expect(result.stats).toEqual({ total: 5, completed: 3, cached: 2, warnings: 1 });
    expect(result.stats.cached + result.stats.completed).toBe(result.stats.total);
  });

  it('emits onProgress once with cached === total and makes zero provider calls on a 100%-cached run', async () => {
    const { cache } = await makeCache();
    cache.set('k1', 'v1');
    cache.set('k2', 'v2');
    cache.set('k3', 'v3');

    const progressEvents: TranslationPipelineResult['stats'][] = [];
    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((s) => `${s}-en`),
    }));

    const result = await runTranslationPipeline(
      [makeItem('k1'), makeItem('k2'), makeItem('k3')],
      {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 2,
        onProgress: (stats) => progressEvents.push(stats),
      }
    );

    expect(translateBatch).not.toHaveBeenCalled();
    expect(progressEvents).toEqual([{ total: 3, completed: 0, cached: 3, warnings: 0 }]);
    expect(result.stats).toEqual({ total: 3, completed: 0, cached: 3, warnings: 0 });
  });

  it('forwards explicit and omitted sourceLang to provider.translateBatch', async () => {
    const { cache } = await makeCache();
    const { provider, translateBatch } = makeMockProvider(async (items) => ({
      status: 'ok',
      translations: items.map((s) => `${s}-en`),
    }));

    await runTranslationPipeline([makeItem('こんにちは')], {
      provider,
      cache,
      targetLang: 'en',
      sourceLang: 'ja-JP',
      concurrency: 1,
    });
    expect(translateBatch.mock.calls[0][1].sourceLang).toBe('ja-JP');

    const { cache: cache2 } = await makeCache();
    const { provider: provider2, translateBatch: translateBatch2 } = makeMockProvider(
      async (items) => ({
        status: 'ok',
        translations: items.map((s) => `${s}-en`),
      })
    );
    await runTranslationPipeline([makeItem('こんばんは')], {
      provider: provider2,
      cache: cache2,
      targetLang: 'en',
      concurrency: 1,
    });
    expect(translateBatch2.mock.calls[0][1].sourceLang).toBeUndefined();
  });

  it('runs 2-pass glossary translation for supportsGlossary providers without double-counting or re-translating', async () => {
    const { cache } = await makeCache();
    const calls: Array<{ items: readonly string[]; glossary?: Readonly<Record<string, string>> }> = [];
    const { provider } = makeMockProvider(
      async (items, opts) => {
        calls.push({ items, glossary: opts.glossary });
        return {
          status: 'ok',
          translations: items.map((s) => {
            if (s === 'リン') return 'Rin';
            if (s === 'HP') return 'HP'; // unchanged -> omitted from glossary
            return `EN:${s}`;
          }),
        };
      },
      { supportsGlossary: true }
    );

    const result = await runTranslationPipeline(
      [makeItem('リン'), makeItem('HP'), makeItem('リンは元気')],
      {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 1,
        glossaryItems: [makeItem('リン'), makeItem('HP')],
      }
    );

    expect(calls).toHaveLength(2);
    expect(calls[0].items).toEqual(['リン', 'HP']);
    expect(calls[0].glossary).toBeUndefined();
    expect(calls[1].items).toEqual(['リンは元気']);
    expect(calls[1].glossary).toEqual({ リン: 'Rin' });
    expect(result.stats).toEqual({ total: 3, completed: 3, cached: 0, warnings: 0 });
    expect(result.translations.get('リン')).toBe('Rin');
    expect(result.translations.get('リンは元気')).toBe('EN:リンは元気');
  });

  it('skips Pass 1 calls when supportsGlossary is false/omitted and reuses cached glossary on resume', async () => {
    const { cache } = await makeCache();
    const { provider: nonGlossary, translateBatch: nonGlossarySpy } = makeMockProvider(
      async (items) => ({
        status: 'ok',
        translations: items.map((s) => `EN:${s}`),
      })
    );
    await runTranslationPipeline([makeItem('リン'), makeItem('おはよう')], {
      provider: nonGlossary,
      cache,
      targetLang: 'en',
      concurrency: 1,
      glossaryItems: [makeItem('リン')],
    });
    expect(nonGlossarySpy).toHaveBeenCalledTimes(1);
    expect(nonGlossarySpy.mock.calls[0][1].glossary).toBeUndefined();

    // Resume: リン is already cached; only the missing line should be sent with glossary injected
    const resumeCalls: Array<{ items: readonly string[]; glossary?: Readonly<Record<string, string>> }> = [];
    cache.set('リン', 'Rin');
    const { provider: resumeProvider } = makeMockProvider(
      async (items, opts) => {
        resumeCalls.push({ items, glossary: opts.glossary });
        return { status: 'ok', translations: items.map((s) => `EN:${s}`) };
      },
      { supportsGlossary: true }
    );
    const resumeResult = await runTranslationPipeline(
      [makeItem('リン'), makeItem('こんばんは')],
      {
        provider: resumeProvider,
        cache,
        targetLang: 'en',
        concurrency: 1,
        glossaryItems: [makeItem('リン')],
      }
    );
    expect(resumeCalls).toHaveLength(1);
    expect(resumeCalls[0].items).toEqual(['こんばんは']);
    expect(resumeCalls[0].glossary).toEqual({ リン: 'Rin' });
    expect(resumeResult.stats).toEqual({ total: 2, completed: 1, cached: 1, warnings: 0 });
  });

  it('aborts cleanly during Pass 1 before starting Pass 2', async () => {
    const { cache } = await makeCache();
    const controller = new AbortController();
    const calls: string[][] = [];
    const { provider } = makeMockProvider(
      async (items) => {
        calls.push([...items]);
        controller.abort(new DOMException('Cancelled', 'AbortError'));
        return { status: 'ok', translations: items.map((s) => `EN:${s}`) };
      },
      { supportsGlossary: true }
    );

    await expect(
      runTranslationPipeline([makeItem('リン'), makeItem('セリフ')], {
        provider,
        cache,
        targetLang: 'en',
        concurrency: 1,
        glossaryItems: [makeItem('リン')],
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(calls).toEqual([['リン']]);
  });
});
