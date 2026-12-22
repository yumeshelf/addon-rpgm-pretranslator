import { describe, expect, it } from 'vitest';
import { composeInstructions, parseCliArgs } from '../src/cli-args.js';
import {
  buildSystemInstruction,
  OpenAICompatibleProvider,
  SYSTEM_INSTRUCTION,
} from '../src/translate/providers/openai-compatible.js';
import { OllamaProvider } from '../src/translate/providers/ollama.js';
import { computeModelHash } from '../src/storage/translation-cache.js';
import { sha256Hex } from '../src/storage/atomic-fs.js';

describe('LLM two-tier instructions', () => {
  it('returns exact SYSTEM_INSTRUCTION when instructions are empty', () => {
    expect(buildSystemInstruction(undefined)).toBe(SYSTEM_INSTRUCTION);
    expect(buildSystemInstruction('   \n  ')).toBe(SYSTEM_INSTRUCTION);
  });

  it('keeps SYSTEM_INSTRUCTION prefix intact and appends custom guidance', () => {
    const out = buildSystemInstruction('Keep honorifics.');
    expect(out.startsWith(SYSTEM_INSTRUCTION)).toBe(true);
    expect(out).toContain('Keep honorifics.');
  });

  it('composes baseInstructions before per-run instructions and ignores blanks', () => {
    expect(composeInstructions(undefined, undefined)).toBeUndefined();
    expect(composeInstructions('  Base  ', '  ')).toBe('Base');
    expect(composeInstructions('', '  Game  ')).toBe('Game');
    expect(composeInstructions('Base', 'Game')).toBe('Base\n\nGame');
  });

  it('parses --base-instructions and --instructions for ollama and openai', () => {
    const cmd = parseCliArgs(
      [
        'translate',
        '--game-dir',
        '/tmp/game',
        '--addon-data-dir',
        '/tmp/data',
        '--provider',
        'ollama',
        '--model',
        'gemma4:12b',
        '--target-lang',
        'en',
        '--base-instructions',
        'Global glossary',
        '--instructions',
        'Character uses casual tone',
      ],
      {}
    );
    expect(cmd.kind).toBe('translate');
    if (cmd.kind === 'translate' && cmd.providerConfig.provider === 'ollama') {
      expect(cmd.providerConfig.instructions).toBe('Global glossary\n\nCharacter uses casual tone');
    } else {
      throw new Error('Expected ollama translate command');
    }
  });

  it('sends composed system instruction in OpenAI and Ollama request bodies', async () => {
    let openaiSystem = '';
    const openai = new OpenAICompatibleProvider({
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'local',
      instructions: 'Base\n\nPer-game',
      fetchFn: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        openaiSystem = parsed.messages[0]?.content ?? '';
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"items":[{"id":0,"text":"Hi"}]}' } }] }),
          { status: 200 }
        );
      },
    });
    await openai.translateBatch(['こんにちは'], { targetLang: 'en' });
    expect(openaiSystem).toContain(SYSTEM_INSTRUCTION);
    expect(openaiSystem).toContain('Base\n\nPer-game');

    let ollamaSystem = '';
    const ollama = new OllamaProvider({
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'gemma4:12b',
      instructions: 'Base\n\nPer-game',
      fetchFn: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string }>;
        };
        ollamaSystem = parsed.messages[0]?.content ?? '';
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"items":[{"id":0,"text":"Hi"}]}' } }] }),
          { status: 200 }
        );
      },
    });
    await ollama.translateBatch(['こんにちは'], { targetLang: 'en' });
    expect(ollamaSystem).toContain(SYSTEM_INSTRUCTION);
    expect(ollamaSystem).toContain('Base\n\nPer-game');
  });

  it('changes translation cache hash when instructions change', () => {
    const base = {
      provider: 'ollama' as const,
      normalizedBaseUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'gemma4:12b',
    };
    const hDefault = computeModelHash({ ...base, promptVersion: 'v2' });
    const hA = computeModelHash({
      ...base,
      promptVersion: `v2:${sha256Hex('A').slice(0, 12)}`,
    });
    const hB = computeModelHash({
      ...base,
      promptVersion: `v2:${sha256Hex('B').slice(0, 12)}`,
    });
    expect(hA).not.toBe(hDefault);
    expect(hB).not.toBe(hA);
  });
});
