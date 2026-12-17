import { describe, expect, it } from 'vitest';
import { extractFromGameJson } from '../src/rpgm/extractor.js';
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
