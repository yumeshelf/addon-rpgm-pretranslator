export const TARGET_LANG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,15}$/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

/**
 * Normalizes optional sourceLang: trims, maps empty/'auto' (case-insensitive) to 'auto',
 * validates explicit tags against TARGET_LANG_RE, and lowercases; throws RangeError on invalid input.
 * Cache filenames prefix explicit values with `src-` (`.src-${safeSourceLang}.json`), naturally
 * avoiding bare Windows reserved device names on that segment, whereas `sanitizeTargetLangSegment`
 * enforces reserved-device rejection directly for sidecar directories and cache filenames.
 */
export function normalizeSourceLang(raw?: string): string {
  if (raw === undefined) {
    return 'auto';
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'auto') {
    return 'auto';
  }
  if (!TARGET_LANG_RE.test(trimmed)) {
    throw new RangeError(
      `Invalid sourceLang "${raw}": must be "auto" or match /${TARGET_LANG_RE.source}/`
    );
  }
  return trimmed.toLowerCase();
}

/**
 * Validates and lowercases targetLang against trailing '.'/space (checked BEFORE .trim() so inputs
 * like 'en.' or 'en ' fail fast), TARGET_LANG_RE, and Windows reserved device names; throws RangeError on invalid input.
 */
export function sanitizeTargetLangSegment(raw: string): string {
  if (typeof raw !== 'string' || raw.endsWith('.') || raw.endsWith(' ')) {
    throw new RangeError(
      `Invalid targetLang "${String(raw)}": must not end with "." or space`
    );
  }
  const trimmed = raw.trim();
  if (!TARGET_LANG_RE.test(trimmed)) {
    throw new RangeError(
      `Invalid targetLang "${raw}": must match /${TARGET_LANG_RE.source}/`
    );
  }
  if (WINDOWS_RESERVED_DEVICE_RE.test(trimmed)) {
    throw new RangeError(
      `Invalid targetLang "${raw}": Windows reserved device names are not allowed`
    );
  }
  return trimmed.toLowerCase();
}
