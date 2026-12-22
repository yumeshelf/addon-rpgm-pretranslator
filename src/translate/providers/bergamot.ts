import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as vm from 'node:vm';
import * as zlib from 'node:zlib';
import { readBoundedFromHandle } from '../../storage/atomic-fs.js';
import {
  assertSafeArtifactFilename,
  type BergamotArtifactSpec,
  type BergamotModelManifestEntry,
} from '../../storage/bergamot-manifest.js';
import { assertContainedPath, type LstatFn } from '../../utils/path-safety.js';
import {
  ProviderError,
  type ProviderBatchResult,
  type TranslationProvider,
} from '../types.js';

const gunzipAsync = promisify(zlib.gunzip);
const O_RDONLY = fsConstants.O_RDONLY;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

export const MAX_DECOMPRESSED_ARTIFACT_BYTES = 256 * 1024 * 1024;
export const BERGAMOT_MAX_ITEMS_PER_BATCH = 32;
export const BERGAMOT_MAX_CHARS_PER_BATCH = 4_000;

export interface BergamotAlignedMemory {
  getByteArrayView(): Int8Array;
  size(): number;
  delete(): void;
}

export interface BergamotAlignedMemoryList {
  push_back(memory: BergamotAlignedMemory): void;
  size(): number;
  delete(): void;
}

export interface BergamotTranslationModel {
  delete(): void;
}

export interface BergamotVectorString {
  push_back(text: string): void;
  size(): number;
  delete(): void;
}

export interface BergamotResponseOptions {
  readonly alignment: boolean;
  readonly html: boolean;
  readonly qualityScores: boolean;
}

export interface BergamotVectorResponseOptions {
  push_back(options: BergamotResponseOptions): void;
  size(): number;
  delete(): void;
}

export interface BergamotTranslationResponse {
  getTranslatedText(): string;
  delete?(): void;
}

export interface BergamotVectorResponse {
  size(): number;
  get(index: number): BergamotTranslationResponse;
  delete(): void;
}

export interface BergamotBlockingService {
  translate(
    model: BergamotTranslationModel,
    input: BergamotVectorString,
    options: BergamotVectorResponseOptions
  ): BergamotVectorResponse;
  delete?(): void;
}

export interface BergamotWasmModule {
  readonly asm: Record<string, (...args: number[]) => number>;
  readonly AlignedMemory: new (byteLength: number, alignmentSize: number) => BergamotAlignedMemory;
  readonly AlignedMemoryList: new () => BergamotAlignedMemoryList;
  readonly TranslationModel: new (
    configYaml: string,
    modelMemory: BergamotAlignedMemory,
    shortlistMemory: BergamotAlignedMemory | null,
    vocabs: BergamotAlignedMemoryList,
    qualityModel: BergamotAlignedMemory | null
  ) => BergamotTranslationModel;
  readonly BlockingService: new (options: { readonly cacheSize: number }) => BergamotBlockingService;
  readonly VectorString: new () => BergamotVectorString;
  readonly VectorResponseOptions: new () => BergamotVectorResponseOptions;
}

interface BergamotEmscriptenBootstrapModule {
  asm?: Record<string, (...args: number[]) => number>;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    receiveInstance: (instance: WebAssembly.Instance) => void
  ) => WebAssembly.Exports;
  onRuntimeInitialized?: () => void;
  onAbort?: (reason: unknown) => void;
}

export interface BergamotWasmAssetPaths {
  readonly workerScriptPath: string;
  readonly wasmPath: string;
}

export interface InitBergamotWasmRuntimeOptions {
  readonly assetPaths?: BergamotWasmAssetPaths;
}

export type BergamotRuntimeFactory = () => Promise<BergamotWasmModule>;

export interface BergamotLoadedModel {
  translate(texts: readonly string[]): string[];
  dispose(): void;
}

export interface ResolvedBergamotHop {
  readonly pairDir: string;
  readonly entry: BergamotModelManifestEntry;
}

export interface CreateBergamotProviderOptions {
  readonly resolvedHops: readonly ResolvedBergamotHop[];
  readonly runtimeFactory?: BergamotRuntimeFactory;
  readonly signal?: AbortSignal;
  readonly lstatFn?: LstatFn;
  readonly warnFn?: (message: string) => void;
}

const GEMM_FALLBACK_MAP: Readonly<Record<string, string>> = {
  int8_prepare_a: 'int8PrepareAFallback',
  int8_prepare_b: 'int8PrepareBFallback',
  int8_prepare_b_from_transposed: 'int8PrepareBFromTransposedFallback',
  int8_prepare_b_from_quantized_transposed: 'int8PrepareBFromQuantizedTransposedFallback',
  int8_prepare_bias: 'int8PrepareBiasFallback',
  int8_multiply_and_add_bias: 'int8MultiplyAndAddBiasFallback',
  int8_select_columns_of_b: 'int8SelectColumnsOfBFallback',
};

const DEFAULT_MODEL_CONFIG_YAML = [
  'beam-size: 1',
  'normalize: 1.0',
  'word-penalty: 0',
  'cpu-threads: 0',
  'gemm-precision: int8shiftAlphaAll',
  'skip-cost: true',
  'alignment: soft',
  'quiet: true',
  'quiet-translation: true',
  'max-length-break: 128',
  'mini-batch-words: 1024',
  'workspace: 128',
  'max-length-factor: 2.0',
  '',
].join('\n');

// Cache ONLY the compiled/initialized Emscripten module singleton — never a shared BlockingService.
let cachedWasmModulePromise: Promise<BergamotWasmModule> | null = null;

async function validateAndReadRuntimeAsset(
  baseDir: string,
  targetPath: string,
  checkContainment: boolean,
  encoding?: 'utf8'
): Promise<Buffer | string> {
  if (checkContainment) {
    await assertContainedPath(baseDir, targetPath);
  }
  const stats = await fs.lstat(targetPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new ProviderError(
      `Bergamot runtime asset must be a regular file (not a symlink): ${path.basename(targetPath)}`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }
  return encoding ? fs.readFile(targetPath, encoding) : fs.readFile(targetPath);
}

async function loadBergamotWasmModule(
  options?: InitBergamotWasmRuntimeOptions
): Promise<BergamotWasmModule> {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const useDefaultPaths = options?.assetPaths === undefined;
  const workerScriptPath =
    options?.assetPaths?.workerScriptPath ??
    path.join(baseDir, 'bergamot', 'bergamot-translator-worker.js');
  const wasmPath =
    options?.assetPaths?.wasmPath ??
    path.join(baseDir, 'bergamot', 'bergamot-translator-worker.wasm');

  const [scriptSource, wasmBytes] = await Promise.all([
    validateAndReadRuntimeAsset(baseDir, workerScriptPath, useDefaultPaths, 'utf8') as Promise<string>,
    validateAndReadRuntimeAsset(baseDir, wasmPath, useDefaultPaths) as Promise<Buffer>,
  ]);

  return new Promise<BergamotWasmModule>((resolve, reject) => {
    let settled = false;
    const hadPreviousModule = Object.hasOwn(globalThis, 'Module');
    const previousModule = (globalThis as { Module?: unknown }).Module;
    let moduleRestored = false;

    const restoreGlobalModule = (): void => {
      if (moduleRestored) return;
      moduleRestored = true;
      if (hadPreviousModule) {
        (globalThis as { Module?: unknown }).Module = previousModule;
      } else {
        delete (globalThis as { Module?: unknown }).Module;
      }
    };

    const settleResolve = (mod: BergamotWasmModule): void => {
      if (settled) return;
      settled = true;
      restoreGlobalModule();
      resolve(mod);
    };

    const settleReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      restoreGlobalModule();
      reject(err);
    };

    const bootstrapModule: BergamotEmscriptenBootstrapModule = {};
    const fallbackGemm: Record<string, (...args: number[]) => number> = {};
    for (const [importName, exportName] of Object.entries(GEMM_FALLBACK_MAP)) {
      fallbackGemm[importName] = (...args: number[]) => {
        const asmFn = bootstrapModule.asm?.[exportName];
        if (!asmFn) {
          throw new Error(`Missing WASM GEMM fallback symbol: ${exportName}`);
        }
        return asmFn(...args);
      };
    }

    bootstrapModule.instantiateWasm = (imports, receiveInstance) => {
      WebAssembly.instantiate(new Uint8Array(wasmBytes), {
        ...imports,
        wasm_gemm: fallbackGemm,
      })
        .then(({ instance }) => {
          receiveInstance(instance);
        })
        .catch(settleReject);
      return {};
    };

    bootstrapModule.onRuntimeInitialized = () => {
      settleResolve(bootstrapModule as unknown as BergamotWasmModule);
    };

    bootstrapModule.onAbort = (reason: unknown) => {
      settleReject(
        new ProviderError(
          'Bergamot WASM runtime aborted during initialization',
          'MODEL_VERIFICATION_FAILED',
          false,
          undefined,
          { cause: reason }
        )
      );
    };

    (globalThis as { Module?: BergamotEmscriptenBootstrapModule }).Module = bootstrapModule;
    try {
      vm.runInThisContext(scriptSource, { filename: workerScriptPath });
    } catch (err) {
      settleReject(err);
    }
  });
}

/**
 * Lazily initializes and caches the compiled Bergamot WASM module singleton.
 * Clears the cached promise only on failure so retries recover cleanly.
 * Never caches a shared `BlockingService`.
 */
export async function initBergamotWasmRuntime(
  options?: InitBergamotWasmRuntimeOptions
): Promise<BergamotWasmModule> {
  if (!cachedWasmModulePromise) {
    cachedWasmModulePromise = loadBergamotWasmModule(options).catch((err) => {
      cachedWasmModulePromise = null;
      throw err;
    });
  }
  return cachedWasmModulePromise;
}

async function readManifestArtifactBytes(
  modelDir: string,
  pairId: string,
  artifact: BergamotArtifactSpec,
  lstatFn: LstatFn
): Promise<Buffer> {
  try {
    assertSafeArtifactFilename(artifact.filename);
  } catch (err) {
    throw new ProviderError(
      `Unsafe Bergamot artifact filename for ${pairId}: ${artifact.filename}`,
      'MODEL_VERIFICATION_FAILED',
      false,
      undefined,
      { cause: err }
    );
  }

  const targetPath = path.join(modelDir, artifact.filename);
  try {
    await assertContainedPath(modelDir, targetPath, { lstatFn });
  } catch (err) {
    throw new ProviderError(
      `Bergamot artifact failed containment check (${pairId}/${artifact.filename})`,
      'MODEL_VERIFICATION_FAILED',
      false,
      undefined,
      { cause: err }
    );
  }

  let handle: fs.FileHandle | null = null;
  let raw: Buffer;
  try {
    handle = await fs.open(targetPath, O_RDONLY | O_NOFOLLOW);
    const fdStats = await handle.stat();
    if (fdStats.isSymbolicLink() || !fdStats.isFile()) {
      throw new ProviderError(
        `Bergamot artifact must be a regular file (${pairId}/${artifact.filename})`,
        'MODEL_VERIFICATION_FAILED',
        false
      );
    }
    if (fdStats.size !== artifact.bytes) {
      throw new ProviderError(
        `Bergamot artifact size drifted before model load (${pairId}/${artifact.filename}: ${fdStats.size} !== ${artifact.bytes})`,
        'MODEL_VERIFICATION_FAILED',
        false
      );
    }

    raw = await readBoundedFromHandle(handle, artifact.bytes);
    if (raw.byteLength !== artifact.bytes) {
      throw new ProviderError(
        `Bergamot artifact byte count mismatch during model load (${pairId}/${artifact.filename}: ${raw.byteLength} !== ${artifact.bytes})`,
        'MODEL_VERIFICATION_FAILED',
        false
      );
    }
  } catch (err) {
    if (err instanceof ProviderError) {
      throw err;
    }
    throw new ProviderError(
      `Failed to read Bergamot artifact (${pairId}/${artifact.filename})`,
      'MODEL_VERIFICATION_FAILED',
      false,
      undefined,
      { cause: err }
    );
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {});
    }
  }

  if (artifact.filename.endsWith('.gz')) {
    try {
      return await gunzipAsync(raw, { maxOutputLength: MAX_DECOMPRESSED_ARTIFACT_BYTES });
    } catch (err) {
      throw new ProviderError(
        `Failed to decompress Bergamot artifact (${pairId}/${artifact.filename})`,
        'MODEL_VERIFICATION_FAILED',
        false,
        undefined,
        { cause: err }
      );
    }
  }

  return raw;
}

function prepareAlignedMemory(
  wasmModule: BergamotWasmModule,
  buf: Buffer,
  alignment: number
): BergamotAlignedMemory {
  const bytes = new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const memory = new wasmModule.AlignedMemory(bytes.byteLength, alignment);
  memory.getByteArrayView().set(bytes);
  return memory;
}

/**
 * Loads a single verified Bergamot model pair into the provided WASM module and service
 * using exact manifest filenames, descriptor-bound reads, bounded gzip decompression,
 * and leak-free `AlignedMemory` / `AlignedMemoryList` cleanup on construction failure.
 */
export async function loadDiskModelIntoWasm(
  wasmModule: BergamotWasmModule,
  service: BergamotBlockingService,
  modelDir: string,
  entry: BergamotModelManifestEntry,
  options?: { readonly lstatFn?: LstatFn }
): Promise<BergamotLoadedModel> {
  const lstatFn = options?.lstatFn ?? fs.lstat;

  const modelArtifact = entry.artifacts.find((a) => a.role === 'model');
  if (!modelArtifact) {
    throw new ProviderError(
      `Bergamot manifest entry "${entry.pairId}" is missing a model artifact`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }
  const lexArtifact = entry.artifacts.find((a) => a.role === 'lex');
  const sharedVocab = entry.artifacts.find((a) => a.role === 'vocab');
  const srcVocab = entry.artifacts.find((a) => a.role === 'srcvocab');
  const trgVocab = entry.artifacts.find((a) => a.role === 'trgvocab');

  const vocabArtifacts = sharedVocab
    ? [sharedVocab]
    : [srcVocab, trgVocab].filter((a): a is BergamotArtifactSpec => a !== undefined);

  if (vocabArtifacts.length === 0) {
    throw new ProviderError(
      `Bergamot manifest entry "${entry.pairId}" is missing vocabulary artifacts`,
      'MODEL_VERIFICATION_FAILED',
      false
    );
  }

  const [modelBuf, lexBuf, ...vocabBufs] = await Promise.all([
    readManifestArtifactBytes(modelDir, entry.pairId, modelArtifact, lstatFn),
    lexArtifact
      ? readManifestArtifactBytes(modelDir, entry.pairId, lexArtifact, lstatFn)
      : Promise.resolve(null),
    ...vocabArtifacts.map((artifact) =>
      readManifestArtifactBytes(modelDir, entry.pairId, artifact, lstatFn)
    ),
  ]);

  let modelMemory: BergamotAlignedMemory | null = null;
  let shortlistMemory: BergamotAlignedMemory | null = null;
  let vocabList: BergamotAlignedMemoryList | null = null;
  const allocatedVocabs: BergamotAlignedMemory[] = [];
  let pushedVocabCount = 0;
  let ownershipTransferred = false;
  let translationModel: BergamotTranslationModel;

  try {
    modelMemory = prepareAlignedMemory(wasmModule, modelBuf, 256);
    shortlistMemory = lexBuf ? prepareAlignedMemory(wasmModule, lexBuf, 64) : null;
    vocabList = new wasmModule.AlignedMemoryList();

    for (const vBuf of vocabBufs) {
      const vocabMem = prepareAlignedMemory(wasmModule, vBuf, 64);
      // Track before push_back so a throw mid-loop never leaks this allocation.
      allocatedVocabs.push(vocabMem);
      vocabList.push_back(vocabMem);
      pushedVocabCount += 1;
    }

    translationModel = new wasmModule.TranslationModel(
      DEFAULT_MODEL_CONFIG_YAML,
      modelMemory,
      shortlistMemory,
      vocabList,
      null
    );
    ownershipTransferred = true;
  } finally {
    if (!ownershipTransferred) {
      // Any vocab already pushed into vocabList is deleted when vocabList.delete() runs;
      // only delete unpushed vocab allocations directly to avoid double-free.
      for (let i = allocatedVocabs.length - 1; i >= pushedVocabCount; i--) {
        try {
          allocatedVocabs[i].delete();
        } catch {
          // Best-effort cleanup
        }
      }
      try {
        vocabList?.delete();
      } catch {
        // Best-effort cleanup
      }
      try {
        shortlistMemory?.delete();
      } catch {
        // Best-effort cleanup
      }
      try {
        modelMemory?.delete();
      } catch {
        // Best-effort cleanup
      }
    }
  }

  return {
    translate(texts: readonly string[]): string[] {
      if (texts.length === 0) {
        return [];
      }
      const input = new wasmModule.VectorString();
      const responseOptions = new wasmModule.VectorResponseOptions();
      try {
        for (const text of texts) {
          input.push_back(text);
          responseOptions.push_back({ alignment: false, html: false, qualityScores: false });
        }
        const responses = service.translate(translationModel, input, responseOptions);
        try {
          const out: string[] = [];
          for (let i = 0; i < texts.length; i++) {
            out.push(responses.get(i).getTranslatedText());
          }
          return out;
        } finally {
          responses.delete();
        }
      } finally {
        input.delete();
        responseOptions.delete();
      }
    },
    dispose(): void {
      translationModel.delete();
    },
  };
}

/**
 * Offline NMT provider backed by Emscripten/WASM `@browsermt/bergamot-translator`.
 * Serializes all WASM calls via a cancellable internal mutex (`maxInFlight === 1`).
 * For English pivot routes (e.g. `ja -> en -> vi`), peak WASM heap is ~2x single-model weights
 * because both hop models are kept resident simultaneously.
 */
export class BergamotProvider implements TranslationProvider {
  readonly id = 'bergamot' as const;
  readonly maxItemsPerBatch = BERGAMOT_MAX_ITEMS_PER_BATCH;
  readonly maxCharsPerBatch = BERGAMOT_MAX_CHARS_PER_BATCH;

  private readonly service: BergamotBlockingService;
  private loadedModels: BergamotLoadedModel[];
  private disposed = false;
  private mutexTail: Promise<void> = Promise.resolve();

  constructor(service: BergamotBlockingService, loadedModels: readonly BergamotLoadedModel[]) {
    this.service = service;
    this.loadedModels = [...loadedModels];
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new ProviderError(
        'Bergamot provider has been disposed',
        'MODEL_VERIFICATION_FAILED',
        false
      );
    }
  }

  private async acquireLock(signal?: AbortSignal): Promise<() => void> {
    const previous = this.mutexTail;
    let releaseFn!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });
    this.mutexTail = previous.then(() => current);

    if (!signal) {
      await previous;
      return releaseFn;
    }

    if (signal.aborted) {
      releaseFn();
      signal.throwIfAborted();
    }

    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new DOMException('Aborted', 'AbortError')
            );
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
      return releaseFn;
    } catch (err) {
      // Unblock subsequent waiters even though this caller aborted before acquiring.
      releaseFn();
      throw err;
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  async translateBatch(
    items: readonly string[],
    options: {
      readonly targetLang: string;
      readonly sourceLang?: string;
      readonly signal?: AbortSignal;
    }
  ): Promise<ProviderBatchResult> {
    this.assertNotDisposed();
    options.signal?.throwIfAborted();
    if (items.length === 0) {
      return { status: 'ok', translations: [] };
    }

    const release = await this.acquireLock(options.signal);
    try {
      this.assertNotDisposed();
      options.signal?.throwIfAborted();

      let current: readonly string[] = items;
      for (let i = 0; i < this.loadedModels.length; i++) {
        if (i > 0) {
          this.assertNotDisposed();
          options.signal?.throwIfAborted();
        }
        current = this.loadedModels[i].translate(current);
      }

      return { status: 'ok', translations: [...current] };
    } finally {
      release();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const models = this.loadedModels;
    this.loadedModels = [];
    for (let i = models.length - 1; i >= 0; i--) {
      models[i].dispose();
    }
    this.service.delete?.();
  }
}

/**
 * Constructs a `BergamotProvider` with its own per-provider `BlockingService` instance
 * using the cached WASM module singleton. Rolls back already-loaded hop models in LIFO order
 * and deletes `service` if any hop fails or aborts before returning.
 */
export async function createBergamotProvider(
  options: CreateBergamotProviderOptions
): Promise<BergamotProvider> {
  const runtimeFactory = options.runtimeFactory ?? (() => initBergamotWasmRuntime());
  const wasmModule = await runtimeFactory();
  options.signal?.throwIfAborted();

  const service = new wasmModule.BlockingService({ cacheSize: 0 });
  const loadedModels: BergamotLoadedModel[] = [];

  try {
    for (const { pairDir, entry } of options.resolvedHops) {
      options.signal?.throwIfAborted();
      const loaded = await loadDiskModelIntoWasm(wasmModule, service, pairDir, entry, {
        lstatFn: options.lstatFn,
      });
      loadedModels.push(loaded);
    }
    return new BergamotProvider(service, loadedModels);
  } catch (err) {
    for (let i = loadedModels.length - 1; i >= 0; i--) {
      try {
        loadedModels[i].dispose();
      } catch (rollbackErr) {
        options.warnFn?.(
          `Warning: failed to dispose Bergamot hop model during load rollback: ${
            rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
          }`
        );
      }
    }
    try {
      service.delete?.();
    } catch (rollbackErr) {
      options.warnFn?.(
        `Warning: failed to dispose Bergamot service during load rollback: ${
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
        }`
      );
    }
    throw err;
  }
}
