import { constants as fsConstants, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { assertContainedPath, isEnoent } from '../utils/path-safety.js';
import { FORBIDDEN_KEYS } from '../utils/validation.js';
import { resolveContentRootSegments, type RpgmLayoutKind } from './layout.js';

export const MAX_PLUGINS_JS_BYTES = 2 * 1024 * 1024;

export const DEFAULT_MPP_CHOICE_HELP_COMMANDS: ReadonlySet<string> = new Set([
  'ChoiceHelp',
  '<ChoiceHelp>',
  '選択肢ヘルプ',
  '<選択肢ヘルプ>',
]);

export interface LoadMppChoiceHelpCommandsOptions {
  readonly maxBytes?: number;
  readonly lstatFn?: (targetPath: string) => Promise<Stats>;
  readonly warnFn?: (message: string) => void;
}

type FallbackReason =
  | 'exceeded maxBytes limit'
  | 'missing or malformed $plugins array'
  | 'JSON parse error'
  | 'invalid plugin entry shape'
  | 'symlink or non-regular file';

interface ParseResult {
  readonly commands: ReadonlySet<string>;
  readonly warningReason?: FallbackReason;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwnSafeProp(obj: Record<string, unknown>, key: string): unknown {
  if (FORBIDDEN_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(obj, key)) {
    return undefined;
  }
  return obj[key];
}

function isIdentChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    code === 0x5f || // _
    code === 0x24 // $
  );
}

function isJsWhitespace(code: number): boolean {
  return (
    code === 0x20 || // space
    code === 0x09 || // tab
    code === 0x0a || // lf
    code === 0x0d || // cr
    code === 0x0b || // vt
    code === 0x0c || // ff
    code === 0xa0 || // nbsp
    code === 0xfeff // bom
  );
}

function emitFallbackWarning(warnFn: ((message: string) => void) | undefined, reason: FallbackReason): void {
  if (warnFn === undefined) return;
  try {
    warnFn(`plugins.js: ${reason}`);
  } catch {
    // Non-blocking warning callback
  }
}

/**
 * Linear-time index-based locator for `var $plugins = [...]` that forbids
 * backtracking regexes and requires a whitespace-only gap between `=` and `[`.
 */
function slicePluginsArrayLiteral(source: string): string | null {
  let pos = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = source.length;
  let arrayStart = -1;

  while (pos < len) {
    const varIdx = source.indexOf('var', pos);
    if (varIdx === -1) return null;

    if (varIdx > 0 && isIdentChar(source.charCodeAt(varIdx - 1))) {
      pos = varIdx + 3;
      continue;
    }

    let cursor = varIdx + 3;
    const wsStart = cursor;
    while (cursor < len && isJsWhitespace(source.charCodeAt(cursor))) {
      cursor++;
    }
    if (cursor === wsStart) {
      pos = varIdx + 3;
      continue;
    }

    const token = '$plugins';
    if (!source.startsWith(token, cursor)) {
      pos = varIdx + 3;
      continue;
    }
    cursor += token.length;
    if (cursor < len && isIdentChar(source.charCodeAt(cursor))) {
      pos = cursor;
      continue;
    }

    while (cursor < len && isJsWhitespace(source.charCodeAt(cursor))) {
      cursor++;
    }
    if (cursor >= len || source.charCodeAt(cursor) !== 0x3d /* '=' */) {
      return null;
    }
    cursor++;

    while (cursor < len && isJsWhitespace(source.charCodeAt(cursor))) {
      cursor++;
    }
    if (cursor >= len || source.charCodeAt(cursor) !== 0x5b /* '[' */) {
      return null;
    }

    arrayStart = cursor;
    break;
  }

  if (arrayStart === -1) return null;

  let depth = 0;
  let inString = false;
  let endIndex = -1;

  for (let i = arrayStart; i < len; i++) {
    const ch = source.charCodeAt(i);
    if (inString) {
      if (ch === 0x5c /* '\\' */) {
        i++; // Skip escaped character inside JSON string literal
      } else if (ch === 0x22 /* '"' */) {
        inString = false;
      }
      continue;
    }

    if (ch === 0x22 /* '"' */) {
      inString = true;
    } else if (ch === 0x5b /* '[' */) {
      depth++;
    } else if (ch === 0x5d /* ']' */) {
      depth--;
      if (depth === 0) {
        endIndex = i;
        break;
      }
    }
  }

  if (endIndex === -1) return null;
  return source.slice(arrayStart, endIndex + 1);
}

function collectTriggerStringsFromValue(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const nested: unknown = JSON.parse(trimmed);
        if (Array.isArray(nested)) {
          for (const item of nested) {
            if (typeof item === 'string') {
              const t = item.trim();
              if (t.length > 0) out.add(t);
            }
          }
          return;
        }
        if (isPlainObject(nested)) {
          for (const key of Object.keys(nested)) {
            const prop = getOwnSafeProp(nested, key);
            if (typeof prop === 'string') {
              const t = prop.trim();
              if (t.length > 0) out.add(t);
            }
          }
          return;
        }
      } catch {
        // Not valid nested JSON; fall through to treat as raw trigger string
      }
    }
    out.add(trimmed);
  }
}

function parseMppChoiceHelpCommandsWithReason(source: string): ParseResult {
  const arrayLiteral = slicePluginsArrayLiteral(source);
  if (arrayLiteral === null) {
    return {
      commands: DEFAULT_MPP_CHOICE_HELP_COMMANDS,
      warningReason: 'missing or malformed $plugins array',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(arrayLiteral);
  } catch {
    return {
      commands: DEFAULT_MPP_CHOICE_HELP_COMMANDS,
      warningReason: 'JSON parse error',
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      commands: DEFAULT_MPP_CHOICE_HELP_COMMANDS,
      warningReason: 'invalid plugin entry shape',
    };
  }

  const triggers = new Set<string>(DEFAULT_MPP_CHOICE_HELP_COMMANDS);

  for (const entry of parsed) {
    if (!isPlainObject(entry)) {
      return {
        commands: DEFAULT_MPP_CHOICE_HELP_COMMANDS,
        warningReason: 'invalid plugin entry shape',
      };
    }

    const name = getOwnSafeProp(entry, 'name');
    const status = getOwnSafeProp(entry, 'status');
    const parameters = getOwnSafeProp(entry, 'parameters');

    if (typeof name !== 'string' || typeof status !== 'boolean') {
      return {
        commands: DEFAULT_MPP_CHOICE_HELP_COMMANDS,
        warningReason: 'invalid plugin entry shape',
      };
    }

    if (name !== 'MPP_ChoiceEX' || !status) {
      continue;
    }

    if (parameters !== undefined && !isPlainObject(parameters)) {
      return {
        commands: DEFAULT_MPP_CHOICE_HELP_COMMANDS,
        warningReason: 'invalid plugin entry shape',
      };
    }

    if (isPlainObject(parameters)) {
      const candidateKeys = ['Event Comment', 'Help Comment', 'ChoiceHelp', 'choiceHelp'];
      for (const key of candidateKeys) {
        const val = getOwnSafeProp(parameters, key);
        if (val !== undefined) {
          collectTriggerStringsFromValue(val, triggers);
        }
      }
    }
  }

  return { commands: triggers };
}

/**
 * Pure parser that extracts configured `MPP_ChoiceEX` choice-help comment triggers
 * from `js/plugins.js` source without evaluating code or using backtracking regexes.
 */
export function parseMppChoiceHelpCommands(source: string): ReadonlySet<string> {
  return parseMppChoiceHelpCommandsWithReason(source).commands;
}

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * Performs TOCTOU-safe, read-only inspection of sibling `js/plugins.js` across
 * all four RPGM layouts to resolve `MPP_ChoiceEX` choice-help comment triggers.
 */
export async function loadMppChoiceHelpCommands(
  gameDir: string,
  layout: RpgmLayoutKind,
  options?: LoadMppChoiceHelpCommandsOptions
): Promise<ReadonlySet<string>> {
  const maxBytes = options?.maxBytes ?? MAX_PLUGINS_JS_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(`maxBytes must be a positive safe integer, got ${String(maxBytes)}`);
  }

  const lstatFn = options?.lstatFn ?? fs.lstat;
  const warnFn = options?.warnFn;
  const pluginsPath = path.join(gameDir, ...resolveContentRootSegments(layout), 'js', 'plugins.js');

  await assertContainedPath(gameDir, pluginsPath);

  try {
    const stats = await lstatFn(pluginsPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      emitFallbackWarning(warnFn, 'symlink or non-regular file');
      return DEFAULT_MPP_CHOICE_HELP_COMMANDS;
    }
  } catch (err) {
    if (isEnoent(err)) {
      return DEFAULT_MPP_CHOICE_HELP_COMMANDS;
    }
    throw err;
  }

  const openFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(pluginsPath, openFlags);
    const fileStats = await handle.stat();
    if (!fileStats.isFile()) {
      emitFallbackWarning(warnFn, 'symlink or non-regular file');
      return DEFAULT_MPP_CHOICE_HELP_COMMANDS;
    }
    if (fileStats.size > maxBytes) {
      emitFallbackWarning(warnFn, 'exceeded maxBytes limit');
      return DEFAULT_MPP_CHOICE_HELP_COMMANDS;
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const readLimit = maxBytes + 1;

    while (totalRead < readLimit) {
      const remaining = readLimit - totalRead;
      const chunkSize = Math.min(remaining, 64 * 1024);
      const chunk = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(chunk, 0, chunkSize, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        emitFallbackWarning(warnFn, 'exceeded maxBytes limit');
        return DEFAULT_MPP_CHOICE_HELP_COMMANDS;
      }
      chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }

    const source = Buffer.concat(chunks, totalRead).toString('utf8');
    const result = parseMppChoiceHelpCommandsWithReason(source);
    if (result.warningReason !== undefined) {
      emitFallbackWarning(warnFn, result.warningReason);
    }
    return result.commands;
  } catch (err) {
    if (isEnoent(err)) {
      return DEFAULT_MPP_CHOICE_HELP_COMMANDS;
    }
    const code = getErrnoCode(err);
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') {
      emitFallbackWarning(warnFn, 'symlink or non-regular file');
      return DEFAULT_MPP_CHOICE_HELP_COMMANDS;
    }
    throw err;
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {});
    }
  }
}
