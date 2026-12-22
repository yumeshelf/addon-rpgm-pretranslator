import type { PipelineTranslationItem } from '../translate/pipeline.js';
import { CONTROL_CHAR_RE, FORBIDDEN_KEYS } from '../utils/validation.js';
import type { ExtractionUnit } from './extractor.js';

export const MAX_GLOSSARY_ENTRIES = 80;
export const MAX_GLOSSARY_CHARS = 2_000;
export const MAX_TERM_LENGTH = 40;

const SYSTEM_TERM_GROUPS: ReadonlySet<string> = new Set(['params', 'basic', 'commands']);

function isCleanStandaloneTerm(text: string): boolean {
  if (text.length === 0 || text.length > MAX_TERM_LENGTH) {
    return false;
  }
  if (text.trim().length === 0) {
    return false;
  }
  if (FORBIDDEN_KEYS.has(text)) {
    return false;
  }
  if (text.includes('\r') || text.includes('\n') || CONTROL_CHAR_RE.test(text)) {
    return false;
  }
  return true;
}

/**
 * Incrementally collects high-signal, bounded glossary candidates from
 * RPG Maker MV/MZ extraction units without extra disk reads.
 *
 * Priority order: Actors.json names/nicknames > speaker names > System.json core UI terms.
 */
export class GlossaryCollector {
  private readonly actors = new Set<string>();
  private readonly speakers = new Map<string, { isSpeakerTag: boolean }>();
  private readonly systemTerms = new Set<string>();

  add(fileName: string, units: readonly ExtractionUnit[]): void {
    for (const unit of units) {
      for (const sp of unit.shield.speakers) {
        if (sp.inner.tokens.length === 0 && isCleanStandaloneTerm(sp.inner.shielded)) {
          this.speakers.set(sp.inner.shielded, { isSpeakerTag: true });
        }
      }

      if (
        !unit.shield.bodyTranslatable ||
        unit.shield.body.tokens.length > 0 ||
        unit.shield.speakers.length > 0
      ) {
        continue;
      }

      const text = unit.shield.body.shielded;
      if (!isCleanStandaloneTerm(text)) {
        continue;
      }

      if (
        fileName === 'Actors.json' &&
        unit.kind === 'db-field' &&
        (unit.path[1] === 'name' || unit.path[1] === 'nickname')
      ) {
        this.actors.add(text);
        continue;
      }

      if (unit.kind === 'event-scalar' && unit.paramIndex === 4) {
        const existing = this.speakers.get(text);
        if (existing === undefined) {
          this.speakers.set(text, { isSpeakerTag: false });
        }
        continue;
      }

      if (fileName === 'System.json' && unit.kind === 'db-field') {
        const root = unit.path[0];
        if (root === 'currencyUnit') {
          this.systemTerms.add(text);
        } else if (
          root === 'terms' &&
          typeof unit.path[1] === 'string' &&
          SYSTEM_TERM_GROUPS.has(unit.path[1])
        ) {
          this.systemTerms.add(text);
        }
      }
    }
  }

  build(): PipelineTranslationItem[] {
    const out: PipelineTranslationItem[] = [];
    const seen = new Set<string>();
    let totalChars = 0;

    const pushTerm = (term: string, isSpeaker?: boolean): boolean => {
      if (out.length >= MAX_GLOSSARY_ENTRIES) {
        return false;
      }
      if (seen.has(term)) {
        return true;
      }
      if (totalChars + term.length > MAX_GLOSSARY_CHARS) {
        return true;
      }
      seen.add(term);
      totalChars += term.length;
      out.push({
        text: term,
        expectedTokenCount: 0,
        expectedSpeakerCount: 0,
        ...(isSpeaker === true ? { isSpeaker: true } : {}),
      });
      return true;
    };

    for (const term of this.actors) {
      if (!pushTerm(term, this.speakers.get(term)?.isSpeakerTag)) return out;
    }
    for (const [term, meta] of this.speakers) {
      if (!pushTerm(term, meta.isSpeakerTag)) return out;
    }
    for (const term of this.systemTerms) {
      if (!pushTerm(term)) return out;
    }

    return out;
  }
}

/**
 * Builds a null-prototype glossary dictionary from verified Pass 1 translations.
 * Omits missing, blank, unchanged, forbidden-key, or control-character entries.
 */
export function buildGlossaryMap(
  candidates: readonly PipelineTranslationItem[],
  translations: ReadonlyMap<string, string>
): Readonly<Record<string, string>> | undefined {
  const map = Object.create(null) as Record<string, string>;
  let count = 0;

  for (const candidate of candidates) {
    const source = candidate.text;
    if (FORBIDDEN_KEYS.has(source)) {
      continue;
    }
    const translated = translations.get(source);
    if (translated === undefined) {
      continue;
    }
    const trimmed = translated.trim();
    if (trimmed.length === 0 || trimmed === source.trim()) {
      continue;
    }
    if (translated.includes('\r') || translated.includes('\n') || CONTROL_CHAR_RE.test(translated)) {
      continue;
    }
    map[source] = translated;
    count += 1;
  }

  return count > 0 ? map : undefined;
}
