import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  shieldText,
  unshieldSegment,
  verifyShieldedPlaceholders,
  type TranslatableShieldResult,
} from '../src/rpgm/token-shielder.js';

function expectTranslatable(
  result: ReturnType<typeof shieldText>
): TranslatableShieldResult {
  expect(result.kind).toBe('translatable');
  if (result.kind !== 'translatable') {
    throw new Error('Expected translatable result');
  }
  return result;
}

describe('shieldText, verifyShieldedPlaceholders, and unshieldSegment', () => {
  it('shields RPGM escape codes and %1..%4 format specifiers and restores them verbatim', () => {
    const raw =
      '\\C[1]\\N[1] got \\V[5] \\I[10]\\P[2]\\SE[3]\\js[x]\\pop[1]\\dMPFCstart[0]\\.\\|\\!\\{\\}\\>\\<\\^\\G\\$\\\\ (%1 %2 %3 %4)';
    const res = expectTranslatable(shieldText(raw, 'dialogue'));
    expect(res.bodyTranslatable).toBe(true);
    expect(res.speakers).toEqual([]);
    expect(verifyShieldedPlaceholders(res.body.shielded, res.body.tokens.length, 0)).toBe(true);
    expect(unshieldSegment(res.body.shielded, res.body)).toBe(raw);
  });

  it('skips pure conditional choice tokens and shields choice plugin syntax', () => {
    expect(shieldText('en(s[235])', 'choice')).toEqual({ kind: 'skip' });
    expect(shieldText('if(s[1999])', 'choice')).toEqual({ kind: 'skip' });

    const cases: readonly [string, string, readonly string[]][] = [
      ['IF(s[1])Go', '⟦T0⟧Go', ['IF(s[1])']],
      ['EN(s[1])Stay', '⟦T0⟧Stay', ['EN(s[1])']],
      ['  if(s[1])Go', '  ⟦T0⟧Go', ['if(s[1])']],
      ['en(s[1])if(s[2])Option', '⟦T0⟧⟦T1⟧Option', ['en(s[1])', 'if(s[2])']],
      ['\\C[1]if(s[1])Option', '⟦T0⟧⟦T1⟧Option', ['\\C[1]', 'if(s[1])']],
      ['Kiss <<v[182] < 100>>', 'Kiss ⟦T0⟧', ['<<v[182] < 100>>']],
      [
        'Two <<v[1] < 2>> and <<v[3] > 4>>',
        'Two ⟦T0⟧ and ⟦T1⟧',
        ['<<v[1] < 2>>', '<<v[3] > 4>>'],
      ],
      ['<p:UI_pic,500,500>Attack', '⟦T0⟧Attack', ['<p:UI_pic,500,500>']],
    ];

    for (const [raw, expectedShielded, expectedTokens] of cases) {
      const res = expectTranslatable(shieldText(raw, 'choice'));
      expect(res.body.shielded, raw).toBe(expectedShielded);
      expect(res.body.tokens, raw).toEqual(expectedTokens);
      expect(
        verifyShieldedPlaceholders(res.body.shielded, res.body.tokens.length, 0, {
          rejectChoicePluginSyntax: true,
        }),
        raw
      ).toBe(true);
      expect(unshieldSegment(res.body.shielded, res.body), raw).toBe(raw);
    }
  });

  it('handles speaker wrappers: translatable, opaque escape-only, standalone, and nested escapes', () => {
    const withBody = expectTranslatable(shieldText('\\n<Name>Body', 'dialogue'));
    expect(withBody.bodyTranslatable).toBe(true);
    expect(withBody.body.shielded).toBe('⟦S0⟧Body');
    expect(withBody.speakers).toHaveLength(1);
    expect(withBody.speakers[0].inner.shielded).toBe('Name');

    // Opaque speaker wrapper with no translatable inner text
    expect(shieldText('\\n<\\N[1]>', 'dialogue')).toEqual({ kind: 'skip' });
    const opaqueWithBody = expectTranslatable(shieldText('\\n<\\N[1]>Hello', 'dialogue'));
    expect(opaqueWithBody.speakers).toEqual([]);
    expect(opaqueWithBody.body.shielded).toBe('⟦T0⟧Hello');
    expect(opaqueWithBody.body.tokens).toEqual(['\\n<\\N[1]>']);

    // Standalone speaker tag: bodyTranslatable is false, speaker is translatable
    const standalone = expectTranslatable(shieldText('\\n<Receptionist>', 'dialogue'));
    expect(standalone.bodyTranslatable).toBe(false);
    expect(standalone.body.shielded).toBe('⟦S0⟧');
    expect(standalone.speakers).toHaveLength(1);
    expect(standalone.speakers[0].inner.shielded).toBe('Receptionist');

    // Nested speaker escape round-trip
    const nested = expectTranslatable(shieldText('\\n<\\C[1]受付嬢\\C[0]>こんにちは', 'dialogue'));
    expect(nested.bodyTranslatable).toBe(true);
    expect(nested.speakers).toHaveLength(1);
    const sp = nested.speakers[0];
    expect(sp.inner.shielded).toBe('⟦T0⟧受付嬢⟦T1⟧');
    expect(sp.inner.tokens).toEqual(['\\C[1]', '\\C[0]']);
    expect(verifyShieldedPlaceholders('⟦T0⟧Receptionist⟦T1⟧', 2, 0)).toBe(true);

    const unshieldedSpeakerText = unshieldSegment('⟦T0⟧Receptionist⟦T1⟧', sp.inner);
    expect(unshieldedSpeakerText).toBe('\\C[1]Receptionist\\C[0]');

    const restored = unshieldSegment('⟦S0⟧Hello', nested.body, [
      {
        placeholder: sp.placeholder,
        prefix: sp.prefix,
        text: unshieldedSpeakerText,
        suffix: sp.suffix,
      },
    ]);
    expect(restored).toBe('\\n<\\C[1]Receptionist\\C[0]>Hello');
    expect(restored).not.toMatch(/⟦T\d+⟧/);
  });

  it('preserves \\$ and $& literals without JS $-replacement-pattern corruption', () => {
    const raw = 'Price: \\$100 and $& total';
    const res = expectTranslatable(shieldText(raw, 'dialogue'));
    expect(res.body.tokens).toEqual(['\\$']);
    expect(unshieldSegment(res.body.shielded, res.body)).toBe(raw);

    // Also test $& inside translated speaker text and replacement value
    const spRes = expectTranslatable(shieldText('\\n<Shop>Buy', 'dialogue'));
    const sp = spRes.speakers[0];
    const restored = unshieldSegment('⟦S0⟧Cost $& $$10', spRes.body, [
      { placeholder: sp.placeholder, prefix: sp.prefix, text: '$& $$Shop', suffix: sp.suffix },
    ]);
    expect(restored).toBe('\\n<$& $$Shop>Cost $& $$10');
  });

  it('rejects empty, whitespace-only, and placeholder-only outputs', () => {
    expect(verifyShieldedPlaceholders('', 0, 0)).toBe(false);
    expect(verifyShieldedPlaceholders('   \t\n', 0, 0)).toBe(false);
    expect(verifyShieldedPlaceholders('⟦T0⟧', 1, 0)).toBe(false);
    expect(verifyShieldedPlaceholders('  ⟦S0⟧  ', 0, 1)).toBe(false);
  });

  it('enforces exact canonical multiset equality for tokens and speakers', () => {
    expect(verifyShieldedPlaceholders('⟦T0⟧ Hello ⟦T1⟧ ⟦S0⟧', 2, 1)).toBe(true);

    // Duplicated T0, missing T1
    expect(verifyShieldedPlaceholders('⟦T0⟧ Hello ⟦T0⟧', 2, 0)).toBe(false);
    // Missing S0
    expect(verifyShieldedPlaceholders('Hello', 0, 1)).toBe(false);
    // Duplicated S0
    expect(verifyShieldedPlaceholders('⟦S0⟧ Hello ⟦S0⟧', 0, 1)).toBe(false);
    // Non-canonical leading-zero indices
    expect(verifyShieldedPlaceholders('⟦T00⟧ Hello', 1, 0)).toBe(false);
    expect(verifyShieldedPlaceholders('⟦S01⟧ Hello', 0, 2)).toBe(false);
    // Out-of-range indices
    expect(verifyShieldedPlaceholders('⟦T99⟧ Hello', 1, 0)).toBe(false);
    expect(verifyShieldedPlaceholders('⟦S99⟧ Hello', 0, 1)).toBe(false);
  });

  it('rejects newly synthesized bracket escapes, choice plugin syntax, and speaker delimiters', () => {
    // Bracket escapes rejected in any context
    expect(verifyShieldedPlaceholders('Hello \\js[alert(1)]', 0, 0)).toBe(false);
    expect(verifyShieldedPlaceholders('Hello \\SE[1]', 0, 0)).toBe(false);

    // Choice plugin syntax rejected when rejectChoicePluginSyntax is true
    const choiceInjections = [
      'if(s[1])Go',
      '  if(s[1])Go',
      'en(s[1])Go',
      '<<v[1] < 10>>Go',
      'Attack <<v[1] > 0>>',
      '<p:pic,0,0>Go',
    ];
    for (const bad of choiceInjections) {
      expect(
        verifyShieldedPlaceholders(bad, 0, 0, { rejectChoicePluginSyntax: true }),
        bad
      ).toBe(false);
    }
    expect(
      verifyShieldedPlaceholders('⟦T0⟧if(s[2])Go', 1, 0, { rejectChoicePluginSyntax: true })
    ).toBe(false);

    // Speaker delimiters
    expect(
      verifyShieldedPlaceholders('Receptionist\n(Inn)', 0, 0, { rejectSpeakerDelimiters: true })
    ).toBe(false);
    expect(
      verifyShieldedPlaceholders('Hero\rRival', 0, 0, { rejectSpeakerDelimiters: true })
    ).toBe(false);
    expect(
      verifyShieldedPlaceholders('Hero > Rival', 0, 0, { rejectSpeakerDelimiters: true })
    ).toBe(false);
    expect(
      verifyShieldedPlaceholders('Receptionist', 0, 0, { rejectSpeakerDelimiters: true })
    ).toBe(true);

    // Permitted when rejectSpeakerDelimiters is omitted or false
    expect(verifyShieldedPlaceholders('Line 1\nLine 2', 0, 0)).toBe(true);
    expect(verifyShieldedPlaceholders('Hero > Rival', 0, 0)).toBe(true);
    expect(
      verifyShieldedPlaceholders('Line 1\nLine 2', 0, 0, { rejectSpeakerDelimiters: false })
    ).toBe(true);
    expect(
      verifyShieldedPlaceholders('Hero > Rival', 0, 0, { rejectSpeakerDelimiters: false })
    ).toBe(true);
  });

  describe('linear-time ReDoS regression and head + tail split', () => {
    it('handles unclosed-delimiter adversarial inputs in < 500 ms with exact token counts', () => {
      const cases: readonly [string, number][] = [
        ['hello ' + '\\a['.repeat(33_333), 33_333],
        [' if('.repeat(25_000), 0],
        ['<a:'.repeat(33_333), 0],
        ['hello ' + '\\n<'.repeat(33_333), 33_333],
      ];

      for (const [input, expectedTokens] of cases) {
        const t0 = performance.now();
        const res = expectTranslatable(shieldText(input, 'choice'));
        const shieldElapsed = performance.now() - t0;
        expect(shieldElapsed).toBeLessThan(500);
        expect(res.body.tokens.length).toBe(expectedTokens);

        const t1 = performance.now();
        const valid = verifyShieldedPlaceholders(input, 0, 0, {
          rejectChoicePluginSyntax: true,
        });
        const verifyElapsed = performance.now() - t1;
        expect(verifyElapsed).toBeLessThan(500);
        expect(valid).toBe(true);
      }
    });

    it('reuses linear-time backslash shielding inside speaker inner text', () => {
      const input = '\\n<' + '\\a['.repeat(33_333) + 'hello>';
      const t0 = performance.now();
      const res = expectTranslatable(shieldText(input, 'dialogue'));
      const elapsed = performance.now() - t0;
      expect(elapsed).toBeLessThan(500);
      expect(res.speakers).toHaveLength(1);
      expect(res.speakers[0].inner.tokens.length).toBe(33_333);
    });

    it('handles closed-prefix + trailing-unclosed head + tail split accurately and in < 500 ms', () => {
      const functional = '\\C[1]hello\\a[unclosed\\G';
      const res = expectTranslatable(shieldText(functional, 'dialogue'));
      expect(res.body.shielded).toBe('⟦T0⟧hello⟦T1⟧[unclosed⟦T2⟧');
      expect(res.body.tokens).toEqual(['\\C[1]', '\\a', '\\G']);
      expect(unshieldSegment(res.body.shielded, res.body)).toBe(functional);

      const adversarial = '\\C[1]hello' + '\\a['.repeat(33_333);
      const t0 = performance.now();
      const advRes = expectTranslatable(shieldText(adversarial, 'choice'));
      const shieldElapsed = performance.now() - t0;
      expect(shieldElapsed).toBeLessThan(500);
      expect(advRes.body.tokens.length).toBe(33_334);

      const t1 = performance.now();
      const valid = verifyShieldedPlaceholders('\\C[1]' + '\\a['.repeat(33_333), 0, 0);
      const verifyElapsed = performance.now() - t1;
      expect(verifyElapsed).toBeLessThan(500);
      expect(valid).toBe(false);
    });

    it('shields stacked choice prefixes in single-pass O(L) with strictly monotonic indices', () => {
      const stacked = 'if(s[1])'.repeat(12_500) + 'Option';
      const t0 = performance.now();
      const stackedRes = expectTranslatable(shieldText(stacked, 'choice'));
      const elapsed = performance.now() - t0;
      expect(elapsed).toBeLessThan(500);
      expect(stackedRes.body.tokens.length).toBe(12_500);

      const multiGroup = 'Hello if(s[1])en(s[2])World if(s[3])End';
      const mgRes = expectTranslatable(shieldText(multiGroup, 'choice'));
      expect(mgRes.body.shielded).toBe('Hello ⟦T0⟧⟦T1⟧World ⟦T2⟧End');
      expect(mgRes.body.tokens).toEqual(['if(s[1])', 'en(s[2])', 'if(s[3])']);
      expect(
        verifyShieldedPlaceholders(mgRes.body.shielded, 3, 0, { rejectChoicePluginSyntax: true })
      ).toBe(true);
      expect(unshieldSegment(mgRes.body.shielded, mgRes.body)).toBe(multiGroup);

      const postEscape = '\\C[1]if(s[1])en(s[2])Option';
      const peRes = expectTranslatable(shieldText(postEscape, 'choice'));
      expect(peRes.body.shielded).toBe('⟦T0⟧⟦T1⟧⟦T2⟧Option');
      expect(peRes.body.tokens).toEqual(['\\C[1]', 'if(s[1])', 'en(s[2])']);

      const colonPreceded = '<p:UI_pic,0,0>if(s[1])Option';
      const cpRes = expectTranslatable(shieldText(colonPreceded, 'choice'));
      expect(cpRes.body.shielded).toBe('⟦T0⟧⟦T1⟧Option');
      expect(cpRes.body.tokens).toEqual(['<p:UI_pic,0,0>', 'if(s[1])']);
      expect(
        verifyShieldedPlaceholders(cpRes.body.shielded, 2, 0, { rejectChoicePluginSyntax: true })
      ).toBe(true);
      expect(unshieldSegment(cpRes.body.shielded, cpRes.body)).toBe(colonPreceded);

      const anglePreceded = '<<v[1] < 2>>en(s[2])Option';
      const apRes = expectTranslatable(shieldText(anglePreceded, 'choice'));
      expect(apRes.body.shielded).toBe('⟦T0⟧⟦T1⟧Option');
      expect(apRes.body.tokens).toEqual(['<<v[1] < 2>>', 'en(s[2])']);
      expect(
        verifyShieldedPlaceholders(apRes.body.shielded, 2, 0, { rejectChoicePluginSyntax: true })
      ).toBe(true);
      expect(unshieldSegment(apRes.body.shielded, apRes.body)).toBe(anglePreceded);
    });
  });

  describe('nested choice-plugin placeholder expansion, compaction & surviving-speaker renumbering', () => {
    it('expands nested escapes, format specifiers, and speakers inside choice tokens and compacts indices', () => {
      const c1 = expectTranslatable(shieldText('if(\\V[1] > 0)Option', 'choice'));
      expect(c1.body.shielded).toBe('⟦T0⟧Option');
      expect(c1.body.tokens).toEqual(['if(\\V[1] > 0)']);
      expect(
        verifyShieldedPlaceholders(c1.body.shielded, 1, 0, { rejectChoicePluginSyntax: true })
      ).toBe(true);
      expect(unshieldSegment(c1.body.shielded, c1.body)).toBe('if(\\V[1] > 0)Option');

      const c2 = expectTranslatable(
        shieldText('\\C[1]if(\\V[1] > 0)en(\\s[235])Option', 'choice')
      );
      expect(c2.body.shielded).toBe('⟦T0⟧⟦T1⟧⟦T2⟧Option');
      expect(c2.body.tokens).toEqual(['\\C[1]', 'if(\\V[1] > 0)', 'en(\\s[235])']);
      expect(
        verifyShieldedPlaceholders(c2.body.shielded, 3, 0, { rejectChoicePluginSyntax: true })
      ).toBe(true);
      expect(unshieldSegment(c2.body.shielded, c2.body)).toBe(
        '\\C[1]if(\\V[1] > 0)en(\\s[235])Option'
      );

      const c3 = expectTranslatable(shieldText('Kiss <<\\V[182] < 100>>', 'choice'));
      expect(c3.body.shielded).toBe('Kiss ⟦T0⟧');
      expect(c3.body.tokens).toEqual(['<<\\V[182] < 100>>']);
      expect(
        verifyShieldedPlaceholders(c3.body.shielded, 1, 0, { rejectChoicePluginSyntax: true })
      ).toBe(true);
      expect(unshieldSegment(c3.body.shielded, c3.body)).toBe('Kiss <<\\V[182] < 100>>');

      const c4 = expectTranslatable(shieldText('<p:img_%1,0,0>Option', 'choice'));
      expect(c4.body.shielded).toBe('⟦T0⟧Option');
      expect(c4.body.tokens).toEqual(['<p:img_%1,0,0>']);
      expect(
        verifyShieldedPlaceholders(c4.body.shielded, 1, 0, { rejectChoicePluginSyntax: true })
      ).toBe(true);
      expect(unshieldSegment(c4.body.shielded, c4.body)).toBe('<p:img_%1,0,0>Option');

      const c5 = expectTranslatable(shieldText('if(\\n<A>)Option', 'choice'));
      expect(c5.body.shielded).toBe('⟦T0⟧Option');
      expect(c5.body.tokens).toEqual(['if(\\n<A>)']);
      expect(c5.speakers).toHaveLength(0);
      expect(
        verifyShieldedPlaceholders(c5.body.shielded, 1, 0, { rejectChoicePluginSyntax: true })
      ).toBe(true);
      expect(unshieldSegment(c5.body.shielded, c5.body)).toBe('if(\\n<A>)Option');

      // Surviving-speaker compaction (S1 -> S0) + mutated round-trip
      const c6 = expectTranslatable(shieldText('if(\\n<A>)\\n<B>Option', 'choice'));
      expect(c6.body.shielded).toBe('⟦T0⟧⟦S0⟧Option');
      expect(c6.body.tokens).toEqual(['if(\\n<A>)']);
      expect(c6.speakers).toHaveLength(1);
      expect(c6.speakers[0].placeholder).toBe('⟦S0⟧');
      expect(
        verifyShieldedPlaceholders(c6.body.shielded, 1, 1, { rejectChoicePluginSyntax: true })
      ).toBe(true);
      expect(
        unshieldSegment('⟦T0⟧⟦S0⟧Go', c6.body, [
          {
            placeholder: c6.speakers[0].placeholder,
            prefix: c6.speakers[0].prefix,
            text: 'Bob',
            suffix: c6.speakers[0].suffix,
          },
        ])
      ).toBe('if(\\n<A>)\\n<Bob>Go');

      // Post-compaction { kind: 'skip' } ordering
      expect(shieldText('if(\\n<A>)', 'choice')).toEqual({ kind: 'skip' });
    });
  });
});
