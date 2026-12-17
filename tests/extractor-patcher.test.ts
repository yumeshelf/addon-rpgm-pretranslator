import { describe, expect, it } from 'vitest';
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
