import { describe, expect, it } from 'vitest';
import { GoogleV2Provider } from '../src/translate/providers/google-v2.js';
import { parseCliArgs, collectProviderSecrets } from '../src/cli-args.js';
import { computeModelHash } from '../src/storage/translation-cache.js';

function makeBatchExecuteBody(translatedSegments: string[]): string {
  const segs = translatedSegments.map((s) => [s, null, null, null, null, null, 'src', 1]);
  const inner = [null, [[[null, null, null, null, null, segs, null, null, null, []]], 'en', 1, 'ja']];
  const outer = [['wrb.fr', 'MkEWBc', JSON.stringify(inner), null, null, null, 'generic']];
  const line = JSON.stringify(outer);
  return `)]}'\n\n${line.length}\n${line}\n25\n[["e",4,null,null,100]]\n`;
}

describe('GoogleV2Provider', () => {
  it('sends MkEWBc POST form body and parses rt=c response', async () => {
    let seenUrl = '';
    let seenMethod = '';
    let seenBody = '';

    const provider = new GoogleV2Provider({
      interChunkDelayMs: 0,
      fetchFn: async (input, init) => {
        seenUrl = String(input);
        seenMethod = init?.method ?? '';
        seenBody = String(init?.body ?? '');
        return new Response(makeBatchExecuteBody(['Hello', '\nThank you']), { status: 200 });
      },
    });

    const result = await provider.translateBatch(['こんにちは', 'ありがとう'], {
      targetLang: 'en',
      sourceLang: 'ja',
    });

    expect(seenUrl).toContain('batchexecute?rpcids=MkEWBc');
    expect(seenMethod).toBe('POST');
    expect(seenBody).toContain('f.req=');
    expect(result).toEqual({ status: 'ok', translations: ['Hello', 'Thank you'] });
  });

  it('returns bisect on line count mismatch', async () => {
    const provider = new GoogleV2Provider({
      interChunkDelayMs: 0,
      fetchFn: async () => new Response(makeBatchExecuteBody(['Only one line']), { status: 200 }),
    });

    const result = await provider.translateBatch(['one', 'two'], { targetLang: 'en' });
    expect(result.status).toBe('bisect');
  });

  it('parses CLI args, returns no secrets, and hashes cache key as default', () => {
    const cmd = parseCliArgs(
      [
        'translate',
        '--game-dir',
        '/tmp/game',
        '--addon-data-dir',
        '/tmp/data',
        '--provider',
        'google-v2',
        '--target-lang',
        'en',
      ],
      {}
    );
    expect(cmd.kind).toBe('translate');
    if (cmd.kind === 'translate') {
      expect(cmd.providerConfig).toEqual({ provider: 'google-v2' });
      expect(collectProviderSecrets(cmd.providerConfig)).toEqual([]);
    }
    expect(computeModelHash({ provider: 'google-v2' })).toBe('default');
  });
});
