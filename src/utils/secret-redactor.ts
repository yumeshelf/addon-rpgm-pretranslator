import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

export const MIN_REDACT_SECRET_LENGTH = 4;

export interface RedactorOptions {
  readonly secrets?: readonly string[];
  readonly sensitivePaths?: readonly string[];
  readonly platform?: NodeJS.Platform;
}

const AUTH_HEADER_RE = /Authorization["']?\s*[:=]\s*["']?[A-Za-z0-9_-]+\s+[^\s"',}]+/gi;
// Excludes quotes to avoid crossing JSON/quoted string boundaries; explicit secrets are already scrubbed by secretRegexes above.
const URL_USERINFO_RE = /(https?:\/\/)[^/\s?#"']+@/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:api[_-]?key|key|token|access[_-]?token|auth[_-]?key|secret)=)[^&#\s"']+/gi;
const GENERIC_WIN_USER_PATH_RE =
  /(?:file:\/\/\/|(?<![A-Za-z0-9_]))[A-Za-z]:(?:\\+|\/+)Users(?:\\+|\/+)[^\\/\s"']+/gi;
const GENERIC_MAC_USER_PATH_RE = /(?:file:\/\/)?\/Users\/[^/\s"']+/g;
const GENERIC_LINUX_USER_PATH_RE = /(?:file:\/\/)?\/home\/[^/\s"']+/g;

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildWindowsPathPattern(normalizedWinPath: string): RegExp {
  const parts = normalizedWinPath.split(/[\\/]+/).filter((part) => part.length > 0);
  const pattern = parts.map(escapeRegex).join('(?:\\\\+|\\/+)');
  return new RegExp(pattern, 'gi');
}

/**
 * Builds a reusable redaction function that strips explicit secrets (raw and
 * URL-encoded), Authorization headers, sensitive local paths (native, slash,
 * JSON-escaped, and `file://` URL forms), and generic OS user-profile segments.
 */
export function createSecretRedactor(options: RedactorOptions): (text: string) => string {
  const platform = options.platform ?? process.platform;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const caseInsensitive = platform === 'win32' || platform === 'darwin';

  const secretSet = new Set<string>();
  for (const raw of options.secrets ?? []) {
    const trimmed = raw.trim();
    if (trimmed.length < MIN_REDACT_SECRET_LENGTH) {
      continue;
    }
    secretSet.add(raw);
    secretSet.add(trimmed);
    try {
      const encoded = encodeURIComponent(raw);
      if (encoded.length >= MIN_REDACT_SECRET_LENGTH) {
        secretSet.add(encoded);
      }
    } catch {
      // Ignore URIError on malformed lone UTF-16 surrogates; raw needle still scrubs
    }
  }

  const secretRegexes = [...secretSet]
    .sort((a, b) => b.length - a.length)
    .map((needle) => new RegExp(escapeRegex(needle), 'g'));

  const normalizedPathSet = new Set<string>();
  for (const rawPath of options.sensitivePaths ?? []) {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) continue;

    const normalizedSep =
      platform === 'win32' ? trimmed.replace(/\//g, '\\') : trimmed.replace(/\\/g, '/');
    const nfc = normalizedSep.normalize('NFC');
    const root = pathImpl.parse(nfc).root;

    let stripped = nfc;
    while (stripped.length > root.length && (stripped.endsWith('\\') || stripped.endsWith('/'))) {
      stripped = stripped.slice(0, -1);
    }

    if (stripped.length === 0 || stripped === root) {
      continue;
    }
    normalizedPathSet.add(stripped);
  }

  const sortedPaths = [...normalizedPathSet].sort((a, b) => b.length - a.length);
  const pathRegexes: RegExp[] = [];
  const flags = caseInsensitive ? 'gi' : 'g';

  for (const sensitivePath of sortedPaths) {
    try {
      const fileUrl = pathToFileURL(sensitivePath, { windows: platform === 'win32' }).href;
      pathRegexes.push(new RegExp(escapeRegex(fileUrl), flags));
    } catch {
      // Ignore non-convertible path forms
    }

    if (platform === 'win32') {
      pathRegexes.push(buildWindowsPathPattern(sensitivePath));
    } else {
      pathRegexes.push(new RegExp(escapeRegex(sensitivePath), flags));
    }
  }

  return (text: string): string => {
    let out = platform === 'darwin' ? text.normalize('NFC') : text;

    for (const re of secretRegexes) {
      out = out.replace(re, '[REDACTED]');
    }

    out = out.replace(AUTH_HEADER_RE, 'Authorization: [REDACTED]');
    out = out.replace(URL_USERINFO_RE, '$1[REDACTED]@');
    out = out.replace(SENSITIVE_QUERY_PARAM_RE, '$1[REDACTED]');

    for (const re of pathRegexes) {
      out = out.replace(re, '[REDACTED_PATH]');
    }

    out = out.replace(GENERIC_WIN_USER_PATH_RE, '[REDACTED_PATH]');
    out = out.replace(GENERIC_MAC_USER_PATH_RE, '[REDACTED_PATH]');
    out = out.replace(GENERIC_LINUX_USER_PATH_RE, '[REDACTED_PATH]');

    return out;
  };
}
