import * as fs from 'node:fs';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { runTranslateAction } from './actions.js';
import {
  CliUsageError,
  collectProviderSecrets,
  parseCliArgs,
  type CliVerbosity,
} from './cli-args.js';
import { createProgressReporter } from './progress.js';
import { createSecretRedactor } from './utils/secret-redactor.js';

// Test-only re-export for dist/cli.mjs default-resolution verification; never call with untrusted assetPaths.
export { initBergamotWasmRuntime } from './translate/providers/bergamot.js';

export interface FatalCrashHandlerDeps {
  readonly getRedact: () => (text: string) => string;
  readonly getVerbosity: () => CliVerbosity;
  readonly writeStderr: (chunk: string) => void;
  readonly exit: (code: number) => void;
}

const MAX_STDERR_SUMMARY_CHARS = 1_500;
const MAX_CAUSE_DEPTH = 8;
const MAX_AGGREGATE_ERRORS = 4;

function collapseNewlines(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return undefined;
}

function formatSingleErrorNode(
  err: unknown,
  visited: Set<unknown>,
  depth: number
): string {
  if (err instanceof AggregateError) {
    const code = extractErrorCode(err);
    const msg = collapseNewlines(err.message);
    const innerParts: string[] = [];
    if (depth >= MAX_CAUSE_DEPTH && err.errors.length > 0) {
      innerParts.push('[Truncated]');
    } else {
      const slice = err.errors.slice(0, MAX_AGGREGATE_ERRORS);
      for (const item of slice) {
        if (visited.has(item)) {
          innerParts.push('[Circular]');
          continue;
        }
        if (typeof item === 'object' && item !== null) {
          visited.add(item);
        }
        innerParts.push(formatSingleErrorNode(item, visited, depth + 1));
      }
      if (err.errors.length > MAX_AGGREGATE_ERRORS) {
        innerParts.push(`... +${err.errors.length - MAX_AGGREGATE_ERRORS} more`);
      }
    }
    const baseLabel = msg.length > 0 ? msg : innerParts.length > 0 ? '' : err.name || 'AggregateError';
    const joinedInner = innerParts.length > 0 ? `[${innerParts.join('; ')}]` : '';
    const combined = baseLabel && joinedInner ? `${baseLabel} ${joinedInner}` : baseLabel || joinedInner;
    return code ? `[${code}] ${combined}` : combined;
  }
  if (err instanceof Error) {
    const code = extractErrorCode(err);
    const msg = collapseNewlines(err.message);
    return code ? `[${code}] ${msg}` : msg;
  }
  const code = extractErrorCode(err);
  if (code) {
    const msg =
      typeof err === 'object' && err !== null && 'message' in err && typeof err.message === 'string'
        ? collapseNewlines(err.message)
        : '';
    return msg ? `[${code}] ${msg}` : `[${code}]`;
  }
  return collapseNewlines(String(err));
}

function formatConciseSummaryLine(err: unknown, redact: (text: string) => string): string {
  const visited = new Set<unknown>();
  const rootCode = extractErrorCode(err);
  visited.add(err);
  const rootMsg =
    err instanceof AggregateError
      ? formatSingleErrorNode(err, visited, 0)
      : err instanceof Error
        ? collapseNewlines(err.message)
        : collapseNewlines(String(err));
  const prefix = rootCode && !(err instanceof AggregateError) ? `Error [${rootCode}]: ` : 'Error: ';

  const causes: string[] = [];
  let current: unknown = err instanceof Error ? err.cause : undefined;
  let depth = 0;

  while (current !== undefined) {
    if (visited.has(current)) {
      causes.push('[Circular]');
      break;
    }
    if (depth >= MAX_CAUSE_DEPTH) {
      causes.push('[Truncated]');
      break;
    }
    visited.add(current);
    causes.push(formatSingleErrorNode(current, visited, depth + 1));
    depth += 1;
    current = current instanceof Error ? current.cause : undefined;
  }

  const rawSummary =
    causes.length > 0 ? `${prefix}${rootMsg} (cause: ${causes.join(' -> ')})` : `${prefix}${rootMsg}`;
  const redacted = collapseNewlines(redact(rawSummary));
  if (redacted.length > MAX_STDERR_SUMMARY_CHARS) {
    return `${redacted.slice(0, MAX_STDERR_SUMMARY_CHARS - 3)}...`;
  }
  return redacted;
}

function formatErrorForStderr(
  err: unknown,
  redact: (text: string) => string,
  verbosity: CliVerbosity
): string {
  const summaryLine = formatConciseSummaryLine(err, redact);
  if ((verbosity === 'verbose' || verbosity === 'debug') && err instanceof Error && err.stack) {
    const redactedStack = redact(err.stack).trimEnd();
    return `${redactedStack}\n${summaryLine}\n`;
  }
  return `${summaryLine}\n`;
}

/**
 * Creates a re-entrancy-guarded, cycle-safe, redacted crash handler suitable for
 * `process.on('uncaughtException', ...)` and `process.on('unhandledRejection', ...)`.
 */
export function createFatalCrashHandler(deps: FatalCrashHandlerDeps): (err: unknown) => void {
  let fatalHandled = false;
  return (err: unknown): void => {
    if (fatalHandled) return;
    fatalHandled = true;
    const output = formatErrorForStderr(err, deps.getRedact(), deps.getVerbosity());
    try {
      deps.writeStderr(output);
    } catch {
      // Never throw on broken stderr pipe during crash handling
    }
    deps.exit(1);
  };
}

function collectPreParseSecrets(env: NodeJS.ProcessEnv): string[] {
  const secrets: string[] = [];
  for (const key of ['OPENAI_API_KEY', 'DEEPL_API_KEY']) {
    const val = env[key];
    if (typeof val === 'string' && val.length > 0) {
      secrets.push(val);
      const trimmed = val.trim();
      if (trimmed.length > 0 && trimmed !== val) {
        secrets.push(trimmed);
      }
    }
  }
  return secrets;
}

function isDirectExecution(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    const entryPath = fs.realpathSync(entryArg);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    if (process.platform === 'win32') {
      return entryPath.toLowerCase() === selfPath.toLowerCase();
    }
    return entryPath === selfPath;
  } catch {
    return false;
  }
}

async function runMain(
  getRedact: () => (text: string) => string,
  setRedact: (fn: (text: string) => string) => void,
  getVerbosity: () => CliVerbosity,
  setVerbosity: (v: CliVerbosity) => void,
  baseSecrets: readonly string[],
  basePaths: readonly string[]
): Promise<void> {
  const abortController = new AbortController();
  let receivedSignal: 'SIGINT' | 'SIGTERM' | null = null;

  const onSigInt = (): void => {
    receivedSignal ??= 'SIGINT';
    abortController.abort(new DOMException('Received SIGINT', 'AbortError'));
  };
  const onSigTerm = (): void => {
    receivedSignal ??= 'SIGTERM';
    abortController.abort(new DOMException('Received SIGTERM', 'AbortError'));
  };

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    const command = parseCliArgs(process.argv.slice(2), process.env);
    setVerbosity(command.verbosity);

    // Merge/extend (never overwrite) pre-parse secrets and sensitive paths
    const mergedSecrets = [...baseSecrets, ...collectProviderSecrets(command.providerConfig)];

    const mergedPaths = [
      ...basePaths,
      command.addonDataDir,
      command.gameDir,
      ...(command.sharedModelsDir ? [command.sharedModelsDir] : []),
    ];

    const activeRedact = createSecretRedactor({
      secrets: mergedSecrets,
      sensitivePaths: mergedPaths,
    });
    setRedact(activeRedact);

    const progress = createProgressReporter({ redact: activeRedact });

    await runTranslateAction(command, { progress, signal: abortController.signal });

    process.exitCode = 0;
  } catch (err) {
    const formatted = formatErrorForStderr(err, getRedact(), getVerbosity());
    try {
      process.stderr.write(formatted);
    } catch {
      // Ignore broken stderr pipe
    }
    if (receivedSignal === 'SIGINT') {
      process.exitCode = 130;
    } else if (receivedSignal === 'SIGTERM') {
      process.exitCode = 143;
    } else if (err instanceof CliUsageError) {
      process.exitCode = 2;
    } else {
      process.exitCode = 1;
    }
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
  }
}

if (isDirectExecution()) {
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});

  const baseSecrets = collectPreParseSecrets(process.env);
  const basePaths = [os.homedir()];

  let activeRedact = createSecretRedactor({
    secrets: baseSecrets,
    sensitivePaths: basePaths,
  });
  let activeVerbosity: CliVerbosity = 'normal';

  const fatalHandler = createFatalCrashHandler({
    getRedact: () => activeRedact,
    getVerbosity: () => activeVerbosity,
    writeStderr: (chunk: string) => {
      fs.writeSync(process.stderr.fd, chunk);
    },
    exit: (code: number) => {
      process.exit(code);
    },
  });

  process.on('uncaughtException', fatalHandler);
  process.on('unhandledRejection', fatalHandler);

  void runMain(
    () => activeRedact,
    (fn) => {
      activeRedact = fn;
    },
    () => activeVerbosity,
    (v) => {
      activeVerbosity = v;
    },
    baseSecrets,
    basePaths
  );
}
