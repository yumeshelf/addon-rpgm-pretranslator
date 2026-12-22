export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/** Must remain stateless (no `g` or `y` flag) because it is shared across modules. */
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export const MAX_MODEL_LENGTH = 1024;

export type ModelNameValidationResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Pure validator for LLM model names shared by CLI parsing and provider constructors.
 */
export function validateModelName(raw: string | undefined): ModelNameValidationResult {
  if (raw === undefined) {
    return { ok: false, reason: 'must be a non-empty string' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'must be a non-empty string' };
  }
  if (trimmed.length > MAX_MODEL_LENGTH) {
    return { ok: false, reason: `must be at most ${MAX_MODEL_LENGTH} characters` };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, reason: 'must not contain control characters' };
  }
  return { ok: true, value: trimmed };
}
