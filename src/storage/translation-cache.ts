import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { normalizeSourceLang, sanitizeTargetLangSegment } from '../utils/lang.js';
import { assertContainedPath, computeGameHash } from '../utils/path-safety.js';
import { FORBIDDEN_KEYS } from '../utils/validation.js';
import { sha256Hex, writeFileAtomic } from './atomic-fs.js';
import { SHA256_HEX_REGEX } from './bergamot-manifest.js';

export type TranslationCacheKeyInput =
  | {
      readonly provider: 'openai' | 'ollama';
      readonly normalizedBaseUrl: string;
      readonly modelId: string;
      readonly promptVersion: string;
    }
  | {
      readonly provider: 'bergamot';
      readonly routeKey: string;
      readonly modelDigest: string;
    }
  | { readonly provider: 'google-gtx' | 'google-v2' | 'deepl' };

export interface TranslationCacheOptions {
  readonly addonDataDir: string;
  readonly gameDir: string;
  readonly targetLang: string;
  readonly sourceLang?: string;
  readonly keyInput: TranslationCacheKeyInput;
  readonly writeAtomicFn?: typeof writeFileAtomic;
  readonly flushMinIntervalMs?: number;
  readonly flushMinDirtyEntries?: number;
  readonly nowFn?: () => number;
  readonly warnFn?: (message: string) => void;
}

export type ClearCacheOptions =
  | { readonly scope: 'this-game'; readonly gameDir: string; readonly signal?: AbortSignal }
  | { readonly scope: 'all'; readonly signal?: AbortSignal };

const DEFAULT_FLUSH_MIN_INTERVAL_MS = 10_000;
const DEFAULT_FLUSH_MIN_DIRTY_ENTRIES = 250;

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Computes a deterministic cache model hash for the selected translation provider.
 */
export function computeModelHash(input: TranslationCacheKeyInput): string {
  switch (input.provider) {
    case 'openai':
    case 'ollama':
      return sha256Hex(`${input.normalizedBaseUrl}|${input.modelId}|${input.promptVersion}`).slice(
        0,
        12
      );
    case 'bergamot':
      if (!input.routeKey || input.routeKey.trim().length === 0) {
        throw new RangeError('bergamot cache key requires a non-empty routeKey');
      }
      if (!SHA256_HEX_REGEX.test(input.modelDigest)) {
        throw new RangeError(
          'bergamot cache key requires a lowercase 64-hex SHA-256 modelDigest'
        );
      }
      return sha256Hex(`${input.routeKey}|${input.modelDigest}`).slice(0, 12);
    case 'google-gtx':
    case 'google-v2':
    case 'deepl':
      return 'default';
    default: {
      const _exhaustive: never = input;
      throw new Error(
        `Unhandled provider in computeModelHash: ${String((_exhaustive as { provider?: unknown }).provider)}`
      );
    }
  }
}

export class TranslationCache {
  readonly cachePath: string;

  private readonly addonDataDir: string;
  private readonly writeAtomicFn: typeof writeFileAtomic;
  private readonly flushMinIntervalMs: number;
  private readonly flushMinDirtyEntries: number;
  private readonly nowFn: () => number;
  private readonly warnFn?: (message: string) => void;

  private readonly entries = new Map<string, string>();
  private dirty = false;
  private dirtyEntriesSinceFlush = 0;
  private lastFlushCompletedAt: number;
  private inFlightFlush: Promise<void> | null = null;

  constructor(options: TranslationCacheOptions) {
    const safeTargetLang = sanitizeTargetLangSegment(options.targetLang);
    const safeSourceLang = normalizeSourceLang(options.sourceLang);

    const flushMinIntervalMs = options.flushMinIntervalMs ?? DEFAULT_FLUSH_MIN_INTERVAL_MS;
    if (!Number.isFinite(flushMinIntervalMs) || flushMinIntervalMs < 0) {
      throw new RangeError(
        `flushMinIntervalMs must be a finite number >= 0 (got ${String(flushMinIntervalMs)})`
      );
    }

    const flushMinDirtyEntries =
      options.flushMinDirtyEntries ?? DEFAULT_FLUSH_MIN_DIRTY_ENTRIES;
    if (!Number.isInteger(flushMinDirtyEntries) || flushMinDirtyEntries < 1) {
      throw new RangeError(
        `flushMinDirtyEntries must be a finite integer >= 1 (got ${String(flushMinDirtyEntries)})`
      );
    }

    this.addonDataDir = options.addonDataDir;
    this.writeAtomicFn = options.writeAtomicFn ?? writeFileAtomic;
    this.flushMinIntervalMs = flushMinIntervalMs;
    this.flushMinDirtyEntries = flushMinDirtyEntries;
    this.nowFn = options.nowFn ?? (() => performance.now());
    this.warnFn = options.warnFn;

    const gameHash = computeGameHash(options.gameDir);
    const modelHash = computeModelHash(options.keyInput);
    const fileName =
      safeSourceLang === 'auto'
        ? `${options.keyInput.provider}-${modelHash}-${safeTargetLang}.json`
        : `${options.keyInput.provider}-${modelHash}-${safeTargetLang}.src-${safeSourceLang}.json`;
    this.cachePath = path.join(this.addonDataDir, 'cache', gameHash, fileName);

    this.lastFlushCompletedAt = this.nowFn();
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): string | undefined {
    return this.entries.get(key);
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  set(key: string, value: string): void {
    if (FORBIDDEN_KEYS.has(key)) {
      return;
    }
    this.entries.set(key, value);
    this.dirty = true;
    this.dirtyEntriesSinceFlush += 1;
  }

  async load(): Promise<void> {
    // Stage 1: Containment and file read (propagates containment and non-ENOENT I/O errors)
    try {
      await fs.stat(this.addonDataDir);
    } catch (err) {
      if (isEnoent(err)) {
        this.lastFlushCompletedAt = this.nowFn();
        return;
      }
      throw err;
    }

    const safeCachePath = await assertContainedPath(this.addonDataDir, this.cachePath);

    let rawText: string;
    try {
      rawText = await fs.readFile(safeCachePath, 'utf8');
    } catch (err) {
      if (isEnoent(err)) {
        this.lastFlushCompletedAt = this.nowFn();
        return;
      }
      throw err;
    }

    // Stage 2: JSON parse and envelope validation (quarantines corrupt files on failure)
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      await this.quarantineCorruptFile(safeCachePath, 'JSON parse error');
      return;
    }

    if (!isPlainObject(parsed) || parsed['schemaVersion'] !== 1 || !isPlainObject(parsed['entries'])) {
      await this.quarantineCorruptFile(safeCachePath, 'invalid cache envelope');
      return;
    }

    const rawEntries = parsed['entries'];
    const loaded = new Map<string, string>();
    for (const key of Object.keys(rawEntries)) {
      if (FORBIDDEN_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(rawEntries, key)) {
        continue;
      }
      const value = rawEntries[key];
      if (typeof value !== 'string') {
        await this.quarantineCorruptFile(safeCachePath, 'invalid cache envelope');
        return;
      }
      loaded.set(key, value);
    }

    this.entries.clear();
    for (const [k, v] of loaded) {
      this.entries.set(k, v);
    }
    this.dirty = false;
    this.dirtyEntriesSinceFlush = 0;
    this.lastFlushCompletedAt = this.nowFn();
  }

  private async quarantineCorruptFile(
    safeCachePath: string,
    failureKind: 'JSON parse error' | 'invalid cache envelope'
  ): Promise<void> {
    const timestamp = Date.now();
    const safeQuarantinePath = await assertContainedPath(
      this.addonDataDir,
      `${safeCachePath}.corrupt.${timestamp}.bak`
    );
    await fs.rename(safeCachePath, safeQuarantinePath);

    try {
      this.warnFn?.(
        `Quarantined corrupt translation cache ${path.basename(safeCachePath)} (${failureKind})`
      );
    } catch {
      // Non-blocking telemetry
    }

    this.entries.clear();
    this.dirty = false;
    this.dirtyEntriesSinceFlush = 0;
    this.lastFlushCompletedAt = this.nowFn();
  }

  private writeSingleSnapshot(): Promise<void> {
    if (this.inFlightFlush) return this.inFlightFlush;
    if (!this.dirty) return Promise.resolve();

    const run = (async () => {
      const flushedCount = this.dirtyEntriesSinceFlush;
      this.dirtyEntriesSinceFlush = 0;
      this.dirty = false;
      try {
        await fs.mkdir(this.addonDataDir, { recursive: true });
        const safeCachePath = await assertContainedPath(this.addonDataDir, this.cachePath);
        await fs.mkdir(path.dirname(safeCachePath), { recursive: true });
        const entries = Object.create(null) as Record<string, string>;
        for (const [k, v] of this.entries) {
          if (FORBIDDEN_KEYS.has(k)) continue;
          entries[k] = v;
        }
        await this.writeAtomicFn(
          safeCachePath,
          JSON.stringify({ schemaVersion: 1, entries })
        );
        this.lastFlushCompletedAt = this.nowFn();
      } catch (err) {
        this.dirty = true;
        this.dirtyEntriesSinceFlush += flushedCount;
        throw err;
      }
    })().finally(() => {
      if (this.inFlightFlush === run) {
        this.inFlightFlush = null;
      }
    });

    this.inFlightFlush = run;
    return run;
  }

  async flush(): Promise<void> {
    while (this.inFlightFlush || this.dirty) {
      await (this.inFlightFlush ?? this.writeSingleSnapshot());
    }
  }

  scheduleFlush(): void {
    if (!this.dirty || this.inFlightFlush) return;
    const elapsed = this.nowFn() - this.lastFlushCompletedAt;
    if (
      this.dirtyEntriesSinceFlush >= this.flushMinDirtyEntries ||
      elapsed >= this.flushMinIntervalMs
    ) {
      void this.writeSingleSnapshot().catch(() => {});
    }
  }

  async waitForIdle(): Promise<void> {
    await this.flush();
  }
}

/**
 * Deletes cached translations for either a single game (`scope: 'this-game'`)
 * or all games (`scope: 'all'`) inside `addonDataDir`.
 */
export async function clearCache(
  addonDataDir: string,
  options: ClearCacheOptions
): Promise<void> {
  options.signal?.throwIfAborted();
  try {
    await fs.stat(addonDataDir);
  } catch (err) {
    if (isEnoent(err)) return;
    throw err;
  }
  const rawTarget =
    options.scope === 'this-game'
      ? path.join(addonDataDir, 'cache', computeGameHash(options.gameDir))
      : path.join(addonDataDir, 'cache');
  const safeTarget = await assertContainedPath(addonDataDir, rawTarget);
  options.signal?.throwIfAborted();
  await fs.rm(safeTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
