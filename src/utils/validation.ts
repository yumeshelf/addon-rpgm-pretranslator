export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/** Must remain stateless (no `g` or `y` flag) because it is shared across modules. */
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
