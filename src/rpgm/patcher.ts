import { FORBIDDEN_KEYS } from '../utils/validation.js';
import type { ExtractionUnit } from './extractor.js';
import type { WireMetadata } from './layout.js';
import { formatGameMessageAdd, formatPlugin356Text } from './plugin-commands.js';
import { unshieldSegment, type TranslatableShieldResult } from './token-shielder.js';
import { wordWrapShielded } from './word-wrap.js';

export type { WireMetadata };

export interface PatchGameJsonResult {
  readonly buffer: Buffer;
  readonly changed: boolean;
}

type DialogueBlockUnit = Extract<ExtractionUnit, { readonly kind: 'event-dialogue-block' }>;

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getAtPath(root: unknown, pathSegments: readonly (string | number)[]): unknown {
  let curr: unknown = root;
  for (const seg of pathSegments) {
    if (Array.isArray(curr)) {
      if (typeof seg !== 'number' || !Number.isInteger(seg) || seg < 0 || seg >= curr.length) {
        return undefined;
      }
      curr = curr[seg];
    } else if (isPlainObject(curr)) {
      if (
        typeof seg !== 'string' ||
        FORBIDDEN_KEYS.has(seg) ||
        !Object.prototype.hasOwnProperty.call(curr, seg)
      ) {
        return undefined;
      }
      curr = curr[seg];
    } else {
      return undefined;
    }
  }
  return curr;
}

function setAtPath(
  root: unknown,
  pathSegments: readonly (string | number)[],
  value: unknown
): boolean {
  if (pathSegments.length === 0) return false;
  let curr: unknown = root;
  for (let i = 0; i < pathSegments.length - 1; i++) {
    const seg = pathSegments[i];
    if (Array.isArray(curr)) {
      if (typeof seg !== 'number' || !Number.isInteger(seg) || seg < 0 || seg >= curr.length) {
        return false;
      }
      curr = curr[seg];
    } else if (isPlainObject(curr)) {
      if (
        typeof seg !== 'string' ||
        FORBIDDEN_KEYS.has(seg) ||
        !Object.prototype.hasOwnProperty.call(curr, seg)
      ) {
        return false;
      }
      curr = curr[seg];
    } else {
      return false;
    }
  }
  const last = pathSegments[pathSegments.length - 1];
  if (Array.isArray(curr)) {
    if (typeof last !== 'number' || !Number.isInteger(last) || last < 0 || last >= curr.length) {
      return false;
    }
    curr[last] = value;
    return true;
  }
  if (isPlainObject(curr)) {
    if (
      typeof last !== 'string' ||
      FORBIDDEN_KEYS.has(last) ||
      !Object.prototype.hasOwnProperty.call(curr, last)
    ) {
      return false;
    }
    curr[last] = value;
    return true;
  }
  return false;
}

function resolveTranslatedSpeakers(
  shield: TranslatableShieldResult,
  translations: ReadonlyMap<string, string>
): readonly {
  readonly placeholder: string;
  readonly prefix: string;
  readonly text: string;
  readonly suffix: string;
}[] {
  return shield.speakers.map((sp) => {
    const translatedInner = translations.get(sp.inner.shielded) ?? sp.inner.shielded;
    return {
      placeholder: sp.placeholder,
      prefix: sp.prefix,
      text: unshieldSegment(translatedInner, sp.inner),
      suffix: sp.suffix,
    };
  });
}

function resolveScalarTranslation(
  shield: TranslatableShieldResult,
  translations: ReadonlyMap<string, string>
): { readonly unchanged: true } | { readonly unchanged: false; readonly text: string } {
  const translatedBody = shield.bodyTranslatable
    ? (translations.get(shield.body.shielded) ?? shield.body.shielded)
    : shield.body.shielded;
  const bodyUnchanged = translatedBody === shield.body.shielded;
  const speakersUnchanged = shield.speakers.every(
    (sp) => (translations.get(sp.inner.shielded) ?? sp.inner.shielded) === sp.inner.shielded
  );

  if (bodyUnchanged && speakersUnchanged) {
    return { unchanged: true };
  }

  const translatedSpeakers = resolveTranslatedSpeakers(shield, translations);
  return {
    unchanged: false,
    text: unshieldSegment(translatedBody, shield.body, translatedSpeakers),
  };
}

/**
 * Patches extracted RPGM JSON units with translated strings, applying non-length-changing
 * scalar/choice edits before single-forward-pass O(M) `401` dialogue block rebuilds,
 * and re-serializes preserving original BOM, line endings, and JSON indentation.
 */
export function patchGameJson(
  parsedJson: unknown,
  units: readonly ExtractionUnit[],
  translations: ReadonlyMap<string, string>,
  wire: WireMetadata,
  maxLineWidth: number
): PatchGameJsonResult {
  const root = structuredClone(parsedJson);
  let changed = false;

  const dialogueBlocksByList = new Map<
    string,
    { readonly listPath: readonly (string | number)[]; readonly blocks: DialogueBlockUnit[] }
  >();

  // Phase 1: Non-length-changing patches (exhaustive ADT dispatch)
  for (const unit of units) {
    if (unit.kind === 'event-dialogue-block') {
      const key = JSON.stringify(unit.listPath);
      let group = dialogueBlocksByList.get(key);
      if (!group) {
        group = { listPath: unit.listPath, blocks: [] };
        dialogueBlocksByList.set(key, group);
      }
      group.blocks.push(unit);
      continue;
    }

    const resolved = resolveScalarTranslation(unit.shield, translations);
    if (resolved.unchanged) {
      continue;
    }

    switch (unit.kind) {
      case 'db-field': {
        const prev = getAtPath(root, unit.path);
        if (typeof prev === 'string' && prev !== resolved.text) {
          if (setAtPath(root, unit.path, resolved.text)) {
            changed = true;
          }
        }
        break;
      }
      case 'event-scalar': {
        const paramPath = [...unit.listPath, unit.commandIndex, 'parameters', unit.paramIndex];
        const prev = getAtPath(root, paramPath);
        if (typeof prev === 'string' && prev !== resolved.text) {
          if (setAtPath(root, paramPath, resolved.text)) {
            changed = true;
          }
        }
        break;
      }
      case 'event-choice': {
        const choicePath = [...unit.listPath, unit.commandIndex, 'parameters', 0, unit.choiceIndex];
        const prev = getAtPath(root, choicePath);
        if (typeof prev === 'string' && prev !== resolved.text) {
          if (setAtPath(root, choicePath, resolved.text)) {
            changed = true;
          }
        }
        break;
      }
      case 'event-plugin-357-arg': {
        if (FORBIDDEN_KEYS.has(unit.argKey)) break;
        const params3Path = [...unit.listPath, unit.commandIndex, 'parameters', 3];
        const params3 = getAtPath(root, params3Path);
        if (!isPlainObject(params3) || !Object.prototype.hasOwnProperty.call(params3, unit.argKey)) {
          break;
        }
        const argPath = [...params3Path, unit.argKey];
        const prev = params3[unit.argKey];
        if (typeof prev === 'string' && prev !== resolved.text) {
          if (setAtPath(root, argPath, resolved.text)) {
            changed = true;
          }
        }
        break;
      }
      case 'event-plugin-356-text': {
        const paramPath = [...unit.listPath, unit.commandIndex, 'parameters', 0];
        const prev = getAtPath(root, paramPath);
        const nextCmd = formatPlugin356Text(unit, resolved.text);
        if (typeof prev === 'string' && prev !== nextCmd) {
          if (setAtPath(root, paramPath, nextCmd)) {
            changed = true;
          }
        }
        break;
      }
      case 'event-script-message-add': {
        const paramPath = [...unit.listPath, unit.commandIndex, 'parameters', 0];
        const prev = getAtPath(root, paramPath);
        const nextCmd = formatGameMessageAdd(unit, resolved.text);
        if (typeof prev === 'string' && prev !== nextCmd) {
          if (setAtPath(root, paramPath, nextCmd)) {
            changed = true;
          }
        }
        break;
      }
      default: {
        const _exhaustive: never = unit;
        void _exhaustive;
        break;
      }
    }
  }

  // Phase 2: Length-changing 401 dialogue block rebuilds in a single O(M) forward pass per list
  for (const { listPath, blocks } of dialogueBlocksByList.values()) {
    const rawList = getAtPath(root, listPath);
    if (!Array.isArray(rawList)) continue;

    blocks.sort((a, b) => a.startIndex - b.startIndex);

    const newList: unknown[] = [];
    let cursor = 0;
    let listModified = false;

    for (const block of blocks) {
      while (cursor < block.startIndex && cursor < rawList.length) {
        newList.push(rawList[cursor]);
        cursor++;
      }

      const translatedBody = block.shield.bodyTranslatable
        ? (translations.get(block.shield.body.shielded) ?? block.shield.body.shielded)
        : block.shield.body.shielded;
      const bodyUnchanged = translatedBody === block.shield.body.shielded;
      const speakersUnchanged = block.shield.speakers.every(
        (sp) => (translations.get(sp.inner.shielded) ?? sp.inner.shielded) === sp.inner.shielded
      );

      if (bodyUnchanged && speakersUnchanged) {
        for (let k = 0; k < block.commandCount; k++) {
          newList.push(rawList[block.startIndex + k]);
        }
        cursor = block.startIndex + block.commandCount;
        continue;
      }

      const translatedSpeakers = resolveTranslatedSpeakers(block.shield, translations);
      const wrappedLines = wordWrapShielded(translatedBody, maxLineWidth);
      const finalLines = wrappedLines.map((line) =>
        unshieldSegment(line, block.shield.body, translatedSpeakers)
      );

      let blockDiffers = finalLines.length !== block.commandCount;
      if (!blockDiffers) {
        for (let k = 0; k < block.commandCount; k++) {
          const origCmd = rawList[block.startIndex + k] as
            | { readonly parameters?: readonly unknown[] }
            | undefined;
          if (origCmd?.parameters?.[0] !== finalLines[k]) {
            blockDiffers = true;
            break;
          }
        }
      }

      if (blockDiffers) {
        changed = true;
        listModified = true;
        for (const line of finalLines) {
          newList.push({
            code: block.commandCode,
            indent: block.indent,
            parameters: [line],
          });
        }
      } else {
        for (let k = 0; k < block.commandCount; k++) {
          newList.push(rawList[block.startIndex + k]);
        }
      }

      cursor = block.startIndex + block.commandCount;
    }

    while (cursor < rawList.length) {
      newList.push(rawList[cursor]);
      cursor++;
    }

    if (listModified) {
      setAtPath(root, listPath, newList);
    }
  }

  let serialized =
    wire.indent !== null ? JSON.stringify(root, null, wire.indent) : JSON.stringify(root);
  if (wire.lineEnding === '\r\n') {
    serialized = serialized.replace(/\n/g, '\r\n');
  }

  const bodyBuf = Buffer.from(serialized, 'utf8');
  const buffer = wire.hasBom ? Buffer.concat([UTF8_BOM, bodyBuf]) : bodyBuf;

  return { buffer, changed };
}
