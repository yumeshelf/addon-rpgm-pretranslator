import * as path from 'node:path';
import { isLoopbackEndpoint, validateProviderBaseUrl } from './translate/endpoint-guard.js';
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
} from './translate/providers/openai-compatible.js';
import { ProviderError, type ProviderId } from './translate/types.js';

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
    }
  | { readonly provider: 'google-gtx' }
  | { readonly provider: 'deepl'; readonly baseUrl?: string; readonly apiKey: string };

export interface TranslateCommand {
  readonly kind: 'translate';
  readonly verbosity: CliVerbosity;
  readonly gameDir: string;
  readonly addonDataDir: string;
  readonly targetLang: string;
  readonly providerConfig: TranslateProviderConfig;
  readonly maxLineWidth: number;
  readonly concurrency: number;
}

export interface RestoreCommand {
  readonly kind: 'restore';
  readonly verbosity: CliVerbosity;
  readonly gameDir: string;
  readonly addonDataDir: string;
}

export type ClearCacheCommand =
  | {
      readonly kind: 'clear-cache';
      readonly verbosity: CliVerbosity;
      readonly addonDataDir: string;
      readonly scope: 'this-game';
      readonly gameDir: string;
    }
  | {
      readonly kind: 'clear-cache';
      readonly verbosity: CliVerbosity;
      readonly addonDataDir: string;
      readonly scope: 'all';
      readonly gameDir?: string;
    };

export type CliCommand = TranslateCommand | RestoreCommand | ClearCacheCommand;

const UNSIGNED_INT_RE = /^\d+$/;
const TARGET_LANG_RE = /^[A-Za-z0-9_-]{2,16}$/;
const DEFAULT_MAX_LINE_WIDTH = 52;
const MIN_MAX_LINE_WIDTH = 20;
const MAX_MAX_LINE_WIDTH = 200;
const DEFAULT_CONCURRENCY = 3;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 16;

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--game-dir',
  '--addon-data-dir',
  '--target-lang',
  '--provider',
  '--base-url',
  '--model',
  '--max-line-width',
  '--concurrency',
  '--scope',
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
  if (raw.includes('\0')) {
    throw new CliUsageError(`${flagName} must not contain NUL bytes`);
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

function validateProviderUrlOrUsageError(provider: 'openai' | 'deepl', rawUrl: string): string {
  try {
    return validateProviderBaseUrl(provider, rawUrl);
  } catch (err) {
    if (err instanceof ProviderError) {
      throw new CliUsageError(err.message, { cause: err });
    }
    throw err;
  }
}

function resolveProviderConfig(
  flags: ReadonlyMap<string, string>,
  env: NodeJS.ProcessEnv
): TranslateProviderConfig {
  const rawProvider = flags.get('--provider');
  if (rawProvider !== 'openai' && rawProvider !== 'google-gtx' && rawProvider !== 'deepl') {
    throw new CliUsageError(
      `--provider must be one of "openai", "google-gtx", or "deepl" (got ${rawProvider === undefined ? 'missing' : `"${rawProvider}"`})`
    );
  }
  const provider: ProviderId = rawProvider;

  if (provider === 'google-gtx') {
    return { provider: 'google-gtx' };
  }

  const hasBaseUrl = flags.has('--base-url');
  const rawBaseUrl = flags.get('--base-url');

  if (provider === 'openai') {
    const hasModel = flags.has('--model');
    const rawModel = flags.get('--model');
    let model = DEFAULT_OPENAI_MODEL;
    if (hasModel) {
      const trimmedModel = rawModel!.trim();
      if (trimmedModel.length === 0) {
        throw new CliUsageError('--model must be a non-empty string when provided');
      }
      model = trimmedModel;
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
    if (!isLoopbackEndpoint(baseUrl) && (!trimmedKey || trimmedKey.length === 0)) {
      throw new CliUsageError(
        'OPENAI_API_KEY is required for non-loopback --provider openai endpoints (or use a local loopback --base-url)'
      );
    }

    return {
      provider: 'openai',
      baseUrl,
      model,
      apiKey: trimmedKey && trimmedKey.length > 0 ? trimmedKey : undefined,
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
    throw new CliUsageError('Missing command: expected "translate", "restore", or "clear-cache"');
  }

  const command = argv[0];
  if (command !== 'translate' && command !== 'restore' && command !== 'clear-cache') {
    throw new CliUsageError(
      `Unknown command "${command}": expected "translate", "restore", or "clear-cache"`
    );
  }

  const { flags, verbosity } = parseFlagTokens(argv.slice(1));
  const addonDataDir = resolveAddonDataDir(flags, env);

  if (command === 'restore') {
    const gameDir = validateDirectoryPath('--game-dir', flags.get('--game-dir'));
    return {
      kind: 'restore',
      verbosity,
      gameDir,
      addonDataDir,
    };
  }

  if (command === 'clear-cache') {
    const scope = flags.get('--scope');
    if (scope !== 'this-game' && scope !== 'all') {
      throw new CliUsageError(
        `--scope must be "this-game" or "all" (got ${scope === undefined ? 'missing' : `"${scope}"`})`
      );
    }

    if (scope === 'this-game') {
      const gameDir = validateDirectoryPath('--game-dir', flags.get('--game-dir'));
      return {
        kind: 'clear-cache',
        verbosity,
        addonDataDir,
        scope: 'this-game',
        gameDir,
      };
    }

    const gameDir = flags.has('--game-dir')
      ? validateDirectoryPath('--game-dir', flags.get('--game-dir'))
      : undefined;
    return {
      kind: 'clear-cache',
      verbosity,
      addonDataDir,
      scope: 'all',
      gameDir,
    };
  }

  // command === 'translate'
  const gameDir = validateDirectoryPath('--game-dir', flags.get('--game-dir'));
  const targetLang = flags.get('--target-lang');
  if (targetLang === undefined || !TARGET_LANG_RE.test(targetLang)) {
    throw new CliUsageError(
      '--target-lang is required and must match /^[A-Za-z0-9_-]{2,16}$/ (e.g. "en", "zh-CN")'
    );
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
  const providerConfig = resolveProviderConfig(flags, env);

  return {
    kind: 'translate',
    verbosity,
    gameDir,
    addonDataDir,
    targetLang,
    providerConfig,
    maxLineWidth,
    concurrency,
  };
}
