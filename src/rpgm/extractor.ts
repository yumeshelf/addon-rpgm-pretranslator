import { FORBIDDEN_KEYS } from '../utils/validation.js';
import {
  getAllowedPlugin357ArgKeys,
  parseGameMessageAdd,
  parsePlugin356Text,
  type Plugin356ParserKind,
} from './plugin-commands.js';
import { DEFAULT_MPP_CHOICE_HELP_COMMANDS } from './plugins-config.js';
import { shieldText, type TranslatableShieldResult } from './token-shielder.js';

export interface ExtractFromGameJsonOptions {
  readonly choiceHelpCommands?: ReadonlySet<string>;
}

export type ExtractionUnit =
  | {
      readonly kind: 'db-field';
      readonly path: readonly (string | number)[];
      readonly shield: TranslatableShieldResult;
    }
  | {
      readonly kind: 'event-scalar';
      readonly listPath: readonly (string | number)[];
      readonly commandIndex: number;
      readonly paramIndex: number;
      readonly shield: TranslatableShieldResult;
    }
  | {
      readonly kind: 'event-choice';
      readonly listPath: readonly (string | number)[];
      readonly commandIndex: number;
      readonly choiceIndex: number;
      readonly shield: TranslatableShieldResult;
    }
  | {
      readonly kind: 'event-dialogue-block';
      readonly commandCode: 401 | 408;
      readonly listPath: readonly (string | number)[];
      readonly startIndex: number;
      readonly commandCount: number;
      readonly indent: number;
      readonly shield: TranslatableShieldResult;
    }
  | {
      readonly kind: 'event-plugin-357-arg';
      readonly listPath: readonly (string | number)[];
      readonly commandIndex: number;
      readonly argKey: string;
      readonly shield: TranslatableShieldResult;
    }
  | {
      readonly kind: 'event-plugin-356-text';
      readonly listPath: readonly (string | number)[];
      readonly commandIndex: number;
      readonly parserKind: Plugin356ParserKind;
      readonly prefix: string;
      readonly suffix: string;
      readonly shield: TranslatableShieldResult;
    }
  | {
      readonly kind: 'event-script-message-add';
      readonly listPath: readonly (string | number)[];
      readonly commandIndex: number;
      readonly leadingWhitespace: string;
      readonly quote: '"' | "'";
      readonly trailing: string;
      readonly shield: TranslatableShieldResult;
    };

const DB_ROW_FILES: ReadonlySet<string> = new Set([
  'Actors.json',
  'Classes.json',
  'Skills.json',
  'Items.json',
  'Weapons.json',
  'Armors.json',
  'Enemies.json',
  'States.json',
]);

const DB_ROW_FIELDS: readonly string[] = [
  'name',
  'nickname',
  'profile',
  'description',
  'message1',
  'message2',
  'message3',
  'message4',
];

const SYSTEM_SCALAR_FIELDS: readonly string[] = ['gameTitle', 'currencyUnit'];
const SYSTEM_ARRAY_FIELDS: readonly string[] = [
  'armorTypes',
  'elements',
  'equipTypes',
  'skillTypes',
  'weaponTypes',
];
const SYSTEM_TERMS_ARRAY_FIELDS: readonly string[] = ['basic', 'commands', 'params'];

const MAP_FILE_RE = /^Map\d+\.json$/;
const OPENING_QUOTE_AFTER_ESCAPES_RE =
  /^(?:\s|\\(?:[A-Za-z_]+\[[^\]]*\]|[.${}|!><^\\]|[A-Za-z]))*[「『（]/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function joinContiguousProseLines(lines: readonly string[]): string {
  let out = '';
  for (const line of lines) {
    if (out.length === 0) {
      out = line;
      continue;
    }
    const needsSpace = /[A-Za-z0-9,.;:!?]$/.test(out) && /^[A-Za-z0-9]/.test(line);
    out += needsSpace ? ` ${line}` : line;
  }
  return out;
}

function pushDbField(
  units: ExtractionUnit[],
  fieldPath: readonly (string | number)[],
  raw: unknown
): void {
  if (typeof raw !== 'string') return;
  const shield = shieldText(raw, 'db');
  if (shield.kind === 'translatable') {
    units.push({ kind: 'db-field', path: fieldPath, shield });
  }
}

function extractSystemJson(parsedJson: unknown, units: ExtractionUnit[]): void {
  if (!isPlainRecord(parsedJson)) return;

  for (const field of SYSTEM_SCALAR_FIELDS) {
    pushDbField(units, [field], parsedJson[field]);
  }

  for (const field of SYSTEM_ARRAY_FIELDS) {
    const arr = parsedJson[field];
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i < arr.length; i++) {
      pushDbField(units, [field, i], arr[i]);
    }
  }

  const terms = parsedJson['terms'];
  if (!isPlainRecord(terms)) return;

  for (const field of SYSTEM_TERMS_ARRAY_FIELDS) {
    const arr = terms[field];
    if (!Array.isArray(arr)) continue;
    for (let i = 0; i < arr.length; i++) {
      pushDbField(units, ['terms', field, i], arr[i]);
    }
  }

  const messages = terms['messages'];
  if (isPlainRecord(messages)) {
    for (const key of Object.keys(messages)) {
      if (FORBIDDEN_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(messages, key)) {
        continue;
      }
      pushDbField(units, ['terms', 'messages', key], messages[key]);
    }
  }
}

function extractDbRowArray(parsedJson: unknown, units: ExtractionUnit[]): void {
  if (!Array.isArray(parsedJson)) return;

  for (let i = 0; i < parsedJson.length; i++) {
    const row = parsedJson[i];
    if (!isPlainRecord(row)) continue;
    for (const field of DB_ROW_FIELDS) {
      pushDbField(units, [i, field], row[field]);
    }
  }
}

interface Valid401Entry {
  readonly index: number;
  readonly indent: number;
  readonly text: string;
}

function read401Entry(cmd: unknown, index: number, expectedCode: 401 | 408): Valid401Entry | null {
  if (!isPlainRecord(cmd)) return null;
  if (cmd['code'] !== expectedCode) return null;
  const params = cmd['parameters'];
  if (!Array.isArray(params) || typeof params[0] !== 'string') return null;
  const indent = typeof cmd['indent'] === 'number' ? cmd['indent'] : 0;
  return { index, indent, text: params[0] };
}

function startsWithOpeningQuote(line: string): boolean {
  return OPENING_QUOTE_AFTER_ESCAPES_RE.test(line);
}

function isStandaloneSpeakerTagLine(line: string): TranslatableShieldResult | null {
  const shielded = shieldText(line, 'dialogue');
  if (
    shielded.kind === 'translatable' &&
    !shielded.bodyTranslatable &&
    shielded.speakers.length > 0
  ) {
    return shielded;
  }
  return null;
}

function flushProseBlock(
  units: ExtractionUnit[],
  listPath: readonly (string | number)[],
  commandCode: 401 | 408,
  startIndex: number,
  indent: number,
  lines: readonly string[]
): void {
  if (lines.length === 0) return;
  const joined = joinContiguousProseLines(lines);
  const shield = shieldText(joined, 'dialogue');
  if (shield.kind === 'translatable') {
    units.push({
      kind: 'event-dialogue-block',
      commandCode,
      listPath,
      startIndex,
      commandCount: lines.length,
      indent,
      shield,
    });
  }
}

function extract401Run(
  listPath: readonly (string | number)[],
  commandCode: 401 | 408,
  run: readonly Valid401Entry[],
  units: ExtractionUnit[]
): void {
  let accStart = -1;
  let accLines: string[] = [];
  const indent = run[0].indent;

  const flush = (): void => {
    if (accLines.length > 0) {
      flushProseBlock(units, listPath, commandCode, accStart, indent, accLines);
      accStart = -1;
      accLines = [];
    }
  };

  for (let k = 0; k < run.length; k++) {
    const entry = run[k];

    // Split on blank spacer lines
    if (entry.text.trim().length === 0) {
      flush();
      continue;
    }

    // Standalone \n<...> speaker tag with bodyTranslatable === false
    const standaloneTag = isStandaloneSpeakerTagLine(entry.text);
    if (standaloneTag !== null) {
      flush();
      units.push({
        kind: 'event-dialogue-block',
        commandCode,
        listPath,
        startIndex: entry.index,
        commandCount: 1,
        indent,
        shield: standaloneTag,
      });
      continue;
    }

    // Standalone speaker prefix line immediately preceding a quoted dialogue line
    const nextEntry = k + 1 < run.length ? run[k + 1] : null;
    if (
      nextEntry !== null &&
      nextEntry.text.trim().length > 0 &&
      !startsWithOpeningQuote(entry.text) &&
      startsWithOpeningQuote(nextEntry.text)
    ) {
      flush();
      flushProseBlock(units, listPath, commandCode, entry.index, indent, [entry.text]);
      continue;
    }

    if (accLines.length === 0) {
      accStart = entry.index;
    }
    accLines.push(entry.text);
  }

  flush();
}

function extractEventList(
  listPath: readonly (string | number)[],
  list: unknown,
  units: ExtractionUnit[],
  choiceHelpCommands: ReadonlySet<string>
): void {
  if (!Array.isArray(list)) return;

  let i = 0;
  while (i < list.length) {
    const cmd = list[i];
    if (!isPlainRecord(cmd)) {
      i++;
      continue;
    }

    const code = cmd['code'];
    const params = cmd['parameters'];
    if (typeof code !== 'number' || !Array.isArray(params)) {
      i++;
      continue;
    }

    if (code === 401) {
      const first = read401Entry(cmd, i, 401);
      if (first === null) {
        i++;
        continue;
      }

      const run: Valid401Entry[] = [first];
      let j = i + 1;
      while (j < list.length) {
        const next = read401Entry(list[j], j, 401);
        if (next === null || next.indent !== first.indent) {
          break;
        }
        run.push(next);
        j++;
      }

      extract401Run(listPath, 401, run, units);
      i = j;
      continue;
    }

    if (code === 108) {
      const sentinel = params[0];
      const sentinelIndent = typeof cmd['indent'] === 'number' ? cmd['indent'] : 0;
      if (typeof sentinel === 'string' && choiceHelpCommands.has(sentinel.trim())) {
        const run: Valid401Entry[] = [];
        let j = i + 1;
        while (j < list.length) {
          const next = read401Entry(list[j], j, 408);
          if (next === null || next.indent !== sentinelIndent) {
            break;
          }
          run.push(next);
          j++;
        }
        if (run.length > 0) {
          extract401Run(listPath, 408, run, units);
        }
        i = j;
        continue;
      }
      i++;
      continue;
    }

    if (code === 101) {
      const speakerName = params[4];
      if (typeof speakerName === 'string') {
        const shield = shieldText(speakerName, 'dialogue');
        if (shield.kind === 'translatable') {
          units.push({
            kind: 'event-scalar',
            listPath,
            commandIndex: i,
            paramIndex: 4,
            shield,
          });
        }
      }
    } else if (code === 405) {
      const line = params[0];
      if (typeof line === 'string') {
        const shield = shieldText(line, 'dialogue');
        if (shield.kind === 'translatable') {
          units.push({
            kind: 'event-scalar',
            listPath,
            commandIndex: i,
            paramIndex: 0,
            shield,
          });
        }
      }
    } else if (code === 102) {
      const choices = params[0];
      if (Array.isArray(choices)) {
        for (let choiceIndex = 0; choiceIndex < choices.length; choiceIndex++) {
          const choice = choices[choiceIndex];
          if (typeof choice !== 'string') continue;
          const shield = shieldText(choice, 'choice');
          if (shield.kind === 'translatable') {
            units.push({
              kind: 'event-choice',
              listPath,
              commandIndex: i,
              choiceIndex,
              shield,
            });
          }
        }
      }
    } else if (code === 320 || code === 324 || code === 325) {
      const val = params[1];
      if (typeof val === 'string') {
        const shield = shieldText(val, 'db');
        if (shield.kind === 'translatable') {
          units.push({
            kind: 'event-scalar',
            listPath,
            commandIndex: i,
            paramIndex: 1,
            shield,
          });
        }
      }
    } else if (code === 357) {
      const argKeys = getAllowedPlugin357ArgKeys(params);
      if (argKeys.length > 0 && isPlainRecord(params[3])) {
        const argsObj = params[3];
        for (const argKey of argKeys) {
          const val = argsObj[argKey];
          if (typeof val !== 'string') continue;
          const shield = shieldText(val, 'dialogue');
          if (shield.kind === 'translatable') {
            units.push({
              kind: 'event-plugin-357-arg',
              listPath,
              commandIndex: i,
              argKey,
              shield,
            });
          }
        }
      }
    } else if (code === 356) {
      const rawCmd = params[0];
      if (typeof rawCmd === 'string') {
        const parsed = parsePlugin356Text(rawCmd);
        if (parsed !== null) {
          const shield = shieldText(parsed.text, 'dialogue');
          if (shield.kind === 'translatable') {
            units.push({
              kind: 'event-plugin-356-text',
              listPath,
              commandIndex: i,
              parserKind: parsed.parserKind,
              prefix: parsed.prefix,
              suffix: parsed.suffix,
              shield,
            });
          }
        }
      }
    } else if (code === 355 || code === 655) {
      const line = params[0];
      if (typeof line === 'string') {
        const parsed = parseGameMessageAdd(line);
        if (parsed !== null) {
          const shield = shieldText(parsed.text, 'dialogue');
          if (shield.kind === 'translatable') {
            units.push({
              kind: 'event-script-message-add',
              listPath,
              commandIndex: i,
              leadingWhitespace: parsed.leadingWhitespace,
              quote: parsed.quote,
              trailing: parsed.trailing,
              shield,
            });
          }
        }
      }
    }

    i++;
  }
}

/**
 * Extracts all strictly whitelisted, translatable text units from a parsed
 * RPG Maker MV/MZ JSON file, filtering out non-translatable `{ kind: 'skip' }` entries.
 */
export function extractFromGameJson(
  fileName: string,
  parsedJson: unknown,
  options?: ExtractFromGameJsonOptions
): ExtractionUnit[] {
  const units: ExtractionUnit[] = [];
  const choiceHelpCommands = options?.choiceHelpCommands ?? DEFAULT_MPP_CHOICE_HELP_COMMANDS;

  if (fileName === 'System.json') {
    extractSystemJson(parsedJson, units);
    return units;
  }

  if (fileName === 'MapInfos.json') {
    if (!Array.isArray(parsedJson)) return units;
    for (let i = 0; i < parsedJson.length; i++) {
      const entry = parsedJson[i];
      if (!isPlainRecord(entry)) continue;
      pushDbField(units, [i, 'name'], entry['name']);
    }
    return units;
  }

  if (DB_ROW_FILES.has(fileName)) {
    extractDbRowArray(parsedJson, units);
    return units;
  }

  if (fileName === 'CommonEvents.json') {
    if (!Array.isArray(parsedJson)) return units;
    for (let i = 0; i < parsedJson.length; i++) {
      const entry = parsedJson[i];
      if (!isPlainRecord(entry)) continue;
      extractEventList([i, 'list'], entry['list'], units, choiceHelpCommands);
    }
    return units;
  }

  if (fileName === 'Troops.json') {
    if (!Array.isArray(parsedJson)) return units;
    for (let i = 0; i < parsedJson.length; i++) {
      const troop = parsedJson[i];
      if (!isPlainRecord(troop)) continue;
      const pages = troop['pages'];
      if (!Array.isArray(pages)) continue;
      for (let p = 0; p < pages.length; p++) {
        const page = pages[p];
        if (!isPlainRecord(page)) continue;
        extractEventList([i, 'pages', p, 'list'], page['list'], units, choiceHelpCommands);
      }
    }
    return units;
  }

  if (MAP_FILE_RE.test(fileName)) {
    if (!isPlainRecord(parsedJson)) return units;
    pushDbField(units, ['displayName'], parsedJson['displayName']);
    const events = parsedJson['events'];
    if (!Array.isArray(events)) return units;
    for (let ei = 0; ei < events.length; ei++) {
      const ev = events[ei];
      if (!isPlainRecord(ev)) continue;
      const pages = ev['pages'];
      if (!Array.isArray(pages)) continue;
      for (let pi = 0; pi < pages.length; pi++) {
        const page = pages[pi];
        if (!isPlainRecord(page)) continue;
        extractEventList(
          ['events', ei, 'pages', pi, 'list'],
          page['list'],
          units,
          choiceHelpCommands
        );
      }
    }
    return units;
  }

  return units;
}
