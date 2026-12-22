import { describe, expect, it } from 'vitest';
import { extractFromGameJson } from '../src/rpgm/extractor.js';
import {
  buildGlossaryMap,
  GlossaryCollector,
  MAX_GLOSSARY_CHARS,
  MAX_GLOSSARY_ENTRIES,
  MAX_TERM_LENGTH,
} from '../src/rpgm/glossary.js';

describe('GlossaryCollector', () => {
  it('prioritizes Actors.json over speaker names over System.json core UI terms and deduplicates', () => {
    const collector = new GlossaryCollector();

    collector.add('System.json', extractFromGameJson('System.json', {
      currencyUnit: '円',
      terms: {
        basic: ['レベル', 'HP'],
        commands: ['戦う', 'リン'],
        params: ['体力', '攻撃力'],
        messages: { actionFailure: '効かなかった！' },
      },
    }));

    collector.add('Map001.json', extractFromGameJson('Map001.json', {
      events: [
        null,
        {
          pages: [
            {
              list: [
                { code: 101, indent: 0, parameters: ['', 0, 0, 2, 'おじさん'] },
                { code: 401, indent: 0, parameters: ['\\n<夏子>こんにちは'] },
                { code: 401, indent: 0, parameters: ['\\n<リン>おはよう'] },
              ],
            },
          ],
        },
      ],
    }));

    collector.add('Actors.json', extractFromGameJson('Actors.json', [
      null,
      { id: 1, name: 'リン', nickname: '凛果', profile: '長いプロフィール文は入れない' },
    ]));

    const built = collector.build();
    expect(built.map((i) => i.text)).toEqual([
      'リン',
      '凛果',
      'おじさん',
      '夏子',
      '円',
      'レベル',
      'HP',
      '戦う',
      '体力',
      '攻撃力',
    ]);
    // Speaker tag \n<...> entries must carry isSpeaker: true so Pass 1 rejects delimiters
    expect(built.find((i) => i.text === 'リン')?.isSpeaker).toBe(true);
    expect(built.find((i) => i.text === '夏子')?.isSpeaker).toBe(true);
    expect(built.find((i) => i.text === 'おじさん')?.isSpeaker).toBeUndefined();
    // System.json terms.messages and Actors.json profile must be excluded
    expect(built.some((i) => i.text === '効かなかった！')).toBe(false);
    expect(built.some((i) => i.text === '長いプロフィール文は入れない')).toBe(false);
    expect(built.every((i) => i.expectedTokenCount === 0 && i.expectedSpeakerCount === 0)).toBe(true);
  });

  it('excludes terms with newlines, control characters, excessive length, or embedded tokens', () => {
    const collector = new GlossaryCollector();
    const tooLong = 'あ'.repeat(MAX_TERM_LENGTH + 1);

    collector.add('Actors.json', extractFromGameJson('Actors.json', [
      null,
      { id: 1, name: 'Normal' },
      { id: 2, name: 'Line1\nLine2' },
      { id: 3, name: 'Ctrl\u0007Char' },
      { id: 4, name: tooLong },
      { id: 5, name: '\\V[1]さん' },
    ]));

    const built = collector.build();
    expect(built.map((i) => i.text)).toEqual(['Normal']);
  });

  it('enforces MAX_GLOSSARY_ENTRIES and MAX_GLOSSARY_CHARS caps', () => {
    const entryCollector = new GlossaryCollector();
    const manyActors = [
      null,
      ...Array.from({ length: MAX_GLOSSARY_ENTRIES + 20 }, (_, i) => ({
        id: i + 1,
        name: `キャラ${i + 1}`,
      })),
    ];
    entryCollector.add('Actors.json', extractFromGameJson('Actors.json', manyActors));
    expect(entryCollector.build()).toHaveLength(MAX_GLOSSARY_ENTRIES);

    const charCollector = new GlossaryCollector();
    const longActors = [
      null,
      ...Array.from({ length: 70 }, (_, i) => ({
        id: i + 1,
        name: `${String(i).padStart(2, '0')}${'名'.repeat(MAX_TERM_LENGTH - 2)}`,
      })),
    ];
    charCollector.add('Actors.json', extractFromGameJson('Actors.json', longActors));
    const charBuilt = charCollector.build();
    const totalChars = charBuilt.reduce((sum, item) => sum + item.text.length, 0);
    expect(totalChars).toBeLessThanOrEqual(MAX_GLOSSARY_CHARS);
    expect(charBuilt.length).toBeGreaterThan(0);
    expect(charBuilt.length).toBeLessThan(70);
  });
});

describe('buildGlossaryMap', () => {
  it('returns null-prototype map omitting missing, blank, unchanged, control-char, and forbidden keys', () => {
    const candidates = [
      { text: 'リン', expectedTokenCount: 0, expectedSpeakerCount: 0 },
      { text: '未訳', expectedTokenCount: 0, expectedSpeakerCount: 0 },
      { text: '空白', expectedTokenCount: 0, expectedSpeakerCount: 0 },
      { text: 'HP', expectedTokenCount: 0, expectedSpeakerCount: 0 },
      { text: '改行', expectedTokenCount: 0, expectedSpeakerCount: 0 },
      { text: '__proto__', expectedTokenCount: 0, expectedSpeakerCount: 0 },
    ];
    const translations = new Map<string, string>([
      ['リン', 'Rin'],
      ['空白', '   '],
      ['HP', 'HP'],
      ['改行', 'Line1\nLine2'],
      ['__proto__', 'Proto'],
    ]);

    const map = buildGlossaryMap(candidates, translations);
    expect(map).toBeDefined();
    expect(Object.getPrototypeOf(map)).toBeNull();
    expect(Object.keys(map!)).toEqual(['リン']);
    expect(map!['リン']).toBe('Rin');
  });

  it('returns undefined when no valid translated entries remain', () => {
    const candidates = [{ text: 'HP', expectedTokenCount: 0, expectedSpeakerCount: 0 }];
    const translations = new Map<string, string>([['HP', 'HP']]);
    expect(buildGlossaryMap(candidates, translations)).toBeUndefined();
  });
});
