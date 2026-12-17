export interface ShieldedSegment {
  readonly shielded: string;
  readonly tokens: readonly string[]; // index k -> ⟦Tk⟧
}

export interface ShieldedSpeaker {
  readonly placeholder: string; // '⟦S0⟧', '⟦S1⟧', ...
  readonly prefix: string; // e.g. '\\n<'
  readonly suffix: string; // '>'
  readonly inner: ShieldedSegment;
}

export type ShieldResult =
  | { readonly kind: 'skip' }
  | {
      readonly kind: 'translatable';
      readonly body: ShieldedSegment;
      readonly bodyTranslatable: boolean;
      readonly speakers: readonly ShieldedSpeaker[];
    };

export type TranslatableShieldResult = Extract<ShieldResult, { readonly kind: 'translatable' }>;

export interface VerifyPlaceholderOptions {
  readonly rejectChoicePluginSyntax?: boolean;
  readonly rejectSpeakerDelimiters?: boolean;
}

const SPEAKER_WRAPPER_RE = /(\\(?:n|N|nr|nc|nl)<)([^>]*)>/g;
const BACKSLASH_FULL_RE = /\\(?:[A-Za-z_]+\[[^\]]*\]|[.${}|!><^\\]|[A-Za-z])/g;
const BACKSLASH_NON_BRACKET_RE = /\\(?:[.${}|!><^\\]|[A-Za-z])/g;
const FORMAT_SPECIFIER_RE = /%[1-9]\d*/g;

const UNSHIELDED_BRACKET_ESCAPE_RE = /\\[A-Za-z_]+\[[^\]]*\]/;
const CHOICE_IF_EN_RE = /(?:^|[\s⟧])(?:if|en)\([^)]*\)/i;
const CHOICE_DOUBLE_ANGLE_RE = /<<(?:[^<>]|<(?!<)|>(?!>))+>>/;
const CHOICE_DOUBLE_ANGLE_GLOBAL_RE = /<<(?:[^<>]|<(?!<)|>(?!>))+>>/g;
const CHOICE_COLON_TAG_RE = /<[A-Za-z0-9_]+:[^>]+>/;
const CHOICE_COLON_TAG_GLOBAL_RE = /<[A-Za-z0-9_]+:[^>]+>/g;
const CHOICE_IF_EN_RUN_RE = /(^|[\s⟧])((?:(?:if|en)\([^)]*\))+)/gi;
const CHOICE_IF_EN_TOKEN_RE = /(?:if|en)\([^)]*\)/gi;

const PLACEHOLDER_GLOBAL_RE = /⟦[TS]\d+⟧/g;
const SPEAKER_DELIMITER_RE = /[\r\n>]/;

function hasTranslatableProse(shielded: string): boolean {
  return shielded.replace(PLACEHOLDER_GLOBAL_RE, '').trim().length > 0;
}

function hasUnshieldedBracketEscape(text: string): boolean {
  const lastClose = text.lastIndexOf(']');
  return lastClose !== -1 && UNSHIELDED_BRACKET_ESCAPE_RE.test(text.slice(0, lastClose + 1));
}

function hasUnshieldedChoicePluginSyntax(text: string): boolean {
  const lastParen = text.lastIndexOf(')');
  if (lastParen !== -1 && CHOICE_IF_EN_RE.test(text.slice(0, lastParen + 1))) return true;
  if (CHOICE_DOUBLE_ANGLE_RE.test(text)) return true;
  const lastGt = text.lastIndexOf('>');
  if (lastGt !== -1 && CHOICE_COLON_TAG_RE.test(text.slice(0, lastGt + 1))) return true;
  return false;
}

function shieldBackslashEscapes(text: string, tokens: string[]): string {
  const lastBracket = text.lastIndexOf(']');
  if (lastBracket === -1) {
    return text.replace(BACKSLASH_NON_BRACKET_RE, (tok) => {
      const idx = tokens.length;
      tokens.push(tok);
      return `⟦T${idx}⟧`;
    });
  }

  const head = text.slice(0, lastBracket + 1).replace(BACKSLASH_FULL_RE, (tok) => {
    const idx = tokens.length;
    tokens.push(tok);
    return `⟦T${idx}⟧`;
  });
  const tail = text.slice(lastBracket + 1).replace(BACKSLASH_NON_BRACKET_RE, (tok) => {
    const idx = tokens.length;
    tokens.push(tok);
    return `⟦T${idx}⟧`;
  });
  return head + tail;
}

function shieldFormatSpecifiers(text: string, tokens: string[]): string {
  return text.replace(FORMAT_SPECIFIER_RE, (tok) => {
    const idx = tokens.length;
    tokens.push(tok);
    return `⟦T${idx}⟧`;
  });
}

function expandNestedPlaceholders(
  rawToken: string,
  tokens: readonly string[],
  speakers: readonly ShieldedSpeaker[]
): string {
  if (!rawToken.includes('⟦')) return rawToken;
  return rawToken.replace(/⟦([TS])(\d+)⟧/g, (full, kind: string, rawIdx: string) => {
    const idx = Number(rawIdx);
    if (String(idx) !== rawIdx) return full;
    if (kind === 'T') {
      return idx >= 0 && idx < tokens.length ? tokens[idx] : full;
    }
    const sp = speakers[idx];
    return sp ? `${sp.prefix}${unshieldSegment(sp.inner.shielded, sp.inner)}${sp.suffix}` : full;
  });
}

/**
 * Shields RPG Maker MV/MZ escape codes, format specifiers, speaker name wrappers,
 * and (in 'choice' context) conditional choice plugin syntax in strict O(L) linear time.
 */
export function shieldText(raw: string, context: 'dialogue' | 'choice' | 'db'): ShieldResult {
  const tokens: string[] = [];
  const speakers: ShieldedSpeaker[] = [];
  let text = raw;

  // Pass 1: Speaker tag wrapper (\n<...>, \N<...>, \nr<...>, \nc<...>, \nl<...>)
  const lastSpeakerGt = text.lastIndexOf('>');
  if (lastSpeakerGt !== -1) {
    const head = text
      .slice(0, lastSpeakerGt + 1)
      .replace(SPEAKER_WRAPPER_RE, (full, prefix: string, innerRaw: string) => {
        const innerTokens: string[] = [];
        let innerShielded = shieldBackslashEscapes(innerRaw, innerTokens);
        innerShielded = shieldFormatSpecifiers(innerShielded, innerTokens);

        if (hasTranslatableProse(innerShielded)) {
          const idx = speakers.length;
          const placeholder = `⟦S${idx}⟧`;
          speakers.push({
            placeholder,
            prefix,
            suffix: '>',
            inner: { shielded: innerShielded, tokens: innerTokens },
          });
          return placeholder;
        }

        const idx = tokens.length;
        tokens.push(full);
        return `⟦T${idx}⟧`;
      });
    text = head + text.slice(lastSpeakerGt + 1);
  }

  // Pass 2: Backslash escape codes
  text = shieldBackslashEscapes(text, tokens);

  // Pass 3: Format specifiers (%1, %2, ...)
  text = shieldFormatSpecifiers(text, tokens);

  if (context === 'choice') {
    // Pass 4: Choice <<...>> and <tag:...> syntax (strictly before if(...)/en(...))
    text = text.replace(CHOICE_DOUBLE_ANGLE_GLOBAL_RE, (tok) => {
      const idx = tokens.length;
      tokens.push(expandNestedPlaceholders(tok, tokens, speakers));
      return `⟦T${idx}⟧`;
    });

    const lastChoiceGt = text.lastIndexOf('>');
    if (lastChoiceGt !== -1) {
      const head = text.slice(0, lastChoiceGt + 1).replace(CHOICE_COLON_TAG_GLOBAL_RE, (tok) => {
        const idx = tokens.length;
        tokens.push(expandNestedPlaceholders(tok, tokens, speakers));
        return `⟦T${idx}⟧`;
      });
      text = head + text.slice(lastChoiceGt + 1);
    }

    // Pass 5: Choice if(...)/en(...) prefix single-pass replacement (strictly last)
    const lastParen = text.lastIndexOf(')');
    if (lastParen !== -1) {
      const head = text.slice(0, lastParen + 1);
      const tail = text.slice(lastParen + 1);
      text =
        head.replace(CHOICE_IF_EN_RUN_RE, (_, lead: string, run: string) => {
          return (
            lead +
            run.replace(CHOICE_IF_EN_TOKEN_RE, (tok: string) => {
              const idx = tokens.length;
              tokens.push(expandNestedPlaceholders(tok, tokens, speakers));
              return `⟦T${idx}⟧`;
            })
          );
        }) + tail;
    }
  }

  // Pass 6: Compaction & strictly monotonic left-to-right renumbering
  const compactedTokens: string[] = [];
  const compactedSpeakers: ShieldedSpeaker[] = [];
  if (tokens.length > 0 || speakers.length > 0) {
    text = text.replace(/⟦([TS])(\d+)⟧/g, (full, kind: string, rawIdx: string) => {
      const oldIdx = Number(rawIdx);
      if (String(oldIdx) !== rawIdx) return full;
      if (kind === 'T') {
        if (oldIdx < 0 || oldIdx >= tokens.length) return full;
        const newIdx = compactedTokens.length;
        compactedTokens.push(tokens[oldIdx]);
        return `⟦T${newIdx}⟧`;
      }
      if (oldIdx < 0 || oldIdx >= speakers.length) return full;
      const newIdx = compactedSpeakers.length;
      const placeholder = `⟦S${newIdx}⟧`;
      compactedSpeakers.push({ ...speakers[oldIdx], placeholder });
      return placeholder;
    });
  }

  const bodyTranslatable = hasTranslatableProse(text);
  if (!bodyTranslatable && compactedSpeakers.length === 0) {
    return { kind: 'skip' };
  }

  return {
    kind: 'translatable',
    body: { shielded: text, tokens: compactedTokens },
    bodyTranslatable,
    speakers: compactedSpeakers,
  };
}

/**
 * Verifies translated output contains non-whitespace prose outside placeholders,
 * preserves exact canonical multiset equality of ⟦T0⟧..⟦T(n-1)⟧ and ⟦S0⟧..⟦S(m-1)⟧,
 * and contains no newly synthesized unshielded control syntax.
 */
export function verifyShieldedPlaceholders(
  translated: string,
  expectedTokenCount: number,
  expectedSpeakerCount = 0,
  options?: VerifyPlaceholderOptions
): boolean {
  if (expectedTokenCount < 0 || expectedSpeakerCount < 0) {
    return false;
  }

  if (translated.replace(PLACEHOLDER_GLOBAL_RE, '').trim().length === 0) {
    return false;
  }

  const seenTokens = new Uint8Array(expectedTokenCount);
  const seenSpeakers = new Uint8Array(expectedSpeakerCount);
  let matchedTokens = 0;
  let matchedSpeakers = 0;

  const placeholderRe = /⟦([TS])(\d+)⟧/g;
  let match: RegExpExecArray | null;
  while ((match = placeholderRe.exec(translated)) !== null) {
    const kind = match[1];
    const rawIdx = match[2];
    const idx = Number(rawIdx);
    if (String(idx) !== rawIdx) {
      return false;
    }

    if (kind === 'T') {
      if (idx < 0 || idx >= expectedTokenCount || seenTokens[idx] !== 0) {
        return false;
      }
      seenTokens[idx] = 1;
      matchedTokens++;
    } else {
      if (idx < 0 || idx >= expectedSpeakerCount || seenSpeakers[idx] !== 0) {
        return false;
      }
      seenSpeakers[idx] = 1;
      matchedSpeakers++;
    }
  }

  if (matchedTokens !== expectedTokenCount || matchedSpeakers !== expectedSpeakerCount) {
    return false;
  }

  if (hasUnshieldedBracketEscape(translated)) {
    return false;
  }

  if (options?.rejectChoicePluginSyntax === true && hasUnshieldedChoicePluginSyntax(translated)) {
    return false;
  }

  if (options?.rejectSpeakerDelimiters === true && SPEAKER_DELIMITER_RE.test(translated)) {
    return false;
  }

  return true;
}

/**
 * Restores shielded ⟦Tk⟧ and ⟦Sk⟧ placeholders in a single pass without JS
 * `$`-replacement-pattern interpretation. Callers passing `translatedSpeakers`
 * MUST pass already-unshielded speaker text.
 */
export function unshieldSegment(
  translatedText: string,
  segment: ShieldedSegment,
  translatedSpeakers?: readonly {
    readonly placeholder: string;
    readonly prefix: string;
    readonly text: string;
    readonly suffix: string;
  }[]
): string {
  if (!translatedText.includes('⟦')) {
    return translatedText;
  }

  let speakerMap:
    | Map<string, { readonly prefix: string; readonly text: string; readonly suffix: string }>
    | undefined;
  if (translatedSpeakers && translatedSpeakers.length > 0) {
    speakerMap = new Map();
    for (const sp of translatedSpeakers) {
      speakerMap.set(sp.placeholder, sp);
    }
  }

  return translatedText.replace(/⟦([TS])(\d+)⟧/g, (full, kind: string, rawIdx: string) => {
    const idx = Number(rawIdx);
    if (String(idx) !== rawIdx) {
      return full;
    }
    if (kind === 'T') {
      return idx >= 0 && idx < segment.tokens.length ? segment.tokens[idx] : full;
    }
    const sp = speakerMap?.get(full);
    return sp ? `${sp.prefix}${sp.text}${sp.suffix}` : full;
  });
}
