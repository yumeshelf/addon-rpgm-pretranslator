import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ClearCacheCommand, RestoreCommand, TranslateCommand } from './cli-args.js';
import type { ProgressCallback } from './progress.js';
import { extractFromGameJson } from './rpgm/extractor.js';
import { captureWireMetadata, detectLayout } from './rpgm/layout.js';
import { patchGameJson } from './rpgm/patcher.js';
import { sha256Hex, writeFileAtomic } from './storage/atomic-fs.js';
import {
  BackupIntegrityError,
  ensureBackup,
  restoreBackup,
  type ReadFileBufferFn,
} from './storage/backup-store.js';
import {
  clearCache,
  TranslationCache,
  type TranslationCacheKeyInput,
} from './storage/translation-cache.js';
import {
  runTranslationPipeline,
  type PipelineTranslationItem,
  type TranslationPipelineResult,
} from './translate/pipeline.js';
import { DeepLProvider } from './translate/providers/deepl.js';
import { GoogleGtxProvider } from './translate/providers/google-gtx.js';
import {
  OPENAI_PROMPT_VERSION,
  OpenAICompatibleProvider,
} from './translate/providers/openai-compatible.js';
import type { TranslationProvider } from './translate/types.js';
import { assertContainedPath } from './utils/path-safety.js';
import { createSecretRedactor } from './utils/secret-redactor.js';

export interface ActionDeps {
  readonly progress: ProgressCallback;
  readonly signal?: AbortSignal;
}

export interface TranslateActionDeps extends ActionDeps {
  readonly warnFn?: (message: string) => void;
  readonly cacheWriteAtomicFn?: typeof writeFileAtomic;
  readonly readFileFn?: ReadFileBufferFn;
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

function createProviderAndCacheKey(
  command: TranslateCommand,
  redact: (text: string) => string
): {
  readonly provider: TranslationProvider;
  readonly keyInput: TranslationCacheKeyInput;
} {
  const cfg = command.providerConfig;
  if (cfg.provider === 'openai') {
    const provider = new OpenAICompatibleProvider({
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: cfg.apiKey,
      redact,
    });
    return {
      provider,
      keyInput: {
        provider: 'openai',
        normalizedBaseUrl: cfg.baseUrl,
        modelId: cfg.model,
        promptVersion: OPENAI_PROMPT_VERSION,
      },
    };
  }
  if (cfg.provider === 'deepl') {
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
  return {
    provider: new GoogleGtxProvider({ redact }),
    keyInput: { provider: 'google-gtx' },
  };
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

  const secrets: string[] = [];
  if (command.providerConfig.provider === 'openai' && command.providerConfig.apiKey) {
    secrets.push(command.providerConfig.apiKey);
  } else if (command.providerConfig.provider === 'deepl') {
    secrets.push(command.providerConfig.apiKey);
  }

  const redact = createSecretRedactor({
    secrets,
    sensitivePaths: [os.homedir(), command.gameDir, command.addonDataDir],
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
  const { provider, keyInput } = createProviderAndCacheKey(command, redact);

  deps.progress({ percent: 0, step: 'Detecting RPG Maker layout' });
  const detected = await detectLayout(command.gameDir);
  deps.signal?.throwIfAborted();

  deps.progress({ percent: 2, step: 'Verifying immutable backup snapshot' });
  const backup = await ensureBackup(
    command.addonDataDir,
    command.gameDir,
    detected.layout,
    detected.files,
    deps.signal
  );

  const snapshotFiles = Object.keys(backup.manifest.files);

  // Phase 1: Streaming read & extract from verified backup snapshot (O(maxSingleFileBytes))
  const pipelineItems: PipelineTranslationItem[] = [];
  for (const relPath of snapshotFiles) {
    deps.signal?.throwIfAborted();
    const srcPath = await assertContainedPath(
      backup.backupFilesDir,
      path.join(backup.backupFilesDir, relPath)
    );
    const raw = await readFileFn(srcPath, { signal: deps.signal });
    const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    const parsed = parseSnapshotJson(relPath, raw, hasBom);
    const units = extractFromGameJson(relPath, parsed);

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
    step: `Extracted ${pipelineItems.length} text units from ${snapshotFiles.length} files`,
  });

  // Phase 2 & Phase 3 with unconditional cache.waitForIdle() durability drain
  const cache = new TranslationCache({
    addonDataDir: command.addonDataDir,
    gameDir: command.gameDir,
    targetLang: command.targetLang,
    keyInput,
    writeAtomicFn: deps.cacheWriteAtomicFn,
    warnFn: emitWarning,
  });

  let primaryError: unknown = undefined;
  let writtenFiles = 0;
  let finalStats: TranslationPipelineResult['stats'] = {
    total: 0,
    completed: 0,
    cached: 0,
    warnings: 0,
  };

  try {
    await cache.load();
    deps.signal?.throwIfAborted();

    const pipelineResult = await runTranslationPipeline(pipelineItems, {
      provider,
      cache,
      targetLang: command.targetLang,
      concurrency: command.concurrency,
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

    // Phase 3: Re-anchored integrity verification, patch, and atomic write
    const safeBackupFilesDir = await assertContainedPath(
      command.addonDataDir,
      backup.backupFilesDir
    );
    const safeGameDataDir = await assertContainedPath(
      command.gameDir,
      path.join(command.gameDir, backup.manifest.layout)
    );

    for (let i = 0; i < snapshotFiles.length; i++) {
      const relPath = snapshotFiles[i];
      deps.signal?.throwIfAborted();

      const srcPath = await assertContainedPath(
        safeBackupFilesDir,
        path.join(safeBackupFilesDir, relPath)
      );
      const destPath = await assertContainedPath(
        safeGameDataDir,
        path.join(safeGameDataDir, relPath)
      );

      const raw = await readFileFn(srcPath, { signal: deps.signal });
      const entry = backup.manifest.files[relPath];
      if (!entry || raw.length !== entry.size || sha256Hex(raw) !== entry.sha256) {
        throw new BackupIntegrityError(
          `Backup snapshot integrity mismatch during Phase 3 patch for "${relPath}"`
        );
      }

      const wire = captureWireMetadata(raw);
      const parsed = parseSnapshotJson(relPath, raw, wire.hasBom);
      const units = extractFromGameJson(relPath, parsed);
      const patched = patchGameJson(
        parsed,
        units,
        pipelineResult.translations,
        wire,
        command.maxLineWidth
      );

      const outputBuffer = patched.changed ? patched.buffer : raw;
      if (patched.changed || backup.status === 'existing') {
        await writeFileAtomic(destPath, outputBuffer, { signal: deps.signal });
        writtenFiles += 1;
      }

      const phase3Percent =
        85 + Math.floor(((i + 1) / Math.max(1, snapshotFiles.length)) * 14);
      deps.progress({
        percent: phase3Percent,
        step: `Patched ${i + 1}/${snapshotFiles.length} files`,
      });
    }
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

/**
 * Restores byte-identical original RPG Maker data files from the verified backup snapshot.
 */
export async function runRestoreAction(
  command: RestoreCommand,
  deps: ActionDeps
): Promise<void> {
  deps.signal?.throwIfAborted();
  deps.progress({ percent: 0, step: 'Restoring original RPG Maker files from backup' });
  const result = await restoreBackup(command.addonDataDir, command.gameDir, deps.signal);
  deps.progress({
    percent: 100,
    step: `Restored ${result.restoredFiles} original files (${result.layout})`,
  });
}

/**
 * Clears cached translations for either the specified game or all games.
 */
export async function runClearCacheAction(
  command: ClearCacheCommand,
  deps: ActionDeps
): Promise<void> {
  deps.signal?.throwIfAborted();
  deps.progress({ percent: 0, step: `Clearing translation cache (${command.scope})` });
  if (command.scope === 'this-game') {
    await clearCache(command.addonDataDir, {
      scope: 'this-game',
      gameDir: command.gameDir,
      signal: deps.signal,
    });
  } else {
    await clearCache(command.addonDataDir, {
      scope: 'all',
      signal: deps.signal,
    });
  }
  deps.progress({
    percent: 100,
    step: `Cleared translation cache (${command.scope})`,
  });
}
