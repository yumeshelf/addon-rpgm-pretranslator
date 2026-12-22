import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { collectProviderSecrets, type TranslateCommand } from './cli-args.js';
import type { ProgressCallback } from './progress.js';
import { extractFromGameJson } from './rpgm/extractor.js';
import { GlossaryCollector } from './rpgm/glossary.js';
import { captureWireMetadata, detectLayout } from './rpgm/layout.js';
import { patchGameJson } from './rpgm/patcher.js';
import { loadMppChoiceHelpCommands } from './rpgm/plugins-config.js';
import { sha256Hex, writeFileAtomic } from './storage/atomic-fs.js';
import {
  BERGAMOT_MODEL_MANIFEST,
  computeBergamotModelDigest,
  normalizeLangPrimarySubtag,
  planBergamotRoute,
  type BergamotModelManifestEntry,
} from './storage/bergamot-manifest.js';
import { resolveBergamotModelDirs } from './storage/bergamot-models.js';
import { migrateLegacyV1BackupIfPresent } from './storage/legacy-v1-migration.js';
import {
  buildSidecarDescriptor,
  stageAndPromoteSidecarDir,
} from './storage/sidecar-store.js';
import {
  TranslationCache,
  type TranslationCacheKeyInput,
} from './storage/translation-cache.js';
import {
  runTranslationPipeline,
  type PipelineTranslationItem,
  type TranslationPipelineResult,
} from './translate/pipeline.js';
import {
  createBergamotProvider,
  type BergamotRuntimeFactory,
} from './translate/providers/bergamot.js';
import { DeepLProvider } from './translate/providers/deepl.js';
import { GoogleGtxProvider } from './translate/providers/google-gtx.js';
import { GoogleV2Provider } from './translate/providers/google-v2.js';
import { OllamaProvider } from './translate/providers/ollama.js';
import {
  OPENAI_PROMPT_VERSION,
  OpenAICompatibleProvider,
} from './translate/providers/openai-compatible.js';
import { ProviderError, type TranslationProvider } from './translate/types.js';
import { assertContainedPath, computeGameHash, isEnoent } from './utils/path-safety.js';
import { createSecretRedactor } from './utils/secret-redactor.js';

export type ReadFileBufferFn = (
  filePath: string,
  options?: { readonly signal?: AbortSignal }
) => Promise<Buffer>;

export interface ActionDeps {
  readonly progress: ProgressCallback;
  readonly signal?: AbortSignal;
}

export interface TranslateActionDeps extends ActionDeps {
  readonly warnFn?: (message: string) => void;
  readonly cacheWriteAtomicFn?: typeof writeFileAtomic;
  readonly readFileFn?: ReadFileBufferFn;
  readonly lstatFn?: (targetPath: string) => Promise<Stats>;
  /** Internal test DI seams only; never wire to CLI flags or env vars. */
  readonly bergamotCatalog?: readonly BergamotModelManifestEntry[];
  readonly bergamotFetchFn?: typeof fetch;
  readonly bergamotRuntimeFactory?: BergamotRuntimeFactory;
  readonly nowFn?: () => number;
}

function parseSnapshotJson(relPath: string, raw: Buffer, hasBom: boolean): unknown {
  const text = (hasBom ? raw.subarray(3) : raw).toString('utf8');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Failed to parse RPGM JSON file "${relPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
}

async function createProviderAndCacheKey(
  command: TranslateCommand,
  redact: (text: string) => string,
  deps: TranslateActionDeps,
  emitWarning: (msg: string) => void
): Promise<{
  readonly provider: TranslationProvider;
  readonly keyInput: TranslationCacheKeyInput;
  readonly bergamotRouteKey?: string;
}> {
  const cfg = command.providerConfig;
  switch (cfg.provider) {
    case 'openai': {
      const provider = new OpenAICompatibleProvider({
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        apiKey: cfg.apiKey,
        instructions: cfg.instructions,
        redact,
      });
      const promptVersion = cfg.instructions
        ? `${OPENAI_PROMPT_VERSION}:${sha256Hex(cfg.instructions).slice(0, 12)}`
        : OPENAI_PROMPT_VERSION;
      return {
        provider,
        keyInput: {
          provider: 'openai',
          normalizedBaseUrl: cfg.baseUrl,
          modelId: cfg.model,
          promptVersion,
        },
      };
    }
    case 'ollama': {
      const provider = new OllamaProvider({
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        instructions: cfg.instructions,
        redact,
      });
      const promptVersion = cfg.instructions
        ? `${OPENAI_PROMPT_VERSION}:${sha256Hex(cfg.instructions).slice(0, 12)}`
        : OPENAI_PROMPT_VERSION;
      return {
        provider,
        keyInput: {
          provider: 'ollama',
          normalizedBaseUrl: cfg.baseUrl,
          modelId: cfg.model,
          promptVersion,
        },
      };
    }
    case 'bergamot': {
      if (!command.sourceLang || command.sourceLang === 'auto') {
        throw new ProviderError(
          'Source language must be explicitly specified (not "auto") for offline Bergamot NMT',
          'UNSUPPORTED_LANGUAGE_PAIR',
          false
        );
      }
      const src = normalizeLangPrimarySubtag(command.sourceLang);
      const tgt = normalizeLangPrimarySubtag(command.targetLang);
      if (src === tgt) {
        throw new ProviderError(
          `Source and target languages resolve to the same Bergamot language ("${src}"); offline NMT requires distinct source and target languages`,
          'UNSUPPORTED_LANGUAGE_PAIR',
          false
        );
      }

      const catalog = deps.bergamotCatalog ?? BERGAMOT_MODEL_MANIFEST;
      const route = planBergamotRoute(command.sourceLang, command.targetLang, [], catalog);
      if (route.kind === 'noop') {
        throw new ProviderError(
          `Source and target languages resolve to the same Bergamot language ("${src}"); offline NMT requires distinct source and target languages`,
          'UNSUPPORTED_LANGUAGE_PAIR',
          false
        );
      }
      if (route.kind === 'unsupported') {
        throw new ProviderError(
          `Unsupported Bergamot language pair: "${command.sourceLang}" -> "${command.targetLang}"`,
          'UNSUPPORTED_LANGUAGE_PAIR',
          false
        );
      }
      const requiredPairs = route.kind === 'missing' ? route.requiredPairs : route.pairs;

      const resolvedPairs = await resolveBergamotModelDirs({
        pairIds: requiredPairs,
        addonDataDir: command.addonDataDir,
        sharedModelsDir: command.sharedModelsDir,
        catalog,
        fetchFn: deps.bergamotFetchFn,
        lstatFn: deps.lstatFn,
        warnFn: emitWarning,
        progress: deps.progress,
        signal: deps.signal,
        nowFn: deps.nowFn,
      });

      const routeKey = resolvedPairs.map((item) => item.pairId).join('>');
      const modelDigest = computeBergamotModelDigest(resolvedPairs.map((item) => item.entry));
      const provider = await createBergamotProvider({
        resolvedHops: resolvedPairs.map((item) => ({ pairDir: item.pairDir, entry: item.entry })),
        runtimeFactory: deps.bergamotRuntimeFactory,
        signal: deps.signal,
        lstatFn: deps.lstatFn,
        warnFn: emitWarning,
      });

      return {
        provider,
        keyInput: {
          provider: 'bergamot',
          routeKey,
          modelDigest,
        },
        bergamotRouteKey: routeKey,
      };
    }
    case 'deepl': {
      const provider = new DeepLProvider({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        redact,
      });
      return {
        provider,
        keyInput: { provider: 'deepl' },
      };
    }
    case 'google-gtx':
      return {
        provider: new GoogleGtxProvider({ redact }),
        keyInput: { provider: 'google-gtx' },
      };
    case 'google-v2':
      return {
        provider: new GoogleV2Provider({ redact }),
        keyInput: { provider: 'google-v2' },
      };
    default: {
      const _exhaustive: never = cfg;
      throw new Error(
        `Unhandled provider: ${String((_exhaustive as { provider?: unknown }).provider)}`
      );
    }
  }
}

function defaultWarnStderr(msg: string): void {
  try {
    process.stderr.write(`${msg}\n`);
  } catch {
    // Non-blocking stderr write (ignore EPIPE / broken pipe)
  }
}

/**
 * Translates an RPG Maker MV/MZ game directory in three bounded-memory streaming phases:
 * Phase 1 (backup snapshot extract) -> Phase 2 (deduplicated batch pipeline) -> Phase 3 (re-anchored verify, patch, atomic write).
 */
export async function runTranslateAction(
  command: TranslateCommand,
  deps: TranslateActionDeps
): Promise<void> {
  deps.signal?.throwIfAborted();

  const secrets = collectProviderSecrets(command.providerConfig);

  const redact = createSecretRedactor({
    secrets,
    sensitivePaths: [
      os.homedir(),
      command.gameDir,
      command.addonDataDir,
      ...(command.sharedModelsDir ? [command.sharedModelsDir] : []),
    ],
  });

  const rawWarnFn = deps.warnFn ?? defaultWarnStderr;
  const emitWarning = (msg: string): void => {
    if (command.verbosity === 'quiet') return;
    try {
      rawWarnFn(redact(msg));
    } catch {
      // Non-blocking warning telemetry
    }
  };

  const readFileFn: ReadFileBufferFn = deps.readFileFn ?? fs.readFile;
  const lstatFn = deps.lstatFn ?? fs.lstat;

  deps.progress({ percent: 0, step: 'Detecting RPG Maker layout' });
  let detected = await detectLayout(command.gameDir, { lstatFn: deps.lstatFn });
  deps.signal?.throwIfAborted();

  deps.progress({ percent: 2, step: 'Checking for legacy v1 backup' });
  let addonDataDirExists = true;
  try {
    const addonDataDirStats = await lstatFn(command.addonDataDir);
    if (addonDataDirStats.isSymbolicLink() || !addonDataDirStats.isDirectory()) {
      throw new Error('addonDataDir must be a regular directory (not a symlink or file)');
    }
  } catch (err) {
    if (isEnoent(err)) {
      addonDataDirExists = false;
    } else {
      throw err;
    }
  }

  const previousLayout = detected.layout;
  if (addonDataDirExists) {
    const gameHash = computeGameHash(command.gameDir);
    const migration = await migrateLegacyV1BackupIfPresent({
      gameDir: command.gameDir,
      addonDataDir: command.addonDataDir,
      gameHash,
      detectedLayout: detected.layout,
      progress: deps.progress,
      warnFn: emitWarning,
      signal: deps.signal,
      lstatFn: deps.lstatFn,
    });
    if (migration.migrated) {
      detected = await detectLayout(command.gameDir, { lstatFn: deps.lstatFn });
      deps.signal?.throwIfAborted();
      if (detected.layout !== previousLayout) {
        throw new Error(
          `RPG Maker layout changed unexpectedly after legacy backup restore (${previousLayout} -> ${detected.layout})`
        );
      }
    }
  }

  const { provider, keyInput, bergamotRouteKey } = await createProviderAndCacheKey(
    command,
    redact,
    deps,
    emitWarning
  );

  let primaryError: unknown = undefined;
  let writtenFiles = 0;
  let finalStats: TranslationPipelineResult['stats'] = {
    total: 0,
    completed: 0,
    cached: 0,
    warnings: 0,
  };

  try {
    const safeGameDataDir = detected.dataDir;
    const sourceFiles = detected.files;
    const choiceHelpCommands = await loadMppChoiceHelpCommands(command.gameDir, detected.layout, {
      lstatFn: deps.lstatFn,
      warnFn: emitWarning,
    });

    // Phase 1: Streaming read & extract from pristine game data directory (O(maxSingleFileBytes))
    const pipelineItems: PipelineTranslationItem[] = [];
    const glossaryCollector =
      provider.supportsGlossary === true ? new GlossaryCollector() : null;
    for (const relPath of sourceFiles) {
      deps.signal?.throwIfAborted();
      const candidateSrcPath = path.join(safeGameDataDir, relPath);
      await assertContainedPath(command.gameDir, candidateSrcPath, { lstatFn: deps.lstatFn });
      const srcStats = await lstatFn(candidateSrcPath);
      if (srcStats.isSymbolicLink() || !srcStats.isFile()) {
        throw new Error(`Refusing to read non-regular or symlinked RPGM data file "${relPath}"`);
      }
      const raw = await readFileFn(candidateSrcPath, { signal: deps.signal });
      const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
      const parsed = parseSnapshotJson(relPath, raw, hasBom);
      const units = extractFromGameJson(relPath, parsed, { choiceHelpCommands });
      glossaryCollector?.add(relPath, units);

      for (const unit of units) {
        const isChoice = unit.kind === 'event-choice';
        if (unit.shield.bodyTranslatable) {
          pipelineItems.push({
            text: unit.shield.body.shielded,
            expectedTokenCount: unit.shield.body.tokens.length,
            expectedSpeakerCount: unit.shield.speakers.length,
            isChoice,
          });
        }
        for (const sp of unit.shield.speakers) {
          pipelineItems.push({
            text: sp.inner.shielded,
            expectedTokenCount: sp.inner.tokens.length,
            expectedSpeakerCount: 0,
            isChoice,
            isSpeaker: true,
          });
        }
      }
    }

    deps.progress({
      percent: 10,
      step: `Extracted ${pipelineItems.length} text units from ${sourceFiles.length} files`,
    });

    // Phase 2 & Phase 3 with unconditional cache.waitForIdle() durability drain
    const cache = new TranslationCache({
      addonDataDir: command.addonDataDir,
      gameDir: command.gameDir,
      targetLang: command.targetLang,
      sourceLang: command.sourceLang,
      keyInput,
      writeAtomicFn: deps.cacheWriteAtomicFn,
      warnFn: emitWarning,
    });

    try {
      await cache.load();
      deps.signal?.throwIfAborted();

      const pipelineResult = await runTranslationPipeline(pipelineItems, {
        provider,
        cache,
        targetLang: command.targetLang,
        sourceLang: command.sourceLang,
        concurrency: command.concurrency,
        ...(glossaryCollector !== null ? { glossaryItems: glossaryCollector.build() } : {}),
        signal: deps.signal,
        onProgress: (stats) => {
          const fraction =
            stats.total === 0 ? 1 : (stats.cached + stats.completed) / stats.total;
          const percent = 10 + Math.floor(fraction * 75);
          deps.progress({
            percent,
            step: `Translating (${stats.cached + stats.completed}/${stats.total})`,
          });
        },
      });

      finalStats = pipelineResult.stats;

      // Phase 3: Non-destructive sidecar staging, patch, descriptor write, and atomic promotion
      deps.progress({ percent: 85, step: 'Staging sidecar translation directory' });

      let modelName: string | undefined;
      switch (command.providerConfig.provider) {
        case 'openai':
        case 'ollama':
          modelName = command.providerConfig.model;
          break;
        case 'bergamot':
          modelName = bergamotRouteKey;
          break;
        case 'google-gtx':
        case 'google-v2':
        case 'deepl':
          modelName = undefined;
          break;
        default: {
          const _exhaustive: never = command.providerConfig;
          throw new Error(
            `Unhandled provider: ${String((_exhaustive as { provider?: unknown }).provider)}`
          );
        }
      }
      const labelSuffix =
        modelName !== undefined
          ? `${command.providerConfig.provider} / ${modelName}`
          : command.providerConfig.provider;
      const descriptor = buildSidecarDescriptor({
        label: `${command.targetLang} (${labelSuffix})`,
        swapTarget: detected.layout,
        targetLang: command.targetLang,
        sourceLang: command.sourceLang ?? 'auto',
        provider: command.providerConfig.provider,
        model: modelName,
        createdAt: new Date().toISOString(),
        redact,
      });

      const promotionResult = await stageAndPromoteSidecarDir({
        gameDir: command.gameDir,
        layout: detected.layout,
        sourceDataDir: safeGameDataDir,
        targetLang: command.targetLang,
        descriptor,
        signal: deps.signal,
        lstatFn: deps.lstatFn,
        warnFn: emitWarning,
        populateWhitelisted: async (stagingDir) => {
          let count = 0;
          for (let i = 0; i < sourceFiles.length; i++) {
            const relPath = sourceFiles[i];
            deps.signal?.throwIfAborted();

            const candidateSrcPath = path.join(safeGameDataDir, relPath);
            await assertContainedPath(command.gameDir, candidateSrcPath, { lstatFn: deps.lstatFn });
            const srcStats = await lstatFn(candidateSrcPath);
            if (srcStats.isSymbolicLink() || !srcStats.isFile()) {
              throw new Error(
                `Refusing to read non-regular or symlinked RPGM data file "${relPath}"`
              );
            }

            const destPath = await assertContainedPath(stagingDir, path.join(stagingDir, relPath));
            const raw = await readFileFn(candidateSrcPath, { signal: deps.signal });

            const wire = captureWireMetadata(raw);
            const parsed = parseSnapshotJson(relPath, raw, wire.hasBom);
            const units = extractFromGameJson(relPath, parsed, { choiceHelpCommands });
            const patched = patchGameJson(
              parsed,
              units,
              pipelineResult.translations,
              wire,
              command.maxLineWidth
            );

            const outputBuffer = patched.changed ? patched.buffer : raw;
            await writeFileAtomic(destPath, outputBuffer, { signal: deps.signal });
            count += 1;

            const phase3Percent =
              85 + Math.floor(((i + 1) / Math.max(1, sourceFiles.length)) * 14);
            deps.progress({
              percent: phase3Percent,
              step: `Patched ${i + 1}/${sourceFiles.length} files`,
            });
          }
          return count;
        },
      });
      writtenFiles = promotionResult.writtenFiles;
    } catch (err) {
      primaryError = err;
      throw err;
    } finally {
      if (primaryError !== undefined) {
        try {
          await cache.waitForIdle();
        } catch (secondaryErr) {
          const detail =
            secondaryErr instanceof Error ? secondaryErr.message : String(secondaryErr);
          emitWarning(`Warning: failed to flush translation cache during teardown: ${detail}`);
        }
      } else {
        await cache.waitForIdle();
      }
    }
  } catch (err) {
    primaryError ??= err;
    throw err;
  } finally {
    if (primaryError !== undefined) {
      try {
        provider.dispose?.();
      } catch (disposeErr) {
        const detail =
          disposeErr instanceof Error ? disposeErr.message : String(disposeErr);
        emitWarning(`Warning: failed to dispose translation provider during teardown: ${detail}`);
      }
    } else {
      provider.dispose?.();
    }
  }

  // Strictly after cache.waitForIdle() succeeds, emit terminal 100% summary
  deps.progress({
    percent: 100,
    step: `Completed: ${writtenFiles} files (${finalStats.completed} translated, ${finalStats.cached} cached, ${finalStats.warnings} fallback warnings)`,
  });

  if (finalStats.warnings > 0) {
    emitWarning(
      `Completed with ${finalStats.warnings} fallback warning(s); original shielded text was preserved for unverified items.`
    );
  }
}
