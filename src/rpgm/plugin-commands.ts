import { FORBIDDEN_KEYS } from '../utils/validation.js';

export type Plugin356ParserKind = 'd-text' | 'common-popup' | 'info-display';

export interface ParsedPlugin356Text {
  readonly parserKind: Plugin356ParserKind;
  readonly prefix: string;
  readonly text: string;
  readonly suffix: string;
}

export interface ParsedGameMessageAdd {
  readonly leadingWhitespace: string;
  readonly quote: '"' | "'";
  readonly text: string;
  readonly trailing: string;
}

const MZ_PLUGIN_COMMAND_ALLOWLIST: ReadonlyMap<string, readonly string[]> = new Map([
  ['DTextPicture::dText', ['text']],
  ['TextPicture::set', ['text']],
  ['DarkPlasma_CharacterText::register', ['text']],
]);

const D_TEXT_PREFIX_RE = /^D_TEXT\s+/;
const INFO_DISPLAY_PREFIX_RE = /^インフォ表示\s+/;
const COMMON_POPUP_PREFIX_RE = /^CommonPopup\s+add\s+/;
const COMMON_POPUP_NEXT_OPTION_RE = /\s+[A-Za-z_][A-Za-z0-9_]*:/;
const TRAILING_CALL_RE = /^[ \t\f\v\u00a0]*;?[ \t\f\v\u00a0]*$/;
const DIGITS_ONLY_RE = /^\d+$/;
const HEX2_RE = /^[0-9A-Fa-f]{2}$/;
const HEX4_RE = /^[0-9A-Fa-f]{4}$/;
const HEX_ANY_RE = /^[0-9A-Fa-f]+$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHorizontalWhitespace(code: number): boolean {
  return (
    code === 0x20 || // space
    code === 0x09 || // tab
    code === 0x0c || // ff
    code === 0x0b || // vt
    code === 0xa0 || // nbsp
    code === 0xfeff // bom
  );
}

/**
 * Returns allowlisted string argument keys for an MZ `code 357` plugin command,
 * guarding `params[3]` against prototype pollution keys.
 */
export function getAllowedPlugin357ArgKeys(params: readonly unknown[]): readonly string[] {
  const pluginName = params[0];
  const commandName = params[1];
  const argsObj = params[3];

  if (typeof pluginName !== 'string' || typeof commandName !== 'string') {
    return [];
  }
  if (!isPlainRecord(argsObj)) {
    return [];
  }

  const allowlisted = MZ_PLUGIN_COMMAND_ALLOWLIST.get(`${pluginName}::${commandName}`);
  if (allowlisted === undefined) {
    return [];
  }

  const matched: string[] = [];
  for (const key of allowlisted) {
    if (FORBIDDEN_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(argsObj, key)) {
      continue;
    }
    if (typeof argsObj[key] === 'string') {
      matched.push(key);
    }
  }
  return matched;
}

/**
 * Strict prefix parser for allowlisted MV `code 356` display-text plugin commands:
 * `D_TEXT <text> [fontSize]`, `CommonPopup add text:<text> ...`, and `インフォ表示 <text>`.
 */
export function parsePlugin356Text(raw: string): ParsedPlugin356Text | null {
  const dTextMatch = D_TEXT_PREFIX_RE.exec(raw);
  if (dTextMatch !== null) {
    const prefix = dTextMatch[0];
    const rest = raw.slice(prefix.length);
    let end = rest.length;
    while (end > 0 && isHorizontalWhitespace(rest.charCodeAt(end - 1))) {
      end--;
    }
    const trailingWs = rest.slice(end);
    const body = rest.slice(0, end);
    if (body.length === 0) return null;

    // Preserve optional trailing numeric fontSize token
    let lastWs = body.length - 1;
    while (lastWs >= 0 && !isHorizontalWhitespace(body.charCodeAt(lastWs))) {
      lastWs--;
    }
    if (lastWs >= 0) {
      const lastToken = body.slice(lastWs + 1);
      if (DIGITS_ONLY_RE.test(lastToken)) {
        let beforeTokenEnd = lastWs;
        while (beforeTokenEnd > 0 && isHorizontalWhitespace(body.charCodeAt(beforeTokenEnd - 1))) {
          beforeTokenEnd--;
        }
        if (beforeTokenEnd > 0) {
          return {
            parserKind: 'd-text',
            prefix,
            text: body.slice(0, beforeTokenEnd),
            suffix: body.slice(beforeTokenEnd) + trailingWs,
          };
        }
      }
    }

    return {
      parserKind: 'd-text',
      prefix,
      text: body,
      suffix: trailingWs,
    };
  }

  const popupMatch = COMMON_POPUP_PREFIX_RE.exec(raw);
  if (popupMatch !== null) {
    const headerLen = popupMatch[0].length;
    const afterHeader = raw.slice(headerLen);
    let textKeyIdx = -1;
    if (afterHeader.startsWith('text:')) {
      textKeyIdx = headerLen;
    } else {
      const spaceTextIdx = afterHeader.indexOf(' text:');
      if (spaceTextIdx !== -1) {
        textKeyIdx = headerLen + spaceTextIdx + 1;
      }
    }
    if (textKeyIdx === -1) return null;

    const valueStart = textKeyIdx + 'text:'.length;
    const valueSlice = raw.slice(valueStart);
    const nextOpt = COMMON_POPUP_NEXT_OPTION_RE.exec(valueSlice);
    const text = nextOpt !== null ? valueSlice.slice(0, nextOpt.index) : valueSlice;
    const suffix = nextOpt !== null ? valueSlice.slice(nextOpt.index) : '';
    if (text.length === 0) return null;

    return {
      parserKind: 'common-popup',
      prefix: raw.slice(0, valueStart),
      text,
      suffix,
    };
  }

  const infoMatch = INFO_DISPLAY_PREFIX_RE.exec(raw);
  if (infoMatch !== null) {
    const prefix = infoMatch[0];
    const rest = raw.slice(prefix.length);
    let end = rest.length;
    while (end > 0 && isHorizontalWhitespace(rest.charCodeAt(end - 1))) {
      end--;
    }
    const text = rest.slice(0, end);
    if (text.length === 0) return null;

    return {
      parserKind: 'info-display',
      prefix,
      text,
      suffix: rest.slice(end),
    };
  }

  return null;
}

/**
 * Re-assembles a translated MV `code 356` command string, collapsing embedded
 * `\r`/`\n` so single-line MV plugin command argument boundaries remain valid.
 */
export function formatPlugin356Text(
  parts: { readonly prefix: string; readonly suffix: string },
  translatedText: string
): string {
  const sanitized = translatedText.replace(/[\r\n]+/g, ' ');
  return `${parts.prefix}${sanitized}${parts.suffix}`;
}

function hasUnpairedSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Fail-closed lexer for pure single-string-literal `$gameMessage.add("...")` /
 * `$gameMessage.add('...')` calls inside event scripts (`code 355` / `code 655`).
 */
export function parseGameMessageAdd(raw: string): ParsedGameMessageAdd | null {
  let pos = 0;
  const len = raw.length;

  while (pos < len && isHorizontalWhitespace(raw.charCodeAt(pos))) {
    pos++;
  }
  const leadingWhitespace = raw.slice(0, pos);

  const callee = '$gameMessage.add';
  if (!raw.startsWith(callee, pos)) return null;
  pos += callee.length;

  while (pos < len && isHorizontalWhitespace(raw.charCodeAt(pos))) {
    pos++;
  }
  if (pos >= len || raw.charCodeAt(pos) !== 0x28 /* '(' */) return null;
  pos++;

  while (pos < len && isHorizontalWhitespace(raw.charCodeAt(pos))) {
    pos++;
  }
  if (pos >= len) return null;

  const quoteChar = raw[pos];
  if (quoteChar !== '"' && quoteChar !== "'") return null;
  pos++;

  let decoded = '';
  let closed = false;

  while (pos < len) {
    const ch = raw[pos];
    const code = raw.charCodeAt(pos);

    if (code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) {
      return null;
    }

    if (ch === quoteChar) {
      pos++;
      closed = true;
      break;
    }

    if (ch === '\\') {
      pos++;
      if (pos >= len) return null;
      const esc = raw[pos];
      const escCode = raw.charCodeAt(pos);

      // Reject line continuations
      if (escCode === 0x0a || escCode === 0x0d || escCode === 0x2028 || escCode === 0x2029) {
        return null;
      }

      if (esc === '\\') {
        decoded += '\\';
      } else if (esc === "'") {
        decoded += "'";
      } else if (esc === '"') {
        decoded += '"';
      } else if (esc === 'n') {
        decoded += '\n';
      } else if (esc === 'r') {
        decoded += '\r';
      } else if (esc === 't') {
        decoded += '\t';
      } else if (esc === 'b') {
        decoded += '\b';
      } else if (esc === 'f') {
        decoded += '\f';
      } else if (esc === 'v') {
        decoded += '\v';
      } else if (esc === '0') {
        // Reject \0 followed by any ASCII digit [0-9]
        if (pos + 1 < len) {
          const nextCode = raw.charCodeAt(pos + 1);
          if (nextCode >= 0x30 && nextCode <= 0x39) {
            return null;
          }
        }
        decoded += '\u0000';
      } else if (esc >= '1' && esc <= '7') {
        // Reject legacy octal escapes
        return null;
      } else if (esc === 'x') {
        const hex = raw.slice(pos + 1, pos + 3);
        if (!HEX2_RE.test(hex)) return null;
        decoded += String.fromCharCode(parseInt(hex, 16));
        pos += 2;
      } else if (esc === 'u') {
        if (pos + 1 < len && raw[pos + 1] === '{') {
          const closeBrace = raw.indexOf('}', pos + 2);
          if (closeBrace === -1) return null;
          const hex = raw.slice(pos + 2, closeBrace);
          if (!HEX_ANY_RE.test(hex)) return null;
          const cp = parseInt(hex, 16);
          if (cp > 0x10ffff) return null;
          decoded += String.fromCodePoint(cp);
          pos = closeBrace;
        } else {
          const hex = raw.slice(pos + 1, pos + 5);
          if (!HEX4_RE.test(hex)) return null;
          decoded += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
        }
      } else {
        // Fail-closed: reject non-allowlisted escape sequences
        return null;
      }
      pos++;
      continue;
    }

    decoded += ch;
    pos++;
  }

  if (!closed) return null;
  if (hasUnpairedSurrogate(decoded)) return null;

  while (pos < len && isHorizontalWhitespace(raw.charCodeAt(pos))) {
    pos++;
  }
  if (pos >= len || raw.charCodeAt(pos) !== 0x29 /* ')' */) return null;
  pos++;

  const trailing = raw.slice(pos);
  if (!TRAILING_CALL_RE.test(trailing)) return null;

  return {
    leadingWhitespace,
    quote: quoteChar,
    text: decoded,
    trailing,
  };
}

/**
 * Escapes a translated string for safe embedding inside a single- or double-quoted
 * JS string literal, encoding NUL as `\u0000` (never `\0`) and escaping U+2028/U+2029.
 */
export function escapeJsStringLiteral(text: string, quote: '"' | "'"): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === quote) {
      out += `\\${quote}`;
    } else if (code === 0x0a) {
      out += '\\n';
    } else if (code === 0x0d) {
      out += '\\r';
    } else if (code === 0x09) {
      out += '\\t';
    } else if (code === 0x2028) {
      out += '\\u2028';
    } else if (code === 0x2029) {
      out += '\\u2029';
    } else if (code <= 0x1f) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Formats a translated string back into the original `$gameMessage.add(...)` call shape.
 */
export function formatGameMessageAdd(
  parts: {
    readonly leadingWhitespace: string;
    readonly quote: '"' | "'";
    readonly trailing: string;
  },
  translatedText: string
): string {
  return `${parts.leadingWhitespace}$gameMessage.add(${parts.quote}${escapeJsStringLiteral(translatedText, parts.quote)}${parts.quote})${parts.trailing}`;
}
