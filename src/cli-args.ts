import * as path from 'node:path';
import { isLoopbackEndpoint, validateProviderBaseUrl } from './translate/endpoint-guard.js';
import { DEFAULT_OLLAMA_BASE_URL } from './translate/providers/ollama.js';
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
} from './translate/providers/openai-compatible.js';
import { ProviderError, type ProviderId } from './translate/types.js';
import {
  normalizeSourceLang,
  sanitizeTargetLangSegment,
  TARGET_LANG_RE,
} from './utils/lang.js';
import { CONTROL_CHAR_RE, validateModelName } from './utils/validation.js';

export class CliUsageError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'CliUsageError';
  }
}

export type CliVerbosity = 'quiet' | 'normal' | 'verbose' | 'debug';

export type TranslateProviderConfig =
  | {
      readonly provider: 'openai';
      readonly baseUrl: string;
      readonly model: string;
      readonly apiKey?: string;
      readonly instructions?: string;
    }
  | {
      readonly provider: 'ollama';
      readonly baseUrl: string;
      readonly model: string;
      readonly instructions?: string;
    }
  | { readonly provider: 'bergamot' }
  | { readonly provider: 'google-gtx' }
  | { readonly provider: 'google-v2' }
  | { readonly provider: 'deepl'; readonly baseUrl?: string; readonly apiKey: string };

/**
 * Exhaustively extracts non-empty provider API keys for secret redaction.
 */
export function collectProviderSecrets(config: TranslateProviderConfig): string[] {
  switch (config.provider) {
    case 'openai':
      return typeof config.apiKey === 'string' && config.apiKey.trim().length > 0
        ? [config.apiKey]
        : [];
    case 'deepl':
      return typeof config.apiKey === 'string' && config.apiKey.trim().length > 0
        ? [config.apiKey]
        : [];
    case 'google-gtx':
    case 'google-v2':
    case 'ollama':
    case 'bergamot':
      return [];
    default: {
      const _exhaustive: never = config;
      throw new Error(
        `Unhandled provider: ${String((_exhaustive as { provider?: unknown }).provider)}`
      );
    }
  }
}

export interface TranslateCommand {
  readonly kind: 'translate';
  readonly verbosity: CliVerbosity;
  readonly gameDir: string;
  readonly addonDataDir: string;
  readonly sharedModelsDir?: string;
  readonly targetLang: string;
  readonly sourceLang?: string;
  readonly providerConfig: TranslateProviderConfig;
  readonly maxLineWidth: number;
  readonly concurrency: number;
}

export type CliCommand = TranslateCommand;

const UNSIGNED_INT_RE = /^\d+$/;
const DEFAULT_MAX_LINE_WIDTH = 52;
const MIN_MAX_LINE_WIDTH = 20;
const MAX_MAX_LINE_WIDTH = 200;
const DEFAULT_CONCURRENCY = 3;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 16;

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--game-dir',
  '--addon-data-dir',
  '--shared-models-dir',
  '--target-lang',
  '--source-lang',
  '--provider',
  '--base-url',
  '--model',
  '--base-instructions',
  '--instructions',
  '--max-line-width',
  '--concurrency',
]);

function parseFlagTokens(args: readonly string[]): {
  readonly flags: Map<string, string>;
  readonly verbosity: CliVerbosity;
} {
  const flags = new Map<string, string>();
  let hasQuiet = false;
  let hasVerbose = false;
  let hasDebug = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];

    if (token === '-q' || token === '--quiet') {
      hasQuiet = true;
      continue;
    }
    if (token === '-v' || token === '--verbose') {
      hasVerbose = true;
      continue;
    }
    if (token === '--debug') {
      hasDebug = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new CliUsageError(`Unexpected argument: "${token}"`);
    }

    const eqIdx = token.indexOf('=');
    let flagName: string;
    let flagValue: string;

    if (eqIdx !== -1) {
      flagName = token.slice(0, eqIdx);
      flagValue = token.slice(eqIdx + 1);
      if (!VALUE_FLAGS.has(flagName)) {
        throw new CliUsageError(`Unknown option: ${flagName}`);
      }
    } else {
      flagName = token;
      if (!VALUE_FLAGS.has(flagName)) {
        throw new CliUsageError(`Unknown option: ${flagName}`);
      }
      if (i + 1 >= args.length) {
        throw new CliUsageError(`Option ${flagName} requires a value`);
      }
      i += 1;
      flagValue = args[i];
    }

    flags.set(flagName, flagValue);
  }

  if (hasQuiet && (hasVerbose || hasDebug)) {
    throw new CliUsageError(
      'Cannot combine --quiet/-q with --verbose/-v or --debug (mutually exclusive verbosity flags)'
    );
  }

  const verbosity: CliVerbosity = hasDebug
    ? 'debug'
    : hasVerbose
      ? 'verbose'
      : hasQuiet
        ? 'quiet'
        : 'normal';

  return { flags, verbosity };
}

function validateDirectoryPath(flagName: string, raw: string | undefined, envHint?: string): string {
  if (raw === undefined) {
    const hint = envHint ? ` (or set ${envHint})` : '';
    throw new CliUsageError(`${flagName} is required${hint}`);
  }
  if (raw.trim().length === 0) {
    throw new CliUsageError(`${flagName} must be a non-empty directory path`);
  }
  if (raw.includes('\0') || CONTROL_CHAR_RE.test(raw)) {
    throw new CliUsageError(`${flagName} must not contain control characters`);
  }
  const resolved = path.resolve(raw);
  if (path.parse(resolved).root === resolved) {
    throw new CliUsageError(`${flagName} must not be a filesystem root directory`);
  }
  return resolved;
}

function resolveAddonDataDir(flags: ReadonlyMap<string, string>, env: NodeJS.ProcessEnv): string {
  if (flags.has('--addon-data-dir')) {
    return validateDirectoryPath('--addon-data-dir', flags.get('--addon-data-dir'));
  }
  return validateDirectoryPath(
    '--addon-data-dir',
    env['YUMESHELF_ADDON_DATA_DIR'],
    'YUMESHELF_ADDON_DATA_DIR'
  );
}

function parseBoundedInt(
  flagName: string,
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number
): number {
  if (raw === undefined) {
    return defaultValue;
  }
  if (!UNSIGNED_INT_RE.test(raw)) {
    throw new CliUsageError(`${flagName} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new CliUsageError(`${flagName} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function validateProviderUrlOrUsageError(
  provider: 'openai' | 'ollama' | 'deepl',
  rawUrl: string
): string {
  try {
    return validateProviderBaseUrl(provider, rawUrl);
  } catch (err) {
    if (err instanceof ProviderError) {
      throw new CliUsageError(err.message, { cause: err });
    }
    throw err;
  }
}

export function composeInstructions(
  baseInstructions?: string,
  runInstructions?: string
): string | undefined {
  const parts = [baseInstructions?.trim(), runInstructions?.trim()].filter(
    (part): part is string => Boolean(part && part.length > 0)
  );
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

function resolveProviderConfig(
  flags: ReadonlyMap<string, string>,
  env: NodeJS.ProcessEnv
): TranslateProviderConfig {
  const rawProvider = flags.get('--provider');
  if (
    rawProvider !== 'openai' &&
    rawProvider !== 'ollama' &&
    rawProvider !== 'bergamot' &&
    rawProvider !== 'google-gtx' &&
    rawProvider !== 'google-v2' &&
    rawProvider !== 'deepl'
  ) {
    throw new CliUsageError(
      `--provider must be one of "openai", "ollama", "bergamot", "google-gtx", "google-v2", or "deepl" (got ${rawProvider === undefined ? 'missing' : `"${rawProvider}"`})`
    );
  }
  const provider: ProviderId = rawProvider;

  if (provider === 'google-gtx') {
    return { provider: 'google-gtx' };
  }

  if (provider === 'google-v2') {
    return { provider: 'google-v2' };
  }

  if (provider === 'bergamot') {
    return { provider: 'bergamot' };
  }

  const hasBaseUrl = flags.has('--base-url');
  const rawBaseUrl = flags.get('--base-url');

  if (provider === 'ollama') {
    const rawModel = flags.get('--model');
    if (!flags.has('--model') || rawModel === undefined) {
      throw new CliUsageError('--model is required for --provider ollama (e.g. "gemma4:12b")');
    }
    const modelCheck = validateModelName(rawModel);
    if (!modelCheck.ok) {
      throw new CliUsageError(
        `--model ${modelCheck.reason} for --provider ollama (e.g. "gemma4:12b")`
      );
    }

    let baseUrl = DEFAULT_OLLAMA_BASE_URL;
    if (hasBaseUrl) {
      const trimmedBaseUrl = rawBaseUrl!.trim();
      if (trimmedBaseUrl.length === 0) {
        throw new CliUsageError('--base-url must be a non-empty URL when provided');
      }
      baseUrl = validateProviderUrlOrUsageError('ollama', trimmedBaseUrl);
    }

    const instructions = composeInstructions(
      flags.get('--base-instructions'),
      flags.get('--instructions')
    );

    return {
      provider: 'ollama',
      baseUrl,
      model: modelCheck.value,
      ...(instructions !== undefined ? { instructions } : {}),
    };
  }

  if (provider === 'openai') {
    const hasModel = flags.has('--model');
    const rawModel = flags.get('--model');
    let model = DEFAULT_OPENAI_MODEL;
    if (hasModel) {
      const modelCheck = validateModelName(rawModel);
      if (!modelCheck.ok) {
        throw new CliUsageError(`--model ${modelCheck.reason}`);
      }
      model = modelCheck.value;
    }

    let baseUrl = DEFAULT_OPENAI_BASE_URL;
    if (hasBaseUrl) {
      const trimmedBaseUrl = rawBaseUrl!.trim();
      if (trimmedBaseUrl.length === 0) {
        throw new CliUsageError('--base-url must be a non-empty URL when provided');
      }
      baseUrl = validateProviderUrlOrUsageError('openai', trimmedBaseUrl);
    }

    const trimmedKey = env['OPENAI_API_KEY']?.trim();
    if (trimmedKey && CONTROL_CHAR_RE.test(trimmedKey)) {
      throw new CliUsageError('OPENAI_API_KEY must not contain control characters');
    }
    if (!isLoopbackEndpoint(baseUrl) && (!trimmedKey || trimmedKey.length === 0)) {
      throw new CliUsageError(
        'OPENAI_API_KEY is required for non-loopback --provider openai endpoints (or use a local loopback --base-url)'
      );
    }

    const instructions = composeInstructions(
      flags.get('--base-instructions'),
      flags.get('--instructions')
    );

    return {
      provider: 'openai',
      baseUrl,
      model,
      apiKey: trimmedKey && trimmedKey.length > 0 ? trimmedKey : undefined,
      ...(instructions !== undefined ? { instructions } : {}),
    };
  }

  // provider === 'deepl'
  let baseUrl: string | undefined = undefined;
  if (hasBaseUrl) {
    const trimmedBaseUrl = rawBaseUrl!.trim();
    if (trimmedBaseUrl.length === 0) {
      throw new CliUsageError('--base-url must be a non-empty URL when provided');
    }
    baseUrl = validateProviderUrlOrUsageError('deepl', trimmedBaseUrl);
  }

  const trimmedKey = env['DEEPL_API_KEY']?.trim();
  if (!trimmedKey || trimmedKey.length === 0) {
    throw new CliUsageError('DEEPL_API_KEY is required for --provider deepl');
  }
  if (CONTROL_CHAR_RE.test(trimmedKey)) {
    throw new CliUsageError('DEEPL_API_KEY must not contain control characters');
  }

  return {
    provider: 'deepl',
    baseUrl,
    apiKey: trimmedKey,
  };
}

/**
 * Pure CLI ingress parser for YumeShelf task arguments (`process.argv.slice(2)`) and `env`.
 * Throws `CliUsageError` on any invalid flag, range, path, URL, verbosity, or credential error.
 */
export function parseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): CliCommand {
  if (argv.length === 0) {
    throw new CliUsageError('Missing command: expected "translate"');
  }

  const command = argv[0];
  if (command !== 'translate') {
    throw new CliUsageError(`Unknown command "${command}": expected "translate"`);
  }

  const { flags, verbosity } = parseFlagTokens(argv.slice(1));
  const addonDataDir = resolveAddonDataDir(flags, env);

  // command === 'translate'
  const gameDir = validateDirectoryPath('--game-dir', flags.get('--game-dir'));
  const rawTargetLang = flags.get('--target-lang');
  if (rawTargetLang === undefined) {
    throw new CliUsageError(
      `--target-lang is required and must match /${TARGET_LANG_RE.source}/ (e.g. "en", "zh-CN")`
    );
  }
  let targetLang: string;
  try {
    targetLang = sanitizeTargetLangSegment(rawTargetLang);
  } catch (err) {
    if (err instanceof RangeError) {
      throw new CliUsageError(
        `--target-lang is required and must match /${TARGET_LANG_RE.source}/ (e.g. "en", "zh-CN"): ${err.message}`,
        { cause: err }
      );
    }
    throw err;
  }

  let sourceLang: string | undefined = undefined;
  if (flags.has('--source-lang')) {
    const rawSourceLang = flags.get('--source-lang');
    try {
      sourceLang = normalizeSourceLang(rawSourceLang);
    } catch (err) {
      if (err instanceof RangeError) {
        throw new CliUsageError(
          `--source-lang must be "auto" or match /${TARGET_LANG_RE.source}/ (e.g. "ja", "zh-CN"): ${err.message}`,
          { cause: err }
        );
      }
      throw err;
    }
  }

  const maxLineWidth = parseBoundedInt(
    '--max-line-width',
    flags.get('--max-line-width'),
    DEFAULT_MAX_LINE_WIDTH,
    MIN_MAX_LINE_WIDTH,
    MAX_MAX_LINE_WIDTH
  );
  const concurrency = parseBoundedInt(
    '--concurrency',
    flags.get('--concurrency'),
    DEFAULT_CONCURRENCY,
    MIN_CONCURRENCY,
    MAX_CONCURRENCY
  );
  const sharedModelsDir = flags.has('--shared-models-dir')
    ? validateDirectoryPath('--shared-models-dir', flags.get('--shared-models-dir'))
    : undefined;
  const providerConfig = resolveProviderConfig(flags, env);

  if (providerConfig.provider === 'bergamot' && (!sourceLang || sourceLang === 'auto')) {
    throw new CliUsageError(
      '--source-lang is required (and cannot be "auto") for --provider bergamot because offline NMT requires knowing the source language'
    );
  }

  return {
    kind: 'translate',
    verbosity,
    gameDir,
    addonDataDir,
    ...(sharedModelsDir !== undefined ? { sharedModelsDir } : {}),
    targetLang,
    ...(sourceLang !== undefined ? { sourceLang } : {}),
    providerConfig,
    maxLineWidth,
    concurrency,
  };
}
