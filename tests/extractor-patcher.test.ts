import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractFromGameJson } from '../src/rpgm/extractor.js';
import { captureWireMetadata } from '../src/rpgm/layout.js';
import { patchGameJson } from '../src/rpgm/patcher.js';
import {
  formatGameMessageAdd,
  formatPlugin356Text,
  parseGameMessageAdd,
  parsePlugin356Text,
} from '../src/rpgm/plugin-commands.js';
import {
  DEFAULT_MPP_CHOICE_HELP_COMMANDS,
  loadMppChoiceHelpCommands,
  parseMppChoiceHelpCommands,
} from '../src/rpgm/plugins-config.js';
import { wordWrapShielded } from '../src/rpgm/word-wrap.js';

function assertNoLoneSurrogates(lines: readonly string[]): void {
  for (const line of lines) {
    expect(line.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')).not.toMatch(/[\uD800-\uDFFF]/);
  }
}

describe('wordWrapShielded', () => {
  it('treats ⟦Tk⟧ and ⟦Sk⟧ placeholders as atomic zero-width tokens', () => {
    // 50 ASCII + ⟦T0⟧ (0 cols) + 2 ASCII = 52 visual columns (56 code units) -> 1 line
    const fits = 'a'.repeat(50) + '⟦T0⟧' + 'bc';
    expect(wordWrapShielded(fits, 52)).toEqual([fits]);

    // 50 ASCII + ⟦S0⟧ (0 cols) + 2 ASCII = 52 visual columns -> 1 line
    const fitsSpeaker = 'a'.repeat(50) + '⟦S0⟧' + 'bc';
    expect(wordWrapShielded(fitsSpeaker, 52)).toEqual([fitsSpeaker]);

    // 53 visual columns wraps cleanly without splitting inside ⟦T0⟧ or ⟦S0⟧
    const wrapsSpace = 'a'.repeat(48) + ' ⟦T0⟧abcd';
    const wrapped = wordWrapShielded(wrapsSpace, 52);
    expect(wrapped).toEqual(['a'.repeat(48), '⟦T0⟧abcd']);

    const wrapsTight = 'a'.repeat(50) + '⟦T0⟧' + 'bcd';
    const wrappedTight = wordWrapShielded(wrapsTight, 52);
    expect(wrappedTight).toEqual(['a'.repeat(50) + '⟦T0⟧bc', 'd']);
  });

  it('respects exact CJK width-2 boundaries', () => {
    const twentySix = '漢'.repeat(26);
    expect(wordWrapShielded(twentySix, 52)).toEqual([twentySix]);

    const twentySeven = '漢'.repeat(27);
    expect(wordWrapShielded(twentySeven, 52)).toEqual(['漢'.repeat(26), '漢']);
  });

  it('wraps astral UTF-16 surrogate pairs cleanly without splitting into lone surrogates', () => {
    const boundary = wordWrapShielded('a'.repeat(51) + '𠮷', 52);
    expect(boundary).toEqual(['a'.repeat(51), '𠮷']);
    assertNoLoneSurrogates(boundary);

    const exact = wordWrapShielded('𠮷'.repeat(26), 52);
    expect(exact).toEqual(['𠮷'.repeat(26)]);
    assertNoLoneSurrogates(exact);

    const over = wordWrapShielded('𠮷'.repeat(27), 52);
    expect(over).toEqual(['𠮷'.repeat(26), '𠮷']);
    assertNoLoneSurrogates(over);
  });

  it('terminates cleanly on overlong unbreakable tokens and maxLineWidth === 1 wide chars', () => {
    const overlong = 'x'.repeat(30) + '⟦T0⟧' + 'y'.repeat(30);
    const wrapped = wordWrapShielded(overlong, 20);
    expect(wrapped).toEqual(['x'.repeat(20), 'x'.repeat(10) + '⟦T0⟧' + 'y'.repeat(10), 'y'.repeat(20)]);

    expect(wordWrapShielded('漢字', 1)).toEqual(['漢', '字']);
  });

  it('splits embedded hard line breaks, returns [""] for "", and validates maxLineWidth', () => {
    const lines = wordWrapShielded('Line 1\nLine 2\r\nLine 3\rLine 4', 52);
    expect(lines).toEqual(['Line 1', 'Line 2', 'Line 3', 'Line 4']);
    for (const line of lines) {
      expect(line).not.toMatch(/[\r\n]/);
    }

    expect(wordWrapShielded('', 52)).toEqual(['']);

    expect(() => wordWrapShielded('hello', 0)).toThrow(RangeError);
    expect(() => wordWrapShielded('hello', -5)).toThrow(RangeError);
    expect(() => wordWrapShielded('hello', 12.5)).toThrow(RangeError);
    expect(() => wordWrapShielded('hello', Number.NaN)).toThrow(RangeError);
    expect(() => wordWrapShielded('hello', Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe('extractFromGameJson', () => {
  it('returns [] safely on null, primitives, and malformed JSON shapes without throwing', () => {
    expect(extractFromGameJson('System.json', null)).toEqual([]);
    expect(extractFromGameJson('System.json', 'invalid')).toEqual([]);
    expect(extractFromGameJson('System.json', 123)).toEqual([]);
    expect(extractFromGameJson('Actors.json', { notAnArray: true })).toEqual([]);
    expect(extractFromGameJson('CommonEvents.json', [null, 'bad', { list: 'bad' }])).toEqual([]);
    expect(extractFromGameJson('Troops.json', [null, { pages: 'bad' }])).toEqual([]);
    expect(extractFromGameJson('Map001.json', [1, 2, 3])).toEqual([]);
    expect(extractFromGameJson('Animations.json', [{ name: 'Ignored' }])).toEqual([]);
  });

  it('skips prototype-pollution keys in System.json terms.messages', () => {
    const rawJson =
      '{"terms":{"messages":{"__proto__":"evil","constructor":"evil","prototype":"evil","alwaysDash":"常時ダッシュ"}}}';
    const parsed: unknown = JSON.parse(rawJson);
    const units = extractFromGameJson('System.json', parsed);

    expect(units).toHaveLength(1);
    expect(units[0].kind).toBe('db-field');
    if (units[0].kind === 'db-field') {
      expect(units[0].path).toEqual(['terms', 'messages', 'alwaysDash']);
    }
    expect(({} as Record<string, unknown>)['evil']).toBeUndefined();
  });

  it('splits 401 blocks on indent changes and blank spacers, and joins contiguous prose deterministically', () => {
    const mapJson = {
      displayName: '',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [
                { code: 401, indent: 0, parameters: ['テスト１'] },
                { code: 401, indent: 0, parameters: ['テスト２'] },
                { code: 401, indent: 1, parameters: ['Hello'] },
                { code: 401, indent: 1, parameters: ['world'] },
                { code: 401, indent: 1, parameters: [''] },
                { code: 401, indent: 1, parameters: ['\\SE[1]Speaker'] },
                { code: 401, indent: 1, parameters: ['「台詞です」'] },
                { code: 401, indent: 1, parameters: ['\\n<Receptionist>'] },
                { code: 401, indent: 1, parameters: ['いらっしゃい'] },
              ],
            },
          ],
        },
      ],
    };

    const units = extractFromGameJson('Map001.json', mapJson);
    expect(units).toHaveLength(6);

    const blocks = units.map((u) => {
      expect(u.kind).toBe('event-dialogue-block');
      if (u.kind !== 'event-dialogue-block') throw new Error('expected block');
      return u;
    });

    // Block 0: Japanese 2-line join (no spaces, no newlines), indent 0
    expect(blocks[0].startIndex).toBe(0);
    expect(blocks[0].commandCount).toBe(2);
    expect(blocks[0].indent).toBe(0);
    expect(blocks[0].shield.body.shielded).toBe('テスト１テスト２');
    expect(blocks[0].shield.body.shielded).not.toMatch(/[\r\n]/);

    // Block 1: ASCII 2-line join (single space, no newlines), indent 1
    expect(blocks[1].startIndex).toBe(2);
    expect(blocks[1].commandCount).toBe(2);
    expect(blocks[1].indent).toBe(1);
    expect(blocks[1].shield.body.shielded).toBe('Hello world');
    expect(blocks[1].shield.body.shielded).not.toMatch(/[\r\n]/);

    // Block 2: standalone speaker prefix before 「...」
    expect(blocks[2].startIndex).toBe(5);
    expect(blocks[2].commandCount).toBe(1);
    expect(blocks[2].shield.body.shielded).toBe('⟦T0⟧Speaker');

    // Block 3: quoted dialogue line
    expect(blocks[3].startIndex).toBe(6);
    expect(blocks[3].commandCount).toBe(1);
    expect(blocks[3].shield.body.shielded).toBe('「台詞です」');

    // Block 4: standalone \n<Receptionist> with bodyTranslatable === false
    expect(blocks[4].startIndex).toBe(7);
    expect(blocks[4].commandCount).toBe(1);
    expect(blocks[4].shield.bodyTranslatable).toBe(false);
    expect(blocks[4].shield.speakers).toHaveLength(1);
    expect(blocks[4].shield.speakers[0].inner.shielded).toBe('Receptionist');

    // Block 5: following dialogue
    expect(blocks[5].startIndex).toBe(8);
    expect(blocks[5].commandCount).toBe(1);
    expect(blocks[5].shield.body.shielded).toBe('いらっしゃい');
  });

  it('extracts 101.params[4], 405, 102 choices, 320/324/325 and filters { kind: skip } and excluded codes', () => {
    const commonEvents = [
      null,
      {
        id: 1,
        name: 'InternalCE',
        list: [
          { code: 101, indent: 0, parameters: ['', 0, 0, 2, '受付嬢'] },
          { code: 405, indent: 0, parameters: ['スクロールテキスト'] },
          { code: 102, indent: 0, parameters: [['en(s[235])', 'if(s[1])進む'], 0] },
          { code: 320, indent: 0, parameters: [1, '勇者'] },
          { code: 324, indent: 0, parameters: [1, '二つ名'] },
          { code: 325, indent: 0, parameters: [1, 'プロフィール'] },
          // Excluded codes must produce 0 units
          { code: 402, indent: 0, parameters: [0, '進む'] },
          { code: 108, indent: 0, parameters: ['コメント'] },
          { code: 408, indent: 0, parameters: ['コメント続き'] },
          { code: 118, indent: 0, parameters: ['ラベル'] },
          { code: 119, indent: 0, parameters: ['ラベル'] },
          { code: 231, indent: 0, parameters: [1, '立ち絵_普通'] },
          { code: 355, indent: 0, parameters: ['$gameSwitches.setValue(1, true)'] },
          { code: 655, indent: 0, parameters: ['console.log("x")'] },
          { code: 356, indent: 0, parameters: ['PluginCmd 普通'] },
          { code: 357, indent: 0, parameters: ['Plugin', 'cmd', 'desc', { duration: '普通' }] },
          { code: 122, indent: 0, parameters: [1, 1, 0, 4, '"text"'] },
        ],
      },
    ];

    const units = extractFromGameJson('CommonEvents.json', commonEvents);
    expect(units).toHaveLength(6);
    expect(units.map((u) => u.kind)).toEqual([
      'event-scalar',
      'event-scalar',
      'event-choice',
      'event-scalar',
      'event-scalar',
      'event-scalar',
    ]);
    // Choice index 0 ('en(s[235])') was filtered out as { kind: 'skip' }; index 1 survived
    expect(units[2]).toMatchObject({
      kind: 'event-choice',
      commandIndex: 2,
      choiceIndex: 1,
    });
  });
});

describe('patchGameJson round-trip, boundary, and non-mutation invariance', () => {
  const defaultWire = { hasBom: false, lineEnding: '\n' as const, indent: null };

  it('short-circuits unchanged and fallback multi-line 401 blocks verbatim with changed: false', () => {
    const mapJson = {
      displayName: '',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [
                { code: 401, indent: 0, parameters: ['テスト１'] },
                { code: 401, indent: 0, parameters: ['テスト２'] },
              ],
            },
          ],
        },
      ],
    };

    const units = extractFromGameJson('Map001.json', mapJson);
    expect(units).toHaveLength(1);

    // Case A: translations omits key (fallback)
    const fallbackRes = patchGameJson(mapJson, units, new Map(), defaultWire, 52);
    expect(fallbackRes.changed).toBe(false);
    const fallbackParsed = JSON.parse(fallbackRes.buffer.toString('utf8')) as typeof mapJson;
    expect(fallbackParsed.events[1]!.pages[0].list).toEqual([
      { code: 401, indent: 0, parameters: ['テスト１'] },
      { code: 401, indent: 0, parameters: ['テスト２'] },
    ]);

    // Case B: translations maps joined shielded string back to itself (identity)
    const identityMap = new Map<string, string>([['テスト１テスト２', 'テスト１テスト２']]);
    const identityRes = patchGameJson(mapJson, units, identityMap, defaultWire, 52);
    expect(identityRes.changed).toBe(false);
    const identityParsed = JSON.parse(identityRes.buffer.toString('utf8')) as typeof mapJson;
    expect(identityParsed.events[1]!.pages[0].list).toEqual([
      { code: 401, indent: 0, parameters: ['テスト１'] },
      { code: 401, indent: 0, parameters: ['テスト２'] },
    ]);
  });

  it('preserves distinct indents when patching adjacent indent: 0 and indent: 1 401 blocks', () => {
    const mapJson = {
      displayName: '',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [
                { code: 401, indent: 0, parameters: ['外側'] },
                { code: 401, indent: 1, parameters: ['内側'] },
              ],
            },
          ],
        },
      ],
    };

    const units = extractFromGameJson('Map001.json', mapJson);
    const translations = new Map([
      ['外側', 'Outer block line'],
      ['内側', 'Inner block line'],
    ]);

    const res = patchGameJson(mapJson, units, translations, defaultWire, 52);
    expect(res.changed).toBe(true);
    const parsed = JSON.parse(res.buffer.toString('utf8')) as typeof mapJson;
    expect(parsed.events[1]!.pages[0].list).toEqual([
      { code: 401, indent: 0, parameters: ['Outer block line'] },
      { code: 401, indent: 1, parameters: ['Inner block line'] },
    ]);
  });

  it('round-trips CommonEvents.json, Troops.json, DB row arrays, and System.json cleanly', () => {
    // CommonEvents.json
    const commonEvents = [
      null,
      {
        id: 1,
        name: 'CE1',
        list: [
          { code: 401, indent: 0, parameters: ['テスト'] },
          { code: 355, indent: 0, parameters: ['$gameSwitches.setValue(1, true)'] },
        ],
      },
    ];
    const ceUnits = extractFromGameJson('CommonEvents.json', commonEvents);
    const ceRes = patchGameJson(
      commonEvents,
      ceUnits,
      new Map([['テスト', 'Test']]),
      defaultWire,
      52
    );
    expect(ceRes.changed).toBe(true);
    const ceParsed = JSON.parse(ceRes.buffer.toString('utf8')) as typeof commonEvents;
    expect(ceParsed[0]).toBeNull();
    expect(ceParsed[1]!.name).toBe('CE1');
    expect(ceParsed[1]!.list[0].parameters[0]).toBe('Test');
    expect(ceParsed[1]!.list[1]).toEqual({
      code: 355,
      indent: 0,
      parameters: ['$gameSwitches.setValue(1, true)'],
    });

    // Troops.json
    const troops = [
      null,
      {
        id: 1,
        name: 'Slime*2',
        pages: [
          {
            list: [
              { code: 401, indent: 0, parameters: ['スライムが現れた！'] },
              { code: 402, indent: 0, parameters: [0, '戦う'] },
            ],
          },
        ],
      },
    ];
    const trUnits = extractFromGameJson('Troops.json', troops);
    const trRes = patchGameJson(
      troops,
      trUnits,
      new Map([['スライムが現れた！', 'A slime appeared!']]),
      defaultWire,
      52
    );
    expect(trRes.changed).toBe(true);
    const trParsed = JSON.parse(trRes.buffer.toString('utf8')) as typeof troops;
    expect(trParsed[0]).toBeNull();
    expect(trParsed[1]!.pages[0].list[0].parameters[0]).toBe('A slime appeared!');
    expect(trParsed[1]!.pages[0].list[1]).toEqual({
      code: 402,
      indent: 0,
      parameters: [0, '戦う'],
    });

    // DB row arrays (Actors.json & Skills.json)
    const actors = [
      null,
      {
        id: 1,
        name: 'ハロルド',
        nickname: '勇者',
        profile: '旅人',
        note: '<TOESスイッチ対象:670>',
      },
    ];
    const actorUnits = extractFromGameJson('Actors.json', actors);
    const actorRes = patchGameJson(
      actors,
      actorUnits,
      new Map([
        ['ハロルド', 'Harold'],
        ['勇者', 'Hero'],
        ['旅人', 'Traveler'],
      ]),
      defaultWire,
      52
    );
    expect(actorRes.changed).toBe(true);
    const actorParsed = JSON.parse(actorRes.buffer.toString('utf8')) as typeof actors;
    expect(actorParsed[0]).toBeNull();
    expect(actorParsed[1]).toEqual({
      id: 1,
      name: 'Harold',
      nickname: 'Hero',
      profile: 'Traveler',
      note: '<TOESスイッチ対象:670>',
    });

    const skills = [
      null,
      {
        id: 1,
        name: 'ファイア',
        description: '炎の魔法',
        message1: '%1はファイアを唱えた！',
        message2: '激しい炎！',
        message3: '追加効果',
        message4: '終了',
        note: '<SkillTag:1>',
      },
    ];
    const skillUnits = extractFromGameJson('Skills.json', skills);
    const skillRes = patchGameJson(
      skills,
      skillUnits,
      new Map([
        ['ファイア', 'Fire'],
        ['炎の魔法', 'Fire magic'],
        ['⟦T0⟧はファイアを唱えた！', '⟦T0⟧ casts Fire!'],
        ['激しい炎！', 'Blazing flames!'],
        ['追加効果', 'Extra effect'],
        ['終了', 'Done'],
      ]),
      defaultWire,
      52
    );
    expect(skillRes.changed).toBe(true);
    const skillParsed = JSON.parse(skillRes.buffer.toString('utf8')) as typeof skills;
    expect(skillParsed[0]).toBeNull();
    expect(skillParsed[1]).toEqual({
      id: 1,
      name: 'Fire',
      description: 'Fire magic',
      message1: '%1 casts Fire!',
      message2: 'Blazing flames!',
      message3: 'Extra effect',
      message4: 'Done',
      note: '<SkillTag:1>',
    });

    // System.json
    const system = {
      gameTitle: '夢の棚',
      currencyUnit: 'Ｇ',
      armorTypes: ['', '一般防具'],
      elements: ['', '炎'],
      equipTypes: ['', '武器'],
      skillTypes: ['', '魔法'],
      weaponTypes: ['', '剣'],
      terms: {
        basic: ['レベル', 'LV'],
        commands: ['戦う', '逃げる'],
        params: ['最大HP'],
        messages: {
          alwaysDash: '常時ダッシュ',
          victory: '%1の勝利！',
        },
      },
    };
    const sysUnits = extractFromGameJson('System.json', system);
    const sysRes = patchGameJson(
      system,
      sysUnits,
      new Map([
        ['夢の棚', 'YumeShelf'],
        ['Ｇ', 'G'],
        ['一般防具', 'General Armor'],
        ['炎', 'Fire'],
        ['武器', 'Weapon'],
        ['魔法', 'Magic'],
        ['剣', 'Sword'],
        ['レベル', 'Level'],
        ['LV', 'LV'],
        ['戦う', 'Fight'],
        ['逃げる', 'Escape'],
        ['最大HP', 'Max HP'],
        ['常時ダッシュ', 'Always Dash'],
        ['⟦T0⟧の勝利！', '⟦T0⟧ wins!'],
      ]),
      defaultWire,
      52
    );
    expect(sysRes.changed).toBe(true);
    const sysParsed = JSON.parse(sysRes.buffer.toString('utf8')) as typeof system;
    expect(sysParsed).toEqual({
      gameTitle: 'YumeShelf',
      currencyUnit: 'G',
      armorTypes: ['', 'General Armor'],
      elements: ['', 'Fire'],
      equipTypes: ['', 'Weapon'],
      skillTypes: ['', 'Magic'],
      weaponTypes: ['', 'Sword'],
      terms: {
        basic: ['Level', 'LV'],
        commands: ['Fight', 'Escape'],
        params: ['Max HP'],
        messages: {
          alwaysDash: 'Always Dash',
          victory: '%1 wins!',
        },
      },
    });
  });

  it('unshields nested speaker escapes symmetrically across 401, standalone speaker, non-401, and partial fallback', () => {
    const mapJson = {
      displayName: '\\n<\\C[1]受付嬢\\C[0]>こんにちは',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [
                { code: 401, indent: 0, parameters: ['\\n<\\C[1]受付嬢\\C[0]>こんにちは'] },
                { code: 401, indent: 0, parameters: [''] },
                { code: 401, indent: 0, parameters: ['\\n<\\C[1]受付嬢\\C[0]>'] },
                { code: 405, indent: 0, parameters: ['\\n<\\C[1]受付嬢\\C[0]>こんにちは'] },
                { code: 401, indent: 0, parameters: ['\\n<\\N[1]>おはよう'] },
              ],
            },
          ],
        },
      ],
    };

    const units = extractFromGameJson('Map001.json', mapJson);
    const fullTranslations = new Map([
      ['⟦T0⟧受付嬢⟦T1⟧', '⟦T0⟧Receptionist⟦T1⟧'],
      ['⟦S0⟧こんにちは', '⟦S0⟧Hello'],
      ['⟦T0⟧おはよう', '⟦T0⟧Good morning'],
    ]);

    const res = patchGameJson(mapJson, units, fullTranslations, defaultWire, 52);
    expect(res.changed).toBe(true);
    const parsed = JSON.parse(res.buffer.toString('utf8')) as typeof mapJson;

    // db-field
    expect(parsed.displayName).toBe('\\n<\\C[1]Receptionist\\C[0]>Hello');
    // 401 with nested speaker + body
    expect(parsed.events[1]!.pages[0].list[0].parameters[0]).toBe(
      '\\n<\\C[1]Receptionist\\C[0]>Hello'
    );
    // standalone 401 speaker (bodyTranslatable: false)
    expect(parsed.events[1]!.pages[0].list[2].parameters[0]).toBe(
      '\\n<\\C[1]Receptionist\\C[0]>'
    );
    // event-scalar 405
    expect(parsed.events[1]!.pages[0].list[3].parameters[0]).toBe(
      '\\n<\\C[1]Receptionist\\C[0]>Hello'
    );
    // opaque \n<\N[1]> preserved verbatim
    expect(parsed.events[1]!.pages[0].list[4].parameters[0]).toBe('\\n<\\N[1]>Good morning');

    // Partial fallback: body translated, speaker inner omitted from translations
    const partialTranslations = new Map([['⟦S0⟧こんにちは', '⟦S0⟧Hello']]);
    const partialRes = patchGameJson(mapJson, units, partialTranslations, defaultWire, 52);
    expect(partialRes.changed).toBe(true);
    const partialParsed = JSON.parse(partialRes.buffer.toString('utf8')) as typeof mapJson;
    expect(partialParsed.events[1]!.pages[0].list[0].parameters[0]).toBe(
      '\\n<\\C[1]受付嬢\\C[0]>Hello'
    );
    expect(partialParsed.events[1]!.pages[0].list[0].parameters[0]).not.toMatch(/⟦T\d+⟧/);
  });

  it('rebuilds growing and shrinking 401 blocks interleaved with 102, 355, and 402 without index-shift corruption', () => {
    const mapJson = {
      displayName: '',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [
                // Block 1: 1 line -> grows to 3 lines at maxLineWidth=12
                { code: 401, indent: 0, parameters: ['短い文'] },
                // Interleaved 102 choice
                { code: 102, indent: 0, parameters: [['if(s[1])はい', 'いいえ'], 0] },
                // Interleaved 402 (must stay untouched)
                { code: 402, indent: 0, parameters: [0, 'はい'] },
                // Block 2: 3 lines -> shrinks to 1 line
                { code: 401, indent: 1, parameters: ['長い'] },
                { code: 401, indent: 1, parameters: ['文章'] },
                { code: 401, indent: 1, parameters: ['です'] },
                // Interleaved 355 script (must stay untouched)
                { code: 355, indent: 1, parameters: ['console.log("untouched")'] },
                // Trailing 405 scalar after length shifts
                { code: 405, indent: 0, parameters: ['終わり'] },
              ],
            },
          ],
        },
      ],
    };

    const units = extractFromGameJson('Map001.json', mapJson);
    const translations = new Map([
      ['短い文', 'One two three four five six'],
      ['⟦T0⟧はい', '⟦T0⟧Yes'],
      ['いいえ', 'No'],
      ['長い文章です', 'Short.'],
      ['終わり', 'The End'],
    ]);

    const res = patchGameJson(mapJson, units, translations, defaultWire, 12);
    expect(res.changed).toBe(true);
    const parsed = JSON.parse(res.buffer.toString('utf8')) as typeof mapJson;

    expect(parsed.events[1]!.pages[0].list).toEqual([
      { code: 401, indent: 0, parameters: ['One two'] },
      { code: 401, indent: 0, parameters: ['three four'] },
      { code: 401, indent: 0, parameters: ['five six'] },
      { code: 102, indent: 0, parameters: [['if(s[1])Yes', 'No'], 0] },
      { code: 402, indent: 0, parameters: [0, 'はい'] },
      { code: 401, indent: 1, parameters: ['Short.'] },
      { code: 355, indent: 1, parameters: ['console.log("untouched")'] },
      { code: 405, indent: 0, parameters: ['The End'] },
    ]);
  });

  it('preserves excluded codes byte-exact and retains original BOM, CRLF, and JSON indentation', () => {
    const rawObj = {
      displayName: '宿屋',
      note: '<MapNote:日本語>',
      events: [
        null,
        {
          id: 1,
          note: '<EventNote:日本語>',
          pages: [
            {
              list: [
                { code: 108, indent: 0, parameters: ['コメント'] },
                { code: 408, indent: 0, parameters: ['コメント2'] },
                { code: 118, indent: 0, parameters: ['ラベルA'] },
                { code: 119, indent: 0, parameters: ['ラベルA'] },
                { code: 231, indent: 0, parameters: [1, 'ピクチャ名'] },
                { code: 355, indent: 0, parameters: ['const x = "日本語";'] },
                { code: 655, indent: 0, parameters: ['const y = "日本語2";'] },
                { code: 356, indent: 0, parameters: ['PluginCmd 日本語'] },
                { code: 357, indent: 0, parameters: ['Plug', 'Cmd', 'Desc', { duration: '普通' }] },
                { code: 122, indent: 0, parameters: [1, 1, 0, 4, '"日本語"'] },
                { code: 402, indent: 0, parameters: [0, '選択肢'] },
              ],
            },
          ],
        },
      ],
    };

    const originalRaw = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify(rawObj, null, 2).replace(/\n/g, '\r\n'), 'utf8'),
    ]);
    const wire = captureWireMetadata(originalRaw);
    expect(wire).toEqual({ hasBom: true, lineEnding: '\r\n', indent: 2 });

    const units = extractFromGameJson('Map001.json', rawObj);
    expect(units).toHaveLength(1); // only displayName

    const res = patchGameJson(rawObj, units, new Map([['宿屋', 'Inn']]), wire, 52);
    expect(res.changed).toBe(true);
    expect(res.buffer[0]).toBe(0xef);
    expect(res.buffer[1]).toBe(0xbb);
    expect(res.buffer[2]).toBe(0xbf);

    const text = res.buffer.subarray(3).toString('utf8');
    expect(text).toContain('\r\n');
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');

    const patched = JSON.parse(text) as typeof rawObj;
    expect(patched.displayName).toBe('Inn');
    expect(patched.note).toBe(rawObj.note);
    expect(patched.events[1]!.note).toBe(rawObj.events[1]!.note);
    expect(patched.events[1]!.pages[0].list).toEqual(rawObj.events[1]!.pages[0].list);
  });
});

describe('MPP_ChoiceEX plugins-config and code 408 choice help blocks', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('extracts and wraps mixed 401 and 108/408 blocks while preserving codes, sentinels, and skipping mismatched indents', () => {
    const mapJson = {
      displayName: '',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [
                { code: 401, indent: 0, parameters: ['挨拶'] },
                { code: 108, indent: 0, parameters: ['ChoiceHelp'] },
                { code: 408, indent: 0, parameters: ['ヘルプ1行目'] },
                { code: 408, indent: 0, parameters: ['ヘルプ2行目'] },
                { code: 408, indent: 1, parameters: ['インデント違いはスキップ'] },
                { code: 108, indent: 0, parameters: ['Developer comment'] },
                { code: 408, indent: 0, parameters: ['Must stay untouched'] },
                { code: 401, indent: 0, parameters: ['次'] },
              ],
            },
          ],
        },
      ],
    };

    const units = extractFromGameJson('Map001.json', mapJson);
    expect(units).toHaveLength(3);

    expect(units[0].kind).toBe('event-dialogue-block');
    expect(units[1].kind).toBe('event-dialogue-block');
    expect(units[2].kind).toBe('event-dialogue-block');
    if (
      units[0].kind !== 'event-dialogue-block' ||
      units[1].kind !== 'event-dialogue-block' ||
      units[2].kind !== 'event-dialogue-block'
    ) {
      throw new Error('unexpected unit kind');
    }

    expect(units[0].commandCode).toBe(401);
    expect(units[1].commandCode).toBe(408);
    expect(units[1].shield.body.shielded).toBe('ヘルプ1行目ヘルプ2行目');
    expect(units[2].commandCode).toBe(401);

    const translations = new Map([
      ['挨拶', 'Hello'],
      ['ヘルプ1行目ヘルプ2行目', 'First help line and second help line wrapped'],
      ['次', 'Next'],
    ]);
    const wire = { hasBom: false, lineEnding: '\n' as const, indent: 2 };
    const res = patchGameJson(mapJson, units, translations, wire, 20);
    expect(res.changed).toBe(true);

    const patched = JSON.parse(res.buffer.toString('utf8')) as typeof mapJson;
    const list = patched.events[1]!.pages[0].list;

    expect(list[0]).toEqual({ code: 401, indent: 0, parameters: ['Hello'] });
    expect(list[1]).toEqual({ code: 108, indent: 0, parameters: ['ChoiceHelp'] });

    const helpLines = list.slice(2, -4);
    expect(helpLines.length).toBeGreaterThanOrEqual(2);
    for (const cmd of helpLines) {
      expect(cmd.code).toBe(408);
      expect(cmd.indent).toBe(0);
    }
    expect(list.at(-4)).toEqual({ code: 408, indent: 1, parameters: ['インデント違いはスキップ'] });
    expect(list.at(-3)).toEqual({ code: 108, indent: 0, parameters: ['Developer comment'] });
    expect(list.at(-2)).toEqual({ code: 408, indent: 0, parameters: ['Must stay untouched'] });
    expect(list.at(-1)).toEqual({ code: 401, indent: 0, parameters: ['Next'] });
  });

  it('parses valid plugins.js including string brackets, minified syntax, and BOM + CRLF', () => {
    const standard =
      '\uFEFF// Generated by RPG Maker.\r\n' +
      'var $plugins =\r\n' +
      '[\r\n' +
      '{"name":"Other","status":true,"description":"a]b[c","parameters":{}},\r\n' +
      '{"name":"MPP_ChoiceEX","status":true,"description":"choices [v4]","parameters":{"Event Comment":"{\\"ChoiceHelp\\":\\"CustomHelp\\"}"}}\r\n' +
      '];\r\n';
    const cmds = parseMppChoiceHelpCommands(standard);
    expect(cmds.has('CustomHelp')).toBe(true);
    expect(cmds.has('ChoiceHelp')).toBe(true);

    const minified =
      'var $plugins=[{"name":"MPP_ChoiceEX","status":true,"parameters":{"Event Comment":"{\\"ChoiceHelp\\":\\"MinHelp\\"}"}}];';
    expect(parseMppChoiceHelpCommands(minified).has('MinHelp')).toBe(true);
  });

  it('guards against FORBIDDEN_KEYS on both top-level plugin entries and nested parameters', () => {
    const raw =
      'var $plugins = [' +
      '{"__proto__":{"polluted":"yes"},"constructor":"bad","prototype":"bad",' +
      '"name":"MPP_ChoiceEX","status":true,' +
      '"parameters":{"__proto__":{"evil":"yes"},"Event Comment":"{\\"__proto__\\":\\"evil\\",\\"ChoiceHelp\\":\\"SafeHelp\\"}"}}' +
      '];';
    const cmds = parseMppChoiceHelpCommands(raw);
    expect(cmds.has('SafeHelp')).toBe(true);
    expect(cmds.has('evil')).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(({} as Record<string, unknown>)['evil']).toBeUndefined();
  });

  it('handles ENOENT silently and emits static fixed warning reasons on all non-ENOENT fallbacks', async () => {
    const gameDir = await makeTempDir('rpgm-plugins-cfg-');
    const warnFn = vi.fn();

    // ENOENT: silent fallback to defaults
    const missing = await loadMppChoiceHelpCommands(gameDir, 'data', { warnFn });
    expect(missing).toEqual(DEFAULT_MPP_CHOICE_HELP_COMMANDS);
    expect(warnFn).not.toHaveBeenCalled();

    const jsDir = path.join(gameDir, 'js');
    await fs.mkdir(jsDir, { recursive: true });
    const pluginsPath = path.join(jsDir, 'plugins.js');

    // Invalid maxBytes throws RangeError
    for (const badMax of [0, -1, 1.5, Number.NaN]) {
      await expect(
        loadMppChoiceHelpCommands(gameDir, 'data', { maxBytes: badMax })
      ).rejects.toThrow(RangeError);
    }

    // Exact maxBytes accepted
    const exactContent = 'var $plugins=[{"name":"MPP_ChoiceEX","status":true,"parameters":{"Event Comment":"{\\"ChoiceHelp\\":\\"ExactOk\\"}"}}];';
    await fs.writeFile(pluginsPath, exactContent, 'utf8');
    const exactWarn = vi.fn();
    const exactRes = await loadMppChoiceHelpCommands(gameDir, 'data', {
      maxBytes: Buffer.byteLength(exactContent, 'utf8'),
      warnFn: exactWarn,
    });
    expect(exactRes.has('ExactOk')).toBe(true);
    expect(exactWarn).not.toHaveBeenCalled();

    // maxBytes + 1 fallback
    const overWarn = vi.fn();
    const overRes = await loadMppChoiceHelpCommands(gameDir, 'data', {
      maxBytes: Buffer.byteLength(exactContent, 'utf8') - 1,
      warnFn: overWarn,
    });
    expect(overRes).toEqual(DEFAULT_MPP_CHOICE_HELP_COMMANDS);
    expect(overWarn).toHaveBeenCalledWith('plugins.js: exceeded maxBytes limit');

    // Fallback table for malformed sources (never leaking secret content)
    const secret = 'SUPER_SECRET_TOKEN_XYZ';
    const cases: readonly { readonly content: string; readonly expectedReason: string }[] = [
      { content: `var $plugins = [{"name":"${secret}"`, expectedReason: 'missing or malformed $plugins array' },
      { content: `var $plugins = callFn(); /* ${secret} */`, expectedReason: 'missing or malformed $plugins array' },
      { content: `var $plugins = [{ bad json ${secret} }];`, expectedReason: 'JSON parse error' },
      { content: `var $plugins = [{"name":"${secret}","status":"not-bool"}];`, expectedReason: 'invalid plugin entry shape' },
    ];

    for (const tc of cases) {
      await fs.writeFile(pluginsPath, tc.content, 'utf8');
      const w = vi.fn();
      const res = await loadMppChoiceHelpCommands(gameDir, 'data', { warnFn: w });
      expect(res).toEqual(DEFAULT_MPP_CHOICE_HELP_COMMANDS);
      expect(w).toHaveBeenCalledTimes(1);
      const msg = w.mock.calls[0][0] as string;
      expect(msg).toContain('plugins.js');
      expect(msg).toContain(tc.expectedReason);
      expect(msg).not.toContain(secret);
    }

    // Throwing warnFn still resolves cleanly to defaults
    await fs.writeFile(pluginsPath, 'var $plugins = [broken];', 'utf8');
    const throwingWarn = vi.fn(() => {
      throw new Error('stderr broken');
    });
    const safeRes = await loadMppChoiceHelpCommands(gameDir, 'data', { warnFn: throwingWarn });
    expect(safeRes).toEqual(DEFAULT_MPP_CHOICE_HELP_COMMANDS);
    expect(throwingWarn).toHaveBeenCalledTimes(1);
  });

  it('rejects symlinks via lstatFn spy using the pre-resolution candidate path', async () => {
    const gameDir = await makeTempDir('rpgm-plugins-spy-');
    const jsDir = path.join(gameDir, 'js');
    await fs.mkdir(jsDir, { recursive: true });
    const realTargetPath = path.join(jsDir, 'real-plugins.js');
    await fs.writeFile(realTargetPath, 'var $plugins = [];', 'utf8');

    const spy = vi.fn(async () => ({
      isSymbolicLink: () => true,
      isFile: () => false,
    })) as unknown as NonNullable<Parameters<typeof loadMppChoiceHelpCommands>[2]>['lstatFn'];
    const warnFn = vi.fn();

    const res = await loadMppChoiceHelpCommands(gameDir, 'data', { lstatFn: spy, warnFn });
    expect(res).toEqual(DEFAULT_MPP_CHOICE_HELP_COMMANDS);
    expect(spy).toHaveBeenCalledTimes(1);
    const calledPath = (spy as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(calledPath.endsWith(path.join('js', 'plugins.js'))).toBe(true);
    expect(calledPath).not.toBe(realTargetPath);
    expect(warnFn).toHaveBeenCalledWith('plugins.js: symlink or non-regular file');
  });

  it.skipIf(process.platform === 'win32')(
    'rejects real POSIX in-tree symlink at js/plugins.js',
    async () => {
      const gameDir = await makeTempDir('rpgm-plugins-posix-link-');
      const jsDir = path.join(gameDir, 'js');
      await fs.mkdir(jsDir, { recursive: true });
      const target = path.join(jsDir, 'target.js');
      await fs.writeFile(target, 'var $plugins = [];', 'utf8');
      await fs.symlink(target, path.join(jsDir, 'plugins.js'));

      const warnFn = vi.fn();
      const res = await loadMppChoiceHelpCommands(gameDir, 'data', { warnFn });
      expect(res).toEqual(DEFAULT_MPP_CHOICE_HELP_COMMANDS);
      expect(warnFn).toHaveBeenCalledWith('plugins.js: symlink or non-regular file');
    }
  );
});

describe('plugin-commands codec and ExtractionUnit round-trips', () => {
  it('supports allowlisted 357/356 commands with shielding and newline sanitization while rejecting unlisted commands', () => {
    const mapJson = {
      displayName: '',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [
                {
                  code: 357,
                  indent: 0,
                  parameters: [
                    'DTextPicture',
                    'dText',
                    'Editor Label',
                    { text: '\\C[2]お知らせ\\C[0]', fontSize: '24' },
                  ],
                },
                {
                  code: 357,
                  indent: 0,
                  parameters: ['TextPicture', 'set', 'Label', { text: '開始' }],
                },
                {
                  code: 357,
                  indent: 0,
                  parameters: ['DarkPlasma_CharacterText', 'register', 'Label', { text: '看板' }],
                },
                {
                  code: 357,
                  indent: 0,
                  parameters: ['Live2DInterfaceMZ', 'play', 'Ignored', { text: 'ignore-me' }],
                },
                {
                  code: 357,
                  indent: 0,
                  parameters: ['TemplateEvent', 'call', 'Ignored', { text: 'ignore-me' }],
                },
                { code: 356, indent: 0, parameters: ['D_TEXT \\V[1]の記録 28'] },
                { code: 356, indent: 0, parameters: ['CommonPopup add text:獲得しました count:60'] },
                { code: 356, indent: 0, parameters: ['インフォ表示 保存完了'] },
                { code: 356, indent: 0, parameters: ['Drill_CoreOfColor 日本語'] },
                { code: 355, indent: 0, parameters: ['  $gameMessage.add("スクリプト挨拶");'] },
                { code: 655, indent: 0, parameters: ["$gameMessage.add('続き');"] },
              ],
            },
          ],
        },
      ],
    };

    const units = extractFromGameJson('Map001.json', mapJson);
    expect(units.map((u) => u.kind)).toEqual([
      'event-plugin-357-arg',
      'event-plugin-357-arg',
      'event-plugin-357-arg',
      'event-plugin-356-text',
      'event-plugin-356-text',
      'event-plugin-356-text',
      'event-script-message-add',
      'event-script-message-add',
    ]);

    // Unchanged translations preserve byte identity with changed === false
    const wire = { hasBom: false, lineEnding: '\n' as const, indent: 2 };
    const unchanged = patchGameJson(mapJson, units, new Map(), wire, 52);
    expect(unchanged.changed).toBe(false);

    // Format sanitization collapses embedded CR/LF in MV code 356
    const parsed356 = parsePlugin356Text('D_TEXT テスト 24');
    expect(parsed356).not.toBeNull();
    expect(formatPlugin356Text(parsed356!, 'line1\r\nline2\nline3')).toBe(
      'D_TEXT line1 line2 line3 24'
    );

    const translations = new Map<string, string>();
    for (const u of units) {
      if (u.shield.body.shielded.includes('お知らせ')) {
        translations.set(u.shield.body.shielded, '⟦T0⟧Notice⟦T1⟧');
      } else if (u.shield.body.shielded === '開始') {
        translations.set(u.shield.body.shielded, 'Start');
      } else if (u.shield.body.shielded === '看板') {
        translations.set(u.shield.body.shielded, 'Sign');
      } else if (u.shield.body.shielded.includes('の記録')) {
        translations.set(u.shield.body.shielded, '⟦T0⟧ Record');
      } else if (u.shield.body.shielded === '獲得しました') {
        translations.set(u.shield.body.shielded, 'Obtained');
      } else if (u.shield.body.shielded === '保存完了') {
        translations.set(u.shield.body.shielded, 'Saved');
      } else if (u.shield.body.shielded === 'スクリプト挨拶') {
        translations.set(u.shield.body.shielded, 'Script "hello"\nworld');
      } else if (u.shield.body.shielded === '続き') {
        translations.set(u.shield.body.shielded, "It's next");
      }
    }

    const res = patchGameJson(mapJson, units, translations, wire, 52);
    expect(res.changed).toBe(true);
    const patched = JSON.parse(res.buffer.toString('utf8')) as typeof mapJson;
    const list = patched.events[1]!.pages[0].list;

    expect((list[0].parameters[3] as { text: string }).text).toBe('\\C[2]Notice\\C[0]');
    expect(list[0].parameters[2]).toBe('Editor Label');
    expect((list[1].parameters[3] as { text: string }).text).toBe('Start');
    expect((list[2].parameters[3] as { text: string }).text).toBe('Sign');
    expect((list[3].parameters[3] as { text: string }).text).toBe('ignore-me');
    expect((list[4].parameters[3] as { text: string }).text).toBe('ignore-me');
    expect(list[5].parameters[0]).toBe('D_TEXT \\V[1] Record 28');
    expect(list[6].parameters[0]).toBe('CommonPopup add text:Obtained count:60');
    expect(list[7].parameters[0]).toBe('インフォ表示 Saved');
    expect(list[8].parameters[0]).toBe('Drill_CoreOfColor 日本語');
    expect(list[9].parameters[0]).toBe('  $gameMessage.add("Script \\"hello\\"\\nworld");');
    expect(list[10].parameters[0]).toBe("$gameMessage.add('It\\'s next');");
  });

  it('guards code 357 params[3] against FORBIDDEN_KEYS', () => {
    const raw =
      '{"events":[null,{"id":1,"pages":[{"list":[{"code":357,"indent":0,"parameters":["DTextPicture","dText","",{"__proto__":{"polluted":"x"},"text":"こんにちは"}]}]}]}]}';
    const parsed = JSON.parse(raw) as unknown;
    const units = extractFromGameJson('Map001.json', parsed);
    expect(units).toHaveLength(1);
    expect(units[0].kind).toBe('event-plugin-357-arg');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('passes table-driven positive parse -> mutate -> format -> re-parse tests for $gameMessage.add', () => {
    const positives: readonly { readonly input: string; readonly expectedText: string }[] = [
      { input: '$gameMessage.add("https://example.com");', expectedText: 'https://example.com' },
      { input: '$gameMessage.add("a /* b */ c");', expectedText: 'a /* b */ c' },
      { input: '$gameMessage.add("\\uD83D\\uDE00");', expectedText: '😀' },
      { input: '$gameMessage.add("\\u{1F600}");', expectedText: '😀' },
      { input: '$gameMessage.add("😀");', expectedText: '😀' },
      { input: '$gameMessage.add("\\u00001");', expectedText: '\u00001' },
      { input: '$gameMessage.add("a\\u2028b\\u2029c");', expectedText: 'a\u2028b\u2029c' },
    ];

    for (const tc of positives) {
      const parsed = parseGameMessageAdd(tc.input);
      expect(parsed, tc.input).not.toBeNull();
      expect(parsed!.text, tc.input).toBe(tc.expectedText);

      const formatted = formatGameMessageAdd(parsed!, parsed!.text);
      const reparsed = parseGameMessageAdd(formatted);
      expect(reparsed, `reparse ${formatted}`).not.toBeNull();
      expect(reparsed!.text, `reparse text ${formatted}`).toBe(tc.expectedText);
      // NUL must never be emitted as \0
      if (tc.expectedText.includes('\u0000')) {
        expect(formatted).toContain('\\u0000');
      }
      if (tc.expectedText.includes('\u2028')) {
        expect(formatted).toContain('\\u2028');
      }
      if (tc.expectedText.includes('\u2029')) {
        expect(formatted).toContain('\\u2029');
      }
    }
  });

  it('rejects malformed, unsafe, or non-literal $gameMessage.add calls fail-closed', () => {
    const negatives: readonly string[] = [
      '$gameMessage.add("hi"); // trailing comment',
      '/* leading comment */ $gameMessage.add("hi");',
      '$gameMessage.add("a\\\nb");',
      '$gameMessage.add("\\00");',
      '$gameMessage.add("\\07");',
      '$gameMessage.add("\\09");',
      '$gameMessage.add("\\1");',
      '$gameMessage.add("\\x1");',
      '$gameMessage.add("\\u12");',
      '$gameMessage.add("\\u{110000}");',
      '$gameMessage.add("\\uD800");',
      '$gameMessage.add("\\uDC00");',
      '$gameMessage.add("hi"); foo();',
      '$gameMessage.add("a" + "b");',
      '$gameMessage.add(`template ${x}`);',
      '$gameMessage.add(msgVar);',
    ];

    for (const bad of negatives) {
      expect(parseGameMessageAdd(bad), bad).toBeNull();
    }
  });
});

describe('MapInfos.json extraction and patching', () => {
  it('extracts and patches only entry name fields while leaving structural fields intact', () => {
    const raw = [
      null,
      { id: 1, name: '部屋', parentId: 0, order: 1, expanded: false, scrollX: 10, scrollY: 20 },
      { id: 2, name: '', parentId: 1, order: 2, expanded: false, scrollX: 0, scrollY: 0 },
    ];
    const units = extractFromGameJson('MapInfos.json', raw);
    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({ kind: 'db-field', path: [1, 'name'] });

    const translations = new Map<string, string>([['部屋', 'Room']]);
    const patched = patchGameJson(
      raw,
      units,
      translations,
      {
        hasBom: false,
        lineEnding: '\n',
        indent: 2,
      },
      52
    );
    expect(patched.changed).toBe(true);
    const out = JSON.parse(patched.buffer.toString('utf8'));
    expect(out[1]).toEqual({
      id: 1,
      name: 'Room',
      parentId: 0,
      order: 1,
      expanded: false,
      scrollX: 10,
      scrollY: 20,
    });
    expect(out[2]).toEqual(raw[2]);
  });
});
