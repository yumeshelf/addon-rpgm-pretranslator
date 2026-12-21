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
  readonly required?: boolean;
  readonly default?: string | number | boolean;
  readonly options?: readonly string[];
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

interface ManifestDoc {
  readonly manifestVersion: number;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly author: string;
  readonly description: string;
  readonly category: string;
  readonly strategy: string;
  readonly minAppVersion: string;
  readonly engineCompatibility: readonly { readonly tag: string; readonly variants?: readonly string[] }[];
  readonly variants: readonly ManifestVariant[];
  readonly credentialsSchema: readonly {
    readonly key: string;
    readonly label: string;
    readonly envVar: string;
    readonly required: boolean;
  }[];
  readonly actions: readonly ManifestAction[];
}

function interpolateTemplate(
  template: readonly string[],
  values: Readonly<Record<string, string | undefined>>
): string[] {
  const out: string[] = [];
  for (let i = 0; i < template.length; i++) {
    const token = template[i];
    const match = /^\{\{([^}]+)\}\}$/.exec(token);
    if (match) {
      const val = values[match[1]];
      if (val === undefined) {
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

  it('conforms to YumeShelf manifestVersion 1 task schema and omits self-hash fields in local manifest', () => {
    expect(localManifest.manifestVersion).toBe(1);
    expect(localManifest.id).toBe('rpgm-pretranslator');
    expect(localManifest.version).toBe(pkg.version);
    expect(localManifest.strategy).toBe('task');
    expect(localManifest.category).toBe('translation');
    expect(localManifest.minAppVersion).toBe('3.1.0');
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

    for (const cred of localManifest.credentialsSchema) {
      expect(cred.label.trim().length).toBeGreaterThan(0);
    }

    expect(localManifest.actions.map((a) => a.id)).toEqual(['translate', 'restore', 'clear-cache']);
    for (const action of localManifest.actions) {
      expect(action.label.trim().length).toBeGreaterThan(0);
      expect(action.progressFormat).toBe('json-stream');
      for (const field of action.inputSchema ?? []) {
        expect(field.label.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('maintains argsTemplate <-> parseCliArgs parity for both all-populated and optional-pruned placeholders', () => {
    const gameDir = path.resolve('contract-game');
    const addonDataDir = path.resolve('contract-data');
    const env = { OPENAI_API_KEY: 'sk-contract-test' };

    const translateAction = localManifest.actions.find((a) => a.id === 'translate')!;
    const restoreAction = localManifest.actions.find((a) => a.id === 'restore')!;
    const clearCacheAction = localManifest.actions.find((a) => a.id === 'clear-cache')!;

    // 1. All-populated translate args
    const fullTranslateArgv = interpolateTemplate(translateAction.argsTemplate, {
      gameDir,
      addonDataDir,
      provider: 'openai',
      targetLang: 'en',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      maxLineWidth: '48',
      concurrency: '4',
    });
    const parsedFull = parseCliArgs(fullTranslateArgv, env) as TranslateCommand;
    expect(parsedFull.kind).toBe('translate');
    expect(parsedFull.maxLineWidth).toBe(48);
    expect(parsedFull.concurrency).toBe(4);
    expect(parsedFull.providerConfig).toEqual({
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-contract-test',
    });

    // 2. Optional-pruned translate args (baseUrl and model omitted)
    const prunedTranslateArgv = interpolateTemplate(translateAction.argsTemplate, {
      gameDir,
      addonDataDir,
      provider: 'openai',
      targetLang: 'en',
      baseUrl: undefined,
      model: undefined,
      maxLineWidth: '52',
      concurrency: '3',
    });
    expect(prunedTranslateArgv).not.toContain('--base-url');
    expect(prunedTranslateArgv).not.toContain('--model');
    const parsedPruned = parseCliArgs(prunedTranslateArgv, env) as TranslateCommand;
    expect(parsedPruned.providerConfig).toEqual({
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-contract-test',
    });

    // 3. Restore args
    const restoreArgv = interpolateTemplate(restoreAction.argsTemplate, {
      gameDir,
      addonDataDir,
    });
    expect(parseCliArgs(restoreArgv, {})).toMatchObject({
      kind: 'restore',
      gameDir,
      addonDataDir,
    });

    // 4. Clear-cache args
    const clearArgv = interpolateTemplate(clearCacheAction.argsTemplate, {
      gameDir,
      addonDataDir,
      scope: 'this-game',
    });
    expect(parseCliArgs(clearArgv, {})).toMatchObject({
      kind: 'clear-cache',
      scope: 'this-game',
      gameDir,
      addonDataDir,
    });
  });

  it('verifies registry manifest HTTPS downloadUrl and SHA-256 parity with built release ZIP', () => {
    const variant = registryManifest.variants[0];
    expect(variant.runtime).toBe('node');
    expect(variant.entryPoint).toBe('dist/cli.mjs');
    expect(variant.downloadUrl).toMatch(
      /^https:\/\/github\.com\/yumeshelf\/addon-rpgm-pretranslator\/releases\/download\/v.+\.zip$/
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
