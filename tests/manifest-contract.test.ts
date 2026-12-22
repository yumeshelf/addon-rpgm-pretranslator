import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createDeterministicZip } from '../scripts/build.mjs';
import { parseCliArgs, type TranslateCommand } from '../src/cli-args.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface ManifestInputField {
  readonly key: string;
  readonly type: string;
  readonly label: string;
  readonly description?: string;
  readonly required?: boolean;
  readonly default?: string | number | boolean;
  readonly options?: readonly string[];
  readonly optionLabels?: Readonly<Record<string, string>>;
  readonly visibleWhen?: {
    readonly field: string;
    readonly equals?: string | number | boolean;
    readonly oneOf?: readonly (string | number | boolean)[];
  };
}

interface ManifestAction {
  readonly id: string;
  readonly label: string;
  readonly argsTemplate: readonly string[];
  readonly inputSchema?: readonly ManifestInputField[];
  readonly progressFormat?: string;
  readonly mutatesGameFiles?: boolean;
  readonly cancellable?: boolean;
}

interface ManifestVariant {
  readonly id?: string;
  readonly runtime?: string;
  readonly entryPoint?: string;
  readonly downloadUrl?: string;
  readonly sha256?: string;
}

interface ManifestDirectorySwap {
  readonly itemCategoryId: string;
  readonly selectionSettingKey: string;
  readonly targetCandidates: readonly string[];
}

interface ManifestItemCategory {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  readonly root: string;
  readonly patterns?: readonly string[];
  readonly paths?: readonly string[];
  readonly descriptorFile?: string;
  readonly selectableAs?: string;
  readonly description?: string;
}

interface ManifestConfigField {
  readonly key: string;
  readonly type: string;
  readonly label: string;
  readonly required?: boolean;
  readonly options?: readonly string[];
}

interface ManifestDoc {
  readonly manifestVersion: number;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly author: string;
  readonly description: string;
  readonly category: string;
  readonly strategy?: string;
  readonly minAppVersion: string;
  readonly cleanOnExitDefault?: boolean;
  readonly pinnedActions?: readonly string[];
  readonly directorySwap?: ManifestDirectorySwap;
  readonly itemsSchema?: readonly ManifestItemCategory[];
  readonly configSchema?: readonly ManifestConfigField[];
  readonly engineCompatibility: readonly { readonly tag: string; readonly variants?: readonly string[] }[];
  readonly variants: readonly ManifestVariant[];
  readonly credentialsSchema: readonly {
    readonly key: string;
    readonly label: string;
    readonly description?: string;
    readonly envVar: string;
    readonly required: boolean;
  }[];
  readonly actions: readonly ManifestAction[];
}

function isFieldVisible(
  field: ManifestInputField,
  values: Readonly<Record<string, string | undefined>>
): boolean {
  const pred = field.visibleWhen;
  if (!pred) return true;
  const actual = values[pred.field];
  if (pred.equals !== undefined) {
    return actual === String(pred.equals);
  }
  if (pred.oneOf !== undefined) {
    return actual !== undefined && pred.oneOf.map(String).includes(actual);
  }
  return true;
}

function interpolateTemplate(
  template: readonly string[],
  values: Readonly<Record<string, string | undefined>>,
  inputSchema?: readonly ManifestInputField[]
): string[] {
  const fieldMap = new Map((inputSchema ?? []).map((f) => [f.key, f]));
  const out: string[] = [];
  for (let i = 0; i < template.length; i++) {
    const token = template[i];
    const match = /^\{\{([^}]+)\}\}$/.exec(token);
    if (match) {
      const key = match[1];
      const field = fieldMap.get(key);
      const val = field && !isFieldVisible(field, values) ? undefined : values[key];
      if (val === undefined || val === '') {
        // Optional placeholder pruning: drop preceding --flag token
        if (out.length > 0 && out[out.length - 1].startsWith('--')) {
          out.pop();
        }
        continue;
      }
      out.push(val);
    } else {
      out.push(token);
    }
  }
  return out;
}

describe('manifest.json & registry/rpgm-pretranslator.json contract', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    readonly version: string;
  };
  const localManifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8')
  ) as ManifestDoc;
  const registryManifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'registry', 'rpgm-pretranslator.json'), 'utf8')
  ) as ManifestDoc;

  it('conforms to YumeShelf capability-based manifest schema (no strategy) and omits self-hash fields in local manifest', () => {
    expect(localManifest.manifestVersion).toBe(1);
    expect(localManifest.id).toBe('rpgm-pretranslator');
    expect(localManifest.version).toBe(pkg.version);
    expect(localManifest.version).toBe('2.1.0');
    expect(localManifest.author).toBe('loerei');
    expect(localManifest.strategy).toBeUndefined();
    expect(localManifest.category).toBe('translation');
    expect(localManifest.minAppVersion).toBe('3.5.0');
    expect(localManifest.cleanOnExitDefault).toBe(false);
    expect(localManifest.pinnedActions).toEqual(['actions_tab']);
    expect(localManifest.directorySwap).toEqual({
      itemCategoryId: 'translations',
      selectionSettingKey: 'activeTranslation',
      targetCandidates: ['data', 'www/data', 'bin/data', 'bin/www/data'],
    });
    expect(localManifest.itemsSchema).toEqual([
      {
        id: 'translations',
        label: 'Translations',
        kind: 'directory-pattern',
        root: 'gameDir',
        patterns: [
          'data.yumeshelf-lang-*',
          'www/data.yumeshelf-lang-*',
          'bin/data.yumeshelf-lang-*',
          'bin/www/data.yumeshelf-lang-*',
        ],
        descriptorFile: '.yumeshelf-item.json',
        selectableAs: 'activeTranslation',
      },
      {
        id: 'cache',
        label: 'Translation Cache',
        kind: 'path',
        root: 'addonDataDir',
        paths: ['cache/{{gameHash}}'],
      },
      {
        id: 'bergamot-models',
        label: 'Bergamot Models',
        kind: 'path',
        root: 'addonDataDir',
        paths: ['bergamot-models'],
        description: expect.stringContaining('Shared across all RPGM games'),
      },
    ]);
    const bergamotCategory = localManifest.itemsSchema?.find((c) => c.id === 'bergamot-models');
    expect(bergamotCategory?.description).toContain('removes downloaded offline models for all games');
    expect(localManifest.configSchema).toEqual([
      {
        key: 'activeTranslation',
        type: 'select',
        label: 'Active Translation',
        required: false,
      },
      {
        key: 'baseInstructions',
        type: 'string',
        label: 'Base Instructions (LLM)',
        description:
          'Optional default translation instructions injected before per-run Instructions when using Ollama or OpenAI-Compatible API (e.g. glossary, tone, honorifics).',
        required: false,
      },
    ]);
    expect(localManifest.configSchema?.[0]?.options).toBeUndefined();
    expect(localManifest.description.toLowerCase()).not.toContain('immutable');
    expect(localManifest.engineCompatibility).toEqual([{ tag: 'RPGM', variants: ['mv', 'mz'] }]);

    expect(localManifest.variants).toHaveLength(1);
    expect(localManifest.variants[0].runtime).toBe('node');
    expect(localManifest.variants[0].entryPoint).toBe('dist/cli.mjs');
    expect(localManifest.variants[0].downloadUrl).toBeUndefined();
    expect(localManifest.variants[0].sha256).toBeUndefined();

    expect(localManifest.credentialsSchema).toEqual([
      expect.objectContaining({
        key: 'openaiApiKey',
        envVar: 'OPENAI_API_KEY',
        required: false,
      }),
      expect.objectContaining({
        key: 'deeplApiKey',
        envVar: 'DEEPL_API_KEY',
        required: false,
      }),
    ]);

    expect(localManifest.credentialsSchema[0]?.description).toBeTruthy();
    expect(localManifest.credentialsSchema[0]?.description).not.toContain('Ollama');

    for (const cred of localManifest.credentialsSchema) {
      expect(cred.label.trim().length).toBeGreaterThan(0);
    }

    expect(localManifest.actions.map((a) => a.id)).toEqual(['translate']);
    for (const action of localManifest.actions) {
      expect(action.label.trim().length).toBeGreaterThan(0);
      expect(action.progressFormat).toBe('json-stream');
      for (const field of action.inputSchema ?? []) {
        expect(field.label.trim().length).toBeGreaterThan(0);
      }
    }
    const providerField = localManifest.actions[0].inputSchema?.find((f) => f.key === 'provider');
    expect(providerField?.options).toEqual(['google-gtx', 'google-v2', 'ollama', 'bergamot', 'openai', 'deepl']);
    expect(providerField?.optionLabels).toEqual({
      'google-gtx': 'Google Translate (Free)',
      'google-v2': 'Google Translate V2 (Free, batchexecute)',
      ollama: 'Ollama (Local LLM)',
      bergamot: 'Bergamot (Offline NMT)',
      openai: 'OpenAI-Compatible API',
      deepl: 'DeepL API',
    });

    const sourceLangField = localManifest.actions[0].inputSchema?.find(
      (f) => f.key === 'sourceLang'
    );
    expect(sourceLangField).toBeDefined();
    expect(sourceLangField?.required).toBe(false);
    expect(sourceLangField?.default).toBeUndefined();
    expect(sourceLangField?.description?.toLowerCase()).toContain('bergamot');

    // Registry manifest schema and description parity with local manifest
    expect(registryManifest.strategy).toBeUndefined();
    expect(registryManifest.version).toBe(localManifest.version);
    expect(registryManifest.author).toBe(localManifest.author);
    expect(registryManifest.minAppVersion).toBe(localManifest.minAppVersion);
    expect(registryManifest.cleanOnExitDefault).toBe(localManifest.cleanOnExitDefault);
    expect(registryManifest.pinnedActions).toEqual(localManifest.pinnedActions);
    expect(registryManifest.directorySwap).toEqual(localManifest.directorySwap);
    expect(registryManifest.itemsSchema).toEqual(localManifest.itemsSchema);
    expect(registryManifest.configSchema).toEqual(localManifest.configSchema);
    expect(registryManifest.credentialsSchema).toEqual(localManifest.credentialsSchema);
    expect(registryManifest.description).toBe(localManifest.description);
    expect(registryManifest.actions).toEqual(localManifest.actions);
  });

  it('maintains disjoint 5-provider argsTemplate <-> parseCliArgs parity and sharedModelsDir pruning', () => {
    const gameDir = path.resolve('contract-game');
    const addonDataDir = path.resolve('contract-data');
    const sharedModelsDir = path.resolve('shared-bergamot-models');
    const env = { OPENAI_API_KEY: 'sk-contract-test', DEEPL_API_KEY: 'deepl-test:fx' };

    const translateAction = localManifest.actions.find((a) => a.id === 'translate')!;
    const schema = translateAction.inputSchema;

    // 1. google-gtx: no base-url, no model, sharedModelsDir pruned when undefined or ""
    for (const emptyShared of [undefined, ''] as const) {
      const gtxArgv = interpolateTemplate(
        translateAction.argsTemplate,
        {
          gameDir,
          addonDataDir,
          provider: 'google-gtx',
          targetLang: 'en',
          openaiBaseUrl: 'https://api.openai.com/v1',
          openaiModel: 'gpt-4o-mini',
          ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
          ollamaModel: 'gemma4:12b',
          deeplBaseUrl: 'https://api-free.deepl.com',
          maxLineWidth: '52',
          concurrency: '3',
          sharedModelsDir: emptyShared,
        },
        schema
      );
      expect(gtxArgv).not.toContain('--base-url');
      expect(gtxArgv).not.toContain('--model');
      expect(gtxArgv).not.toContain('--shared-models-dir');
      expect(gtxArgv).not.toContain('--source-lang');
      const parsed = parseCliArgs(gtxArgv, env) as TranslateCommand;
      expect(parsed.providerConfig).toEqual({ provider: 'google-gtx' });
      expect(parsed.sharedModelsDir).toBeUndefined();
    }

    // 2. openai: only openaiBaseUrl and openaiModel emitted
    const openaiArgv = interpolateTemplate(
      translateAction.argsTemplate,
      {
        gameDir,
        addonDataDir,
        provider: 'openai',
        targetLang: 'en',
        sourceLang: 'ja',
        openaiBaseUrl: 'https://api.openai.com/v1',
        openaiModel: 'gpt-4o-mini',
        ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
        ollamaModel: 'gemma4:12b',
        deeplBaseUrl: 'https://api-free.deepl.com',
        maxLineWidth: '48',
        concurrency: '4',
      },
      schema
    );
    expect(openaiArgv.filter((t) => t === '--base-url')).toHaveLength(1);
    expect(openaiArgv.filter((t) => t === '--model')).toHaveLength(1);
    expect(openaiArgv).not.toContain('gemma4:12b');
    expect(openaiArgv).not.toContain('https://api-free.deepl.com');
    const parsedOpenAi = parseCliArgs(openaiArgv, env) as TranslateCommand;
    expect(parsedOpenAi.sourceLang).toBe('ja');
    expect(parsedOpenAi.maxLineWidth).toBe(48);
    expect(parsedOpenAi.concurrency).toBe(4);
    expect(parsedOpenAi.providerConfig).toEqual({
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-contract-test',
    });

    // 3. openai optional-pruned (sourceLang, openaiBaseUrl, openaiModel omitted)
    const openaiPrunedArgv = interpolateTemplate(
      translateAction.argsTemplate,
      {
        gameDir,
        addonDataDir,
        provider: 'openai',
        targetLang: 'en',
        maxLineWidth: '52',
        concurrency: '3',
      },
      schema
    );
    expect(openaiPrunedArgv).not.toContain('--source-lang');
    expect(openaiPrunedArgv).not.toContain('--base-url');
    expect(openaiPrunedArgv).not.toContain('--model');
    const parsedOpenAiPruned = parseCliArgs(openaiPrunedArgv, env) as TranslateCommand;
    expect(parsedOpenAiPruned.providerConfig).toEqual({
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-contract-test',
    });

    // 4. ollama: only ollamaBaseUrl and ollamaModel emitted
    const ollamaArgv = interpolateTemplate(
      translateAction.argsTemplate,
      {
        gameDir,
        addonDataDir,
        provider: 'ollama',
        targetLang: 'en',
        sourceLang: 'ja',
        openaiBaseUrl: 'https://api.openai.com/v1',
        openaiModel: 'gpt-4o-mini',
        ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
        ollamaModel: 'gemma4:12b',
        deeplBaseUrl: 'https://api-free.deepl.com',
        maxLineWidth: '52',
        concurrency: '2',
      },
      schema
    );
    expect(ollamaArgv.filter((t) => t === '--base-url')).toHaveLength(1);
    expect(ollamaArgv.filter((t) => t === '--model')).toHaveLength(1);
    expect(ollamaArgv).not.toContain('gpt-4o-mini');
    expect(ollamaArgv).not.toContain('https://api-free.deepl.com');
    const parsedOllama = parseCliArgs(ollamaArgv, {}) as TranslateCommand;
    expect(parsedOllama.providerConfig).toEqual({
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'gemma4:12b',
    });

    // 5. bergamot: no base-url, no model, sharedModelsDir forwarded when populated
    const bergamotArgv = interpolateTemplate(
      translateAction.argsTemplate,
      {
        gameDir,
        addonDataDir,
        provider: 'bergamot',
        targetLang: 'en',
        sourceLang: 'ja',
        openaiBaseUrl: 'https://api.openai.com/v1',
        openaiModel: 'gpt-4o-mini',
        ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
        ollamaModel: 'gemma4:12b',
        deeplBaseUrl: 'https://api-free.deepl.com',
        maxLineWidth: '52',
        concurrency: '1',
        sharedModelsDir,
      },
      schema
    );
    expect(bergamotArgv).not.toContain('--base-url');
    expect(bergamotArgv).not.toContain('--model');
    expect(bergamotArgv).toContain('--shared-models-dir');
    const parsedBergamot = parseCliArgs(bergamotArgv, {}) as TranslateCommand;
    expect(parsedBergamot.providerConfig).toEqual({ provider: 'bergamot' });
    expect(parsedBergamot.sourceLang).toBe('ja');
    expect(parsedBergamot.sharedModelsDir).toBe(sharedModelsDir);

    // 6. deepl: only deeplBaseUrl emitted, no model
    const deeplArgv = interpolateTemplate(
      translateAction.argsTemplate,
      {
        gameDir,
        addonDataDir,
        provider: 'deepl',
        targetLang: 'en',
        sourceLang: 'ja',
        openaiBaseUrl: 'https://api.openai.com/v1',
        openaiModel: 'gpt-4o-mini',
        ollamaBaseUrl: 'http://127.0.0.1:11434/v1',
        ollamaModel: 'gemma4:12b',
        deeplBaseUrl: 'https://api-free.deepl.com',
        maxLineWidth: '52',
        concurrency: '3',
      },
      schema
    );
    expect(deeplArgv.filter((t) => t === '--base-url')).toHaveLength(1);
    expect(deeplArgv).not.toContain('--model');
    expect(deeplArgv).not.toContain('https://api.openai.com/v1');
    expect(deeplArgv).not.toContain('http://127.0.0.1:11434/v1');
    const parsedDeepl = parseCliArgs(deeplArgv, env) as TranslateCommand;
    expect(parsedDeepl.providerConfig).toEqual({
      provider: 'deepl',
      baseUrl: 'https://api-free.deepl.com',
      apiKey: 'deepl-test:fx',
    });
  });

  it('verifies registry manifest HTTPS downloadUrl and SHA-256 parity with built release ZIP', () => {
    const variant = registryManifest.variants[0];
    expect(variant.runtime).toBe('node');
    expect(variant.entryPoint).toBe('dist/cli.mjs');
    expect(variant.downloadUrl).toBe(
      `https://github.com/yumeshelf/addon-rpgm-pretranslator/releases/download/v${pkg.version}/rpgm-pretranslator-v${pkg.version}.zip`
    );
    expect(variant.sha256).toMatch(/^[a-f0-9]{64}$/);

    if (process.env.VERIFY_RELEASE_ZIP === '1') {
      const zipPath = path.join(REPO_ROOT, 'dist', `rpgm-pretranslator-v${pkg.version}.zip`);
      expect(fs.existsSync(zipPath)).toBe(true);
      const actualSha = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
      expect(variant.sha256).toBe(actualSha);
    }
  });
});

describe('createDeterministicZip wire-format, IEEE CRC-32, sorting & LF normalization', () => {
  it('produces byte-identical ZIP32 buffers for unsorted CRLF vs LF inputs with exact wire headers and CRC-32', () => {
    const zipA = createDeterministicZip([
      { name: 'b.txt', content: 'line1\r\nline2' },
      { name: 'a.txt', content: '123456789' },
    ]);
    const zipB = createDeterministicZip([
      { name: 'a.txt', content: '123456789' },
      { name: 'b.txt', content: 'line1\nline2' },
    ]);
    expect(zipA.equals(zipB)).toBe(true);

    // Parse Local File Headers sequentially
    let cursor = 0;
    const localEntries: {
      name: string;
      lfhOffset: number;
      crc32: number;
      inflated: string;
    }[] = [];

    while (cursor + 4 <= zipA.length && zipA.readUInt32LE(cursor) === 0x04034b50) {
      const lfhOffset = cursor;
      const crc32 = zipA.readUInt32LE(lfhOffset + 14);
      const compSize = zipA.readUInt32LE(lfhOffset + 18);
      const nameLen = zipA.readUInt16LE(lfhOffset + 26);
      const extraLen = zipA.readUInt16LE(lfhOffset + 28);
      const name = zipA.subarray(lfhOffset + 30, lfhOffset + 30 + nameLen).toString('utf8');
      const dataStart = lfhOffset + 30 + nameLen + extraLen;
      const compData = zipA.subarray(dataStart, dataStart + compSize);
      const inflated = zlib.inflateRawSync(compData).toString('utf8');
      localEntries.push({ name, lfhOffset, crc32, inflated });
      cursor = dataStart + compSize;
    }

    expect(localEntries.map((e) => e.name)).toEqual(['a.txt', 'b.txt']);
    expect(localEntries[0].crc32).toBe(0xcbf43926);
    expect(localEntries[0].inflated).toBe('123456789');
    expect(localEntries[1].inflated).toBe('line1\nline2');
    expect(localEntries[1].inflated).not.toContain('\r');

    // Parse Central Directory Headers starting at cursor
    const cdOffsetA = cursor;
    expect(zipA.readUInt32LE(cdOffsetA)).toBe(0x02014b50);
    expect(zipA.readUInt16LE(cdOffsetA + 4)).toBe(0x0314);
    expect(zipA.readUInt16LE(cdOffsetA + 12)).toBe(0x0000);
    expect(zipA.readUInt16LE(cdOffsetA + 14)).toBe(0x0021);
    expect(zipA.readUInt32LE(cdOffsetA + 16)).toBe(0xcbf43926);
    expect(zipA.readUInt32LE(cdOffsetA + 38)).toBe(0x81a40000);
  });
});
