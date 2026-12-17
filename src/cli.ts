import * as fs from 'node:fs';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { runClearCacheAction, runRestoreAction, runTranslateAction } from './actions.js';
import { CliUsageError, parseCliArgs, type CliVerbosity } from './cli-args.js';
import { createProgressReporter } from './progress.js';
import { createSecretRedactor } from './utils/secret-redactor.js';

export interface FatalCrashHandlerDeps {
  readonly getRedact: () => (text: string) => string;
  readonly getVerbosity: () => CliVerbosity;
  readonly writeStderr: (chunk: string) => void;
  readonly exit: (code: number) => void;
}

const MAX_STDERR_SUMMARY_CHARS = 1_500;
const MAX_CAUSE_DEPTH = 8;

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

function formatSingleErrorNode(err: unknown): string {
  if (err instanceof Error) {
    const code = extractErrorCode(err);
    const msg = collapseNewlines(err.message);
    return code ? `[${code}] ${msg}` : msg;
  }
  return collapseNewlines(String(err));
}

function formatConciseSummaryLine(err: unknown, redact: (text: string) => string): string {
  const visited = new Set<unknown>();
  const rootCode = extractErrorCode(err);
  const rootMsg = err instanceof Error ? collapseNewlines(err.message) : collapseNewlines(String(err));
  const prefix = rootCode ? `Error [${rootCode}]: ` : 'Error: ';

  visited.add(err);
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
    causes.push(formatSingleErrorNode(current));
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
    const mergedSecrets = [...baseSecrets];
    if (command.kind === 'translate') {
      if (command.providerConfig.provider === 'openai' && command.providerConfig.apiKey) {
        mergedSecrets.push(command.providerConfig.apiKey);
      } else if (command.providerConfig.provider === 'deepl') {
        mergedSecrets.push(command.providerConfig.apiKey);
      }
    }

    const mergedPaths = [...basePaths, command.addonDataDir];
    if (command.gameDir !== undefined) {
      mergedPaths.push(command.gameDir);
    }

    const activeRedact = createSecretRedactor({
      secrets: mergedSecrets,
      sensitivePaths: mergedPaths,
    });
    setRedact(activeRedact);

    const progress = createProgressReporter({ redact: activeRedact });

    if (command.kind === 'translate') {
      await runTranslateAction(command, { progress, signal: abortController.signal });
    } else if (command.kind === 'restore') {
      await runRestoreAction(command, { progress, signal: abortController.signal });
    } else {
      await runClearCacheAction(command, { progress, signal: abortController.signal });
    }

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
