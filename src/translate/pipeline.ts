import { buildGlossaryMap } from '../rpgm/glossary.js';
import { verifyShieldedPlaceholders } from '../rpgm/token-shielder.js';
import type { TranslationCache } from '../storage/translation-cache.js';
import { cancellableSleep } from '../utils/sleep.js';
import { ProviderError, type TranslationProvider } from './types.js';

export interface PipelineTranslationItem {
  readonly text: string;
  readonly expectedTokenCount: number;
  readonly expectedSpeakerCount: number;
  readonly isChoice?: boolean;
  readonly isSpeaker?: boolean;
}

export interface TranslationPipelineResult {
  readonly translations: ReadonlyMap<string, string>;
  readonly stats: {
    readonly total: number;
    readonly completed: number;
    readonly cached: number;
    readonly warnings: number;
  };
}

export interface TranslationPipelineDeps {
  readonly provider: TranslationProvider;
  readonly cache: TranslationCache;
  readonly targetLang: string;
  readonly sourceLang?: string;
  readonly concurrency: number;
  readonly glossaryItems?: readonly PipelineTranslationItem[];
  readonly signal?: AbortSignal;
  readonly onProgress?: (stats: TranslationPipelineResult['stats']) => void;
  readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function verifyItem(translated: string, item: PipelineTranslationItem): boolean {
  return verifyShieldedPlaceholders(
    translated,
    item.expectedTokenCount,
    item.expectedSpeakerCount,
    {
      rejectChoicePluginSyntax: item.isChoice,
      rejectSpeakerDelimiters: item.isSpeaker,
    }
  );
}

function deduplicateItems(
  items: readonly PipelineTranslationItem[]
): Map<string, PipelineTranslationItem> {
  const uniqueItems = new Map<string, PipelineTranslationItem>();
  for (const item of items) {
    const existing = uniqueItems.get(item.text);
    if (existing !== undefined) {
      if (
        existing.expectedTokenCount !== item.expectedTokenCount ||
        existing.expectedSpeakerCount !== item.expectedSpeakerCount
      ) {
        throw new Error(
          `Conflicting placeholder counts for duplicate text: expected (${existing.expectedTokenCount}, ${existing.expectedSpeakerCount}), got (${item.expectedTokenCount}, ${item.expectedSpeakerCount})`
        );
      }
      uniqueItems.set(item.text, {
        text: existing.text,
        expectedTokenCount: existing.expectedTokenCount,
        expectedSpeakerCount: existing.expectedSpeakerCount,
        isChoice: Boolean(existing.isChoice || item.isChoice),
        isSpeaker: Boolean(existing.isSpeaker || item.isSpeaker),
      });
    } else {
      uniqueItems.set(item.text, {
        text: item.text,
        expectedTokenCount: item.expectedTokenCount,
        expectedSpeakerCount: item.expectedSpeakerCount,
        isChoice: Boolean(item.isChoice),
        isSpeaker: Boolean(item.isSpeaker),
      });
    }
  }
  return uniqueItems;
}

function partitionChunks(
  misses: readonly PipelineTranslationItem[],
  maxItemsPerBatch: number,
  maxCharsPerBatch: number
): PipelineTranslationItem[][] {
  const maxItems = Math.max(1, Math.floor(maxItemsPerBatch));
  const maxChars = Math.max(1, Math.floor(maxCharsPerBatch));
  const chunks: PipelineTranslationItem[][] = [];
  let current: PipelineTranslationItem[] = [];
  let currentChars = 0;

  for (const item of misses) {
    const itemLen = item.text.length;
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentChars + itemLen > maxChars)
    ) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(item);
    currentChars += itemLen;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export async function runTranslationPipeline(
  items: readonly PipelineTranslationItem[],
  deps: TranslationPipelineDeps
): Promise<TranslationPipelineResult> {
  if (!Number.isInteger(deps.concurrency) || deps.concurrency < 1) {
    throw new RangeError(
      `concurrency must be a positive integer >= 1 (got ${String(deps.concurrency)})`
    );
  }

  deps.signal?.throwIfAborted();

  if (items.length === 0) {
    return {
      translations: new Map(),
      stats: { total: 0, completed: 0, cached: 0, warnings: 0 },
    };
  }

  const uniqueItems = deduplicateItems(items);
  const total = uniqueItems.size;
  const translations = new Map<string, string>();
  const misses: PipelineTranslationItem[] = [];
  let cachedCount = 0;
  let completedCount = 0;
  let warningsCount = 0;

  const sleepFn = deps.sleepFn ?? cancellableSleep;
  const interChunkDelayMs = deps.provider.interChunkDelayMs ?? 0;

  const internalController = new AbortController();
  const onCallerAbort = (): void => {
    internalController.abort(deps.signal?.reason);
  };
  deps.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const emitProgress = (): void => {
    if (internalController.signal.aborted) return;
    deps.onProgress?.({
      total,
      completed: completedCount,
      cached: cachedCount,
      warnings: warningsCount,
    });
  };

  const executeBatches = async (
    targetMisses: readonly PipelineTranslationItem[],
    glossary: Readonly<Record<string, string>> | undefined,
    onResolved: (item: PipelineTranslationItem, translated: string, isWarning: boolean) => void
  ): Promise<void> => {
    if (targetMisses.length === 0) return;

    const chunks = partitionChunks(
      targetMisses,
      deps.provider.maxItemsPerBatch,
      deps.provider.maxCharsPerBatch
    );
    let fatalError: unknown = undefined;
    let nextChunkIndex = 0;

    const processChunk = async (
      chunk: readonly PipelineTranslationItem[],
      singleRetryAttempt: number
    ): Promise<void> => {
      if (internalController.signal.aborted) return;

      const result = await deps.provider.translateBatch(
        chunk.map((item) => item.text),
        {
          targetLang: deps.targetLang,
          sourceLang: deps.sourceLang,
          ...(glossary !== undefined ? { glossary } : {}),
          signal: internalController.signal,
        }
      );

      if (internalController.signal.aborted) return;

      const needsBisect =
        result.status === 'bisect' ||
        result.translations.length !== chunk.length ||
        chunk.some((item, idx) => !verifyItem(result.translations[idx], item));

      if (needsBisect) {
        if (chunk.length > 1) {
          const mid = Math.floor(chunk.length / 2);
          await processChunk(chunk.slice(0, mid), 0);
          if (internalController.signal.aborted) return;
          await processChunk(chunk.slice(mid), 0);
          return;
        }

        if (singleRetryAttempt === 0) {
          await processChunk(chunk, 1);
          return;
        }

        if (internalController.signal.aborted) return;
        const item = chunk[0];
        onResolved(item, item.text, true);
        return;
      }

      if (internalController.signal.aborted) return;
      for (let i = 0; i < chunk.length; i++) {
        const item = chunk[i];
        const translated = result.translations[i];
        deps.cache.set(item.text, translated);
        onResolved(item, translated, false);
      }
      deps.cache.scheduleFlush();
    };

    const runWorker = async (): Promise<void> => {
      let isFirstChunk = true;
      while (!internalController.signal.aborted) {
        const idx = nextChunkIndex;
        if (idx >= chunks.length) break;
        nextChunkIndex += 1;

        try {
          if (!isFirstChunk && interChunkDelayMs > 0) {
            await sleepFn(interChunkDelayMs, internalController.signal);
            if (internalController.signal.aborted) return;
          }
          isFirstChunk = false;
          await processChunk(chunks[idx], 0);
        } catch (err) {
          if (err instanceof ProviderError && !err.retryable) {
            fatalError ??= err;
            internalController.abort(err);
            return;
          }
          if (!internalController.signal.aborted) {
            fatalError ??= err;
            internalController.abort(err);
          }
          return;
        }
      }
    };

    const workerCount = Math.min(deps.concurrency, chunks.length);
    const workers = Array.from({ length: workerCount }, () => runWorker());
    const settled = await Promise.allSettled(workers);

    if (fatalError !== undefined) {
      throw fatalError;
    }
    if (deps.signal?.aborted) {
      throw deps.signal.reason instanceof Error
        ? deps.signal.reason
        : new DOMException('Aborted', 'AbortError');
    }
    const unexpected = settled.find(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    if (unexpected) {
      throw unexpected.reason;
    }
  };

  try {
    // Pass 1 (optional): resolve glossary terms once for glossary-capable LLM providers
    let activeGlossary: Readonly<Record<string, string>> | undefined = undefined;
    const freshlyTranslatedInPass1 = new Map<string, string>();
    const pass1Warnings = new Set<string>();

    if (
      deps.provider.supportsGlossary === true &&
      deps.glossaryItems !== undefined &&
      deps.glossaryItems.length > 0
    ) {
      const uniqueGlossary = Array.from(deduplicateItems(deps.glossaryItems).values());
      const glossaryTranslations = new Map<string, string>();
      const glossaryMisses: PipelineTranslationItem[] = [];

      for (const item of uniqueGlossary) {
        const cached = deps.cache.get(item.text);
        if (cached !== undefined && verifyItem(cached, item)) {
          glossaryTranslations.set(item.text, cached);
        } else {
          glossaryMisses.push(item);
        }
      }

      if (glossaryMisses.length > 0) {
        await executeBatches(glossaryMisses, undefined, (item, translated, isWarning) => {
          if (isWarning) {
            pass1Warnings.add(item.text);
            if (uniqueItems.has(item.text)) {
              completedCount += 1;
              warningsCount += 1;
            }
          } else {
            glossaryTranslations.set(item.text, translated);
            freshlyTranslatedInPass1.set(item.text, translated);
            if (uniqueItems.has(item.text)) {
              completedCount += 1;
            }
          }
          emitProgress();
        });
      }

      activeGlossary = buildGlossaryMap(uniqueGlossary, glossaryTranslations);
    }

    // Pass 2: resolve all game items with verified glossary map injected
    for (const item of uniqueItems.values()) {
      const fromPass1 = freshlyTranslatedInPass1.get(item.text);
      if (fromPass1 !== undefined) {
        translations.set(item.text, fromPass1);
        continue;
      }
      if (pass1Warnings.has(item.text)) {
        translations.set(item.text, item.text);
        continue;
      }
      const cached = deps.cache.get(item.text);
      if (cached !== undefined && verifyItem(cached, item)) {
        translations.set(item.text, cached);
        cachedCount += 1;
      } else {
        misses.push(item);
      }
    }

    if (cachedCount > 0) {
      emitProgress();
    }

    if (misses.length > 0) {
      await executeBatches(misses, activeGlossary, (item, translated, isWarning) => {
        translations.set(item.text, translated);
        completedCount += 1;
        if (isWarning) {
          warningsCount += 1;
        }
        emitProgress();
      });
    }
  } finally {
    deps.signal?.removeEventListener('abort', onCallerAbort);
  }

  return {
    translations,
    stats: {
      total,
      completed: completedCount,
      cached: cachedCount,
      warnings: warningsCount,
    },
  };
}
