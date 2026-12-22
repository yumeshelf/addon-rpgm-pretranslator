import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTranslateAction } from '../src/actions.js';
import type { BergamotModelManifestEntry } from '../src/storage/bergamot-manifest.js';
import { TranslationCache } from '../src/storage/translation-cache.js';
import type { BergamotWasmModule } from '../src/translate/providers/bergamot.js';
import { OPENAI_PROMPT_VERSION } from '../src/translate/providers/openai-compatible.js';
import type { ProgressEvent } from '../src/progress.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILT_CLI = path.join(REPO_ROOT, 'dist', 'cli.mjs');

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];
const activeChildren: ChildProcessWithoutNullStreams[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      handler(req, body, res);
    });
  });
  activeServers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock HTTP server');
  }
  return { url: `http://127.0.0.1:${addr.port}/v1`, server };
}

function buildOpenAiResponse(items: readonly { id: number; text: string }[]): string {
  return JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ items }) } }],
  });
}

function parseOpenAiRequestItems(body: string): { id: number; text: string }[] {
  const parsed = JSON.parse(body) as { messages: { role: string; content: string }[] };
  const userMsg = parsed.messages.find((m) => m.role === 'user');
  const payload = JSON.parse(userMsg!.content) as { items: { id: number; text: string }[] };
  return payload.items;
}

function runCliSubprocess(
  args: readonly string[],
  envOverrides: NodeJS.ProcessEnv = {}
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUILT_CLI, ...args], {
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    activeChildren.push(child);

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function parseJsonStreamStdout(stdout: string): ProgressEvent[] {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return lines.map((line) => {
    const parsed = JSON.parse(line) as ProgressEvent;
    expect(typeof parsed.percent).toBe('number');
    expect(parsed.percent).toBeGreaterThanOrEqual(0);
    expect(parsed.percent).toBeLessThanOrEqual(100);
    expect(typeof parsed.step).toBe('string');
    return parsed;
  });
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function seedFixtureGame(
  gameDir: string,
  layout: 'data' | 'www/data',
  options: { readonly bomAndCrlf?: boolean } = {}
): Promise<{ dataDir: string; originalHashes: Map<string, string> }> {
  const dataDir = layout === 'www/data' ? path.join(gameDir, 'www', 'data') : path.join(gameDir, 'data');
  await fs.mkdir(dataDir, { recursive: true });

  const systemObj = {
    gameTitle: 'テストゲーム',
    currencyUnit: 'G',
  };
  const mapObj = {
    displayName: '始まりの村',
    note: '<TOESスイッチ対象:670>',
    events: [
      null,
      {
        id: 1,
        note: '<DO_NOT_TRANSLATE>',
        pages: [
          {
            list: [
              { code: 401, indent: 0, parameters: ['こんにちは'] },
              { code: 102, indent: 0, parameters: [['はい', 'いいえ'], 1] },
              { code: 402, indent: 0, parameters: [0, 'はい'] },
              { code: 355, indent: 1, parameters: ['console.log("untouched script");'] },
            ],
          },
        ],
      },
    ],
  };

  const files: Record<string, unknown> = {
    'System.json': systemObj,
    'Map001.json': mapObj,
  };

  const originalHashes = new Map<string, string>();
  for (const [name, obj] of Object.entries(files)) {
    let text = JSON.stringify(obj, null, 2);
    if (options.bomAndCrlf) {
      text = text.replace(/\n/g, '\r\n');
    }
    const bodyBuf = Buffer.from(text, 'utf8');
    const buf = options.bomAndCrlf
      ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bodyBuf])
      : bodyBuf;
    await fs.writeFile(path.join(dataDir, name), buf);
    originalHashes.set(name, sha256Buffer(buf));
  }

  return { dataDir, originalHashes };
}

afterEach(async () => {
  while (activeChildren.length > 0) {
    const child = activeChildren.pop()!;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('CLI Subprocess E2E (dist/cli.mjs)', () => {
  it('runs v2 sidecar translate -> cached resume -> Run 2 pristine input & Map099 untouched -> changed:false sidecar on MV (www/data, BOM+CRLF) and MZ (data)', async () => {
    for (const layout of ['www/data', 'data'] as const) {
      const gameDir = await makeTempDir(`rpgm-e2e-${layout.replace('/', '-')}-`);
      const addonDataDir = await makeTempDir('rpgm-e2e-data-');
      const { dataDir, originalHashes } = await seedFixtureGame(gameDir, layout, {
        bomAndCrlf: layout === 'www/data',
      });

      let mode: 'run1' | 'run2' | 'pristine' = 'run1';
      const seenRun2Inputs: string[] = [];

      const { url } = await startMockServer((_req, body, res) => {
        const items = parseOpenAiRequestItems(body);
        if (mode === 'run2') {
          seenRun2Inputs.push(...items.map((i) => i.text));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          buildOpenAiResponse(
            items.map((it) => {
              if (mode === 'run1') return { id: it.id, text: `${it.text}-EN1` };
              if (mode === 'run2') return { id: it.id, text: `${it.text}-FR2` };
              // pristine mode: return original JP untouched so patched.changed === false
              return { id: it.id, text: it.text };
            })
          )
        );
      });

      // 1. Run 1 translate
      const run1 = await runCliSubprocess([
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--model',
        'model-v1',
        '--target-lang',
        'en',
        '--concurrency',
        '1',
      ]);
      expect(run1.code).toBe(0);
      const run1Events = parseJsonStreamStdout(run1.stdout);
      const run1Terminal = run1Events.at(-1)!;
      expect(run1Terminal.percent).toBe(100);
      expect(run1Terminal.step).toContain('0 cached');
      expect(run1Terminal.step).toContain('0 fallback warnings');

      // Verify BOM+CRLF preserved on MV sidecar, non-translatable fields untouched, and original dataDir unchanged
      const mapRaw = await fs.readFile(path.join(gameDir, `${layout}.yumeshelf-lang-en`, 'Map001.json'));
      if (layout === 'www/data') {
        expect(mapRaw[0]).toBe(0xef);
        expect(mapRaw[1]).toBe(0xbb);
        expect(mapRaw[2]).toBe(0xbf);
        expect(mapRaw.subarray(3).toString('utf8')).toContain('\r\n');
      }
      const mapParsed = JSON.parse(
        (layout === 'www/data' ? mapRaw.subarray(3) : mapRaw).toString('utf8')
      ) as {
        displayName: string;
        note: string;
        events: [null, { note: string; pages: [{ list: { code: number; parameters: unknown[] }[] }] }];
      };
      expect(mapParsed.displayName).toBe('始まりの村-EN1');
      expect(mapParsed.note).toBe('<TOESスイッチ対象:670>');
      expect(mapParsed.events[1].note).toBe('<DO_NOT_TRANSLATE>');
      expect(mapParsed.events[1].pages[0].list[2].parameters).toEqual([0, 'はい']); // 402 untouched
      expect(mapParsed.events[1].pages[0].list[3].parameters).toEqual([
        'console.log("untouched script");',
      ]); // 355 untouched
      for (const [name, expectedHash] of originalHashes) {
        expect(sha256Buffer(await fs.readFile(path.join(dataDir, name)))).toBe(expectedHash);
      }

      // 2. 100%-cached resume run: monotonic progress & disjoint "0 translated, N cached"
      const resumeRun = await runCliSubprocess([
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--model',
        'model-v1',
        '--target-lang',
        'en',
      ]);
      expect(resumeRun.code).toBe(0);
      const resumeEvents = parseJsonStreamStdout(resumeRun.stdout);
      for (let i = 1; i < resumeEvents.length; i++) {
        expect(resumeEvents[i].percent).toBeGreaterThanOrEqual(resumeEvents[i - 1].percent);
      }
      expect(resumeEvents.some((e) => e.percent > 10 && e.percent < 100)).toBe(true);
      const resumeTerminal = resumeEvents.at(-1)!;
      expect(resumeTerminal.percent).toBe(100);
      expect(resumeTerminal.step).toMatch(/0 translated, [1-9]\d* cached/);

      // 3. Map099.json in dataDir stays untouched because v2 writes exclusively to ${layout}.yumeshelf-lang-fr/
      const map099Path = path.join(dataDir, 'Map099.json');
      const map099Content = JSON.stringify({ displayName: '追加マップ', events: [null] });
      await fs.writeFile(map099Path, map099Content, 'utf8');

      mode = 'run2';
      const run2 = await runCliSubprocess([
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--model',
        'model-v2',
        '--target-lang',
        'fr',
      ]);
      expect(run2.code).toBe(0);
      // Run 2 received pristine Japanese from dataDir, NOT Run 1's "-EN1"
      expect(seenRun2Inputs).toContain('始まりの村');
      expect(seenRun2Inputs.some((s) => s.includes('-EN1'))).toBe(false);
      // fr sidecar contains Run 2's "-FR2" output
      const frMapRaw = await fs.readFile(path.join(gameDir, `${layout}.yumeshelf-lang-fr`, 'Map001.json'));
      const frMapParsed = JSON.parse(
        (layout === 'www/data' ? frMapRaw.subarray(3) : frMapRaw).toString('utf8')
      ) as { displayName: string };
      expect(frMapParsed.displayName).toBe('始まりの村-FR2');
      // Map099.json untouched in dataDir
      expect(await fs.readFile(map099Path, 'utf8')).toBe(map099Content);
      await fs.rm(map099Path);

      // 4. Run 3 (changed: false) writes separate de sidecar directory byte-identical to original dataDir
      mode = 'pristine';
      const run3 = await runCliSubprocess([
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--model',
        'model-v3',
        '--target-lang',
        'de',
      ]);
      expect(run3.code).toBe(0);
      const mapAfterPristine = await fs.readFile(
        path.join(gameDir, `${layout}.yumeshelf-lang-de`, 'Map001.json')
      );
      expect(sha256Buffer(mapAfterPristine)).toBe(originalHashes.get('Map001.json'));
      for (const [name, expectedHash] of originalHashes) {
        expect(sha256Buffer(await fs.readFile(path.join(dataDir, name)))).toBe(expectedHash);
      }
    }
  });

  it('covers MV (www/data), MZ (data), and nested (bin/www/data) layouts with Ticket 01.5 extraction, --source-lang, descriptors, and cached resume', async () => {
    for (const layout of ['www/data', 'data', 'bin/www/data'] as const) {
      const gameDir = await makeTempDir(`rpgm-e2e-v2-${layout.replaceAll('/', '-')}-`);
      const addonDataDir = await makeTempDir('rpgm-e2e-v2-data-');
      const contentRoot = layout === 'data' ? gameDir : path.join(gameDir, ...layout.split('/').slice(0, -1));
      const dataDir = path.join(gameDir, ...layout.split('/'));
      const jsDir = path.join(contentRoot, 'js');
      await fs.mkdir(dataDir, { recursive: true });
      await fs.mkdir(jsDir, { recursive: true });

      const pluginsJsContent = `var $plugins = [\n${JSON.stringify({
        name: 'MPP_ChoiceEX',
        status: true,
        description: 'Choice EX',
        parameters: { 'Event Comment': 'ChoiceHelp' },
      })}\n];\n`;
      const pluginsJsPath = path.join(jsDir, 'plugins.js');
      await fs.writeFile(pluginsJsPath, pluginsJsContent, 'utf8');
      const pluginsJsHash = sha256Buffer(Buffer.from(pluginsJsContent, 'utf8'));

      const systemObj = { gameTitle: 'サンプルゲーム', currencyUnit: 'G' };
      const mapObj = {
        displayName: '試験の街',
        events: [
          null,
          {
            id: 1,
            pages: [
              {
                list: [
                  { code: 401, indent: 0, parameters: ['ようこそ'] },
                  { code: 108, indent: 0, parameters: ['ChoiceHelp'] },
                  { code: 408, indent: 0, parameters: ['選択肢の説明'] },
                  { code: 357, indent: 0, parameters: ['DTextPicture', 'dText', 'Display', { text: 'ピクチャ表示' }] },
                  { code: 357, indent: 0, parameters: ['UnlistedPlugin', 'secret', 'Hidden', { text: '触らない357' }] },
                  { code: 356, indent: 0, parameters: ['D_TEXT ポップアップ 24'] },
                  { code: 356, indent: 0, parameters: ['CommonPopup add text:通知メッセージ count:60'] },
                  { code: 356, indent: 0, parameters: ['UNLISTED_CMD そのまま356'] },
                  { code: 355, indent: 0, parameters: ['$gameMessage.add("スクリプト台詞");'] },
                  { code: 655, indent: 0, parameters: ["$gameMessage.add('継続台詞');"] },
                  { code: 655, indent: 0, parameters: ['$gameMessage.add(actorName + "は動かない");'] },
                ],
              },
            ],
          },
        ],
      };

      const systemBuf = Buffer.from(JSON.stringify(systemObj, null, 2), 'utf8');
      const mapBuf = Buffer.from(JSON.stringify(mapObj, null, 2), 'utf8');
      await fs.writeFile(path.join(dataDir, 'System.json'), systemBuf);
      await fs.writeFile(path.join(dataDir, 'Map001.json'), mapBuf);
      const originalHashes = new Map<string, string>([
        ['System.json', sha256Buffer(systemBuf)],
        ['Map001.json', sha256Buffer(mapBuf)],
      ]);

      let activeSuffix = '-EN';
      const { url } = await startMockServer((_req, body, res) => {
        const items = parseOpenAiRequestItems(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: `${it.text}${activeSuffix}` }))));
      });

      // Translate to en with explicit --source-lang ja
      const enRes = await runCliSubprocess([
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--model',
        'model-v2',
        '--source-lang',
        'ja',
        '--target-lang',
        'en',
        '--concurrency',
        '1',
      ]);
      expect(enRes.code).toBe(0);
      expect(parseJsonStreamStdout(enRes.stdout).at(-1)!.percent).toBe(100);

      // Cached resume with same --source-lang ja
      const enResume = await runCliSubprocess([
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--model',
        'model-v2',
        '--source-lang',
        'ja',
        '--target-lang',
        'en',
        '--concurrency',
        '1',
      ]);
      expect(enResume.code).toBe(0);
      const resumeEvents = parseJsonStreamStdout(enResume.stdout);
      for (let i = 1; i < resumeEvents.length; i++) {
        expect(resumeEvents[i].percent).toBeGreaterThanOrEqual(resumeEvents[i - 1].percent);
      }
      expect(resumeEvents.at(-1)!.step).toMatch(/0 translated, [1-9]\d* cached/);

      // Translate to vi without --source-lang (defaults to auto)
      activeSuffix = '-VI';
      const viRes = await runCliSubprocess([
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--model',
        'model-v2',
        '--target-lang',
        'vi',
        '--concurrency',
        '1',
      ]);
      expect(viRes.code).toBe(0);
      expect(parseJsonStreamStdout(viRes.stdout).at(-1)!.percent).toBe(100);

      for (const [lang, suffix, expectedSourceLang] of [
        ['en', '-EN', 'ja'],
        ['vi', '-VI', 'auto'],
      ] as const) {
        const sidecarDir = path.join(gameDir, `${layout}.yumeshelf-lang-${lang}`);
        const descriptor = JSON.parse(
          await fs.readFile(path.join(sidecarDir, '.yumeshelf-item.json'), 'utf8')
        ) as {
          label: string;
          swapTarget: string;
          metadata: Record<string, string>;
        };
        expect(descriptor.swapTarget).toBe(layout);
        expect(descriptor.label.length).toBeGreaterThan(0);
        expect(descriptor.metadata.targetLang).toBe(lang);
        expect(descriptor.metadata.sourceLang).toBe(expectedSourceLang);
        expect(descriptor.metadata.provider).toBe('openai');
        expect(descriptor.metadata.model).toBe('model-v2');
        expect(descriptor.metadata.createdAt).toBeTruthy();

        const translatedMap = JSON.parse(
          await fs.readFile(path.join(sidecarDir, 'Map001.json'), 'utf8')
        ) as {
          displayName: string;
          events: [null, { pages: [{ list: { code: number; parameters: unknown[] }[] }] }];
        };
        const list = translatedMap.events[1].pages[0].list;
        expect(translatedMap.displayName).toBe(`試験の街${suffix}`);
        expect(list[0]).toMatchObject({ code: 401, parameters: [`ようこそ${suffix}`] });
        // MPP_ChoiceEX 108 sentinel preserved, 408 translated with code 408 preserved
        expect(list[1]).toMatchObject({ code: 108, parameters: ['ChoiceHelp'] });
        expect(list[2]).toMatchObject({ code: 408, parameters: [`選択肢の説明${suffix}`] });
        // Allowlisted MZ 357 translated, unlisted MZ 357 untouched
        expect(list[3].parameters[3]).toEqual({ text: `ピクチャ表示${suffix}` });
        expect(list[4].parameters[3]).toEqual({ text: '触らない357' });
        // Allowlisted MV 356 translated, unlisted MV 356 untouched
        expect(list[5].parameters).toEqual([`D_TEXT ポップアップ${suffix} 24`]);
        expect(list[6].parameters).toEqual([`CommonPopup add text:通知メッセージ${suffix} count:60`]);
        expect(list[7].parameters).toEqual(['UNLISTED_CMD そのまま356']);
        // Pure-literal $gameMessage.add translated, non-literal untouched
        expect(list[8].parameters).toEqual([`$gameMessage.add("スクリプト台詞${suffix}");`]);
        expect(list[9].parameters).toEqual([`$gameMessage.add('継続台詞${suffix}');`]);
        expect(list[10].parameters).toEqual(['$gameMessage.add(actorName + "は動かない");']);
      }

      // Original data dir files and js/plugins.js must remain byte-identical
      for (const [name, expectedHash] of originalHashes) {
        expect(sha256Buffer(await fs.readFile(path.join(dataDir, name)))).toBe(expectedHash);
      }
      expect(sha256Buffer(await fs.readFile(pluginsJsPath))).toBe(pluginsJsHash);
    }
  });

  it('emits bounded stderr warning when warnings > 0 and suppresses it under --quiet while keeping stdout percent:100', async () => {
    const gameDir = await makeTempDir('rpgm-warn-game-');
    const addonDataDir = await makeTempDir('rpgm-warn-data-');
    await seedFixtureGame(gameDir, 'data');

    const { url } = await startMockServer((_req, body, res) => {
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Return empty string for all items to trigger fallback warnings
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: '' }))));
    });

    const normalRes = await runCliSubprocess([
      'translate',
      '--game-dir',
      gameDir,
      '--addon-data-dir',
      addonDataDir,
      '--provider',
      'openai',
      '--base-url',
      url,
      '--target-lang',
      'en',
    ]);
    expect(normalRes.code).toBe(0);
    expect(normalRes.stderr.trim().length).toBeGreaterThan(0);
    expect(parseJsonStreamStdout(normalRes.stdout).at(-1)!.percent).toBe(100);

    const quietRes = await runCliSubprocess([
      'translate',
      '--game-dir',
      gameDir,
      '--addon-data-dir',
      addonDataDir,
      '--provider',
      'openai',
      '--base-url',
      url,
      '--target-lang',
      'en',
      '--quiet',
    ]);
    expect(quietRes.code).toBe(0);
    expect(quietRes.stderr.trim()).toBe('');
    expect(parseJsonStreamStdout(quietRes.stdout).at(-1)!.percent).toBe(100);
  });

  it('enforces --addon-data-dir precedence over YUMESHELF_ADDON_DATA_DIR', async () => {
    const gameA = await makeTempDir('rpgm-prec-gameA-');
    const dirA = await makeTempDir('rpgm-prec-dirA-');
    const dirB = await makeTempDir('rpgm-prec-dirB-');
    await seedFixtureGame(gameA, 'data');

    const { url } = await startMockServer((_req, body, res) => {
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: `${it.text}-en` }))));
    });

    const resA = await runCliSubprocess(
      [
        'translate',
        '--game-dir',
        gameA,
        '--addon-data-dir',
        dirA,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--target-lang',
        'en',
      ],
      { YUMESHELF_ADDON_DATA_DIR: dirB }
    );
    expect(resA.code).toBe(0);
    expect(await fs.readdir(dirB)).toEqual([]);
    expect((await fs.readdir(dirA)).length).toBeGreaterThan(0);
  });

  it('enforces exit codes (2 pre-parse, 1 post-parse), stderr redaction, tail-safe length, and verbose stack ordering', async () => {
    const secret = 'sk-secret-padded-1234';
    const gameDir = await makeTempDir('rpgm-err-game-');
    const addonDataDir = await makeTempDir('rpgm-err-data-');
    await seedFixtureGame(gameDir, 'data');

    // (a) Pre-parse ingress failure embedding secret and homedir -> exit code 2
    const preParseRes = await runCliSubprocess(
      [
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        `bad-${secret}-${os.homedir()}`,
        '--target-lang',
        'en',
      ],
      { OPENAI_API_KEY: `  ${secret}  ` }
    );
    expect(preParseRes.code).toBe(2);
    expect(preParseRes.stderr.trim().length).toBeGreaterThan(0);
    expect(preParseRes.stderr).not.toContain(secret);
    expect(preParseRes.stderr).not.toContain(os.homedir());

    // (b) Post-parse HTTP 401 with pretty-printed multiline JSON body -> exit code 1
    const { url } = await startMockServer((_req, _body, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          {
            error: {
              message: `bad key ${secret} at ${gameDir} ${addonDataDir} ${os.homedir()}`,
            },
          },
          null,
          2
        )
      );
    });

    const postParseDefault = await runCliSubprocess(
      [
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--target-lang',
        'en',
      ],
      { OPENAI_API_KEY: `  ${secret}  ` }
    );
    expect(postParseDefault.code).toBe(1);
    expect(postParseDefault.stderr.trim().length).toBeGreaterThan(0);
    expect(postParseDefault.stderr).toContain('[REDACTED]');
    expect(postParseDefault.stderr).toContain('[REDACTED_PATH]');
    expect(postParseDefault.stderr).not.toContain(secret);
    expect(postParseDefault.stderr).not.toContain(os.homedir());
    expect(postParseDefault.stderr).not.toContain(gameDir);
    expect(postParseDefault.stderr).not.toContain(addonDataDir);
    expect(postParseDefault.stderr).not.toMatch(/^\s+at\s+/m);
    expect(postParseDefault.stderr.length).toBeLessThanOrEqual(1500);

    // Verbose mode: stack trace precedes collapsed single-line final summary
    const postParseVerbose = await runCliSubprocess(
      [
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--provider',
        'openai',
        '--base-url',
        url,
        '--target-lang',
        'en',
        '--verbose',
      ],
      { OPENAI_API_KEY: `  ${secret}  ` }
    );
    expect(postParseVerbose.code).toBe(1);
    const firstFrameIdx = postParseVerbose.stderr.search(/^\s+at\s+/m);
    expect(firstFrameIdx).toBeGreaterThanOrEqual(0);
    const lines = postParseVerbose.stderr.trimEnd().split(/\r?\n/);
    expect(lines.at(-1)).toMatch(/^Error\b/);
    expect(postParseVerbose.stderr.lastIndexOf(lines.at(-1)!)).toBeGreaterThan(firstFrameIdx);
    expect(postParseVerbose.stderr).not.toContain(secret);
    expect(postParseVerbose.stderr).not.toContain(os.homedir());
  });

  it.skipIf(process.platform === 'win32')(
    'flushes chunk-1 cache entries on POSIX SIGTERM (143) and SIGINT (130)',
    async () => {
      for (const [sig, expectedCode] of [
        ['SIGTERM', 143],
        ['SIGINT', 130],
      ] as const) {
        const gameDir = await makeTempDir(`rpgm-sig-${sig}-`);
        const addonDataDir = await makeTempDir(`rpgm-sig-data-${sig}-`);
        const dataDir = path.join(gameDir, 'data');
        await fs.mkdir(dataDir, { recursive: true });
        await fs.writeFile(path.join(dataDir, 'System.json'), JSON.stringify({ gameTitle: '' }));
        const itemsList = Array.from({ length: 26 }, (_, i) => ({
          id: i + 1,
          name: `項目${i + 1}`,
        }));
        await fs.writeFile(path.join(dataDir, 'Items.json'), JSON.stringify([null, ...itemsList]));

        let reqCount = 0;
        let childRef: ChildProcessWithoutNullStreams | null = null;
        const { url } = await startMockServer((_req, body, res) => {
          reqCount += 1;
          if (reqCount === 1) {
            const items = parseOpenAiRequestItems(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              buildOpenAiResponse(items.map((it) => ({ id: it.id, text: `${it.text}-en` })))
            );
            return;
          }
          // Hold request #2 and send POSIX signal to child
          childRef?.kill(sig);
          res.on('close', () => {
            res.end();
          });
        });

        const exitPromise = new Promise<{ code: number | null }>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              BUILT_CLI,
              'translate',
              '--game-dir',
              gameDir,
              '--addon-data-dir',
              addonDataDir,
              '--provider',
              'openai',
              '--base-url',
              url,
              '--target-lang',
              'en',
              '--concurrency',
              '1',
            ],
            { stdio: ['pipe', 'pipe', 'pipe'] }
          );
          childRef = child;
          activeChildren.push(child);
          child.on('error', reject);
          child.on('close', (code) => resolve({ code }));
        });

        const { code } = await exitPromise;
        expect(code).toBe(expectedCode);

        const cache = new TranslationCache({
          addonDataDir,
          gameDir,
          targetLang: 'en',
          keyInput: {
            provider: 'openai',
            normalizedBaseUrl: url,
            modelId: 'gpt-4o-mini',
            promptVersion: OPENAI_PROMPT_VERSION,
          },
        });
        await cache.load();
        expect(cache.size).toBe(25);
        expect(cache.get('項目1')).toBe('項目1-en');
      }
    }
  );

  it('runs ollama subprocess E2E against a loopback mock server with descriptor metadata and pristine originals', async () => {
    const gameDir = await makeTempDir('rpgm-ollama-e2e-');
    const addonDataDir = await makeTempDir('rpgm-ollama-data-');
    const { dataDir, originalHashes } = await seedFixtureGame(gameDir, 'data');

    const { url } = await startMockServer((_req, body, res) => {
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: `${it.text}-OLLAMA` }))));
    });

    const runRes = await runCliSubprocess([
      'translate',
      '--game-dir',
      gameDir,
      '--addon-data-dir',
      addonDataDir,
      '--provider',
      'ollama',
      '--base-url',
      url,
      '--model',
      'gemma4:12b',
      '--source-lang',
      'ja',
      '--target-lang',
      'en',
      '--concurrency',
      '1',
    ]);
    expect(runRes.code).toBe(0);
    const events = parseJsonStreamStdout(runRes.stdout);
    expect(events.at(-1)!.percent).toBe(100);

    const sidecarDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    const descriptor = JSON.parse(
      await fs.readFile(path.join(sidecarDir, '.yumeshelf-item.json'), 'utf8')
    ) as { swapTarget: string; metadata: Record<string, string> };
    expect(descriptor.swapTarget).toBe('data');
    expect(descriptor.metadata.provider).toBe('ollama');
    expect(descriptor.metadata.model).toBe('gemma4:12b');
    expect(descriptor.metadata.sourceLang).toBe('ja');
    expect(descriptor.metadata.targetLang).toBe('en');

    const translatedMap = JSON.parse(
      await fs.readFile(path.join(sidecarDir, 'Map001.json'), 'utf8')
    ) as { displayName: string };
    expect(translatedMap.displayName).toBe('始まりの村-OLLAMA');

    for (const [name, expectedHash] of originalHashes) {
      expect(sha256Buffer(await fs.readFile(path.join(dataDir, name)))).toBe(expectedHash);
    }
  });

  it('runs bergamot full pipeline E2E in-process with read-only sharedModelsDir reuse and deterministic WASM teardown', async () => {
    const gameDir = await makeTempDir('rpgm-bergamot-e2e-');
    const addonDataDir = await makeTempDir('rpgm-bergamot-data-');
    const sharedModelsDir = await makeTempDir('rpgm-bergamot-shared-');
    const { dataDir, originalHashes } = await seedFixtureGame(gameDir, 'data');

    const modelPayload = Buffer.from('synthetic-bergamot-model');
    const vocabPayload = Buffer.from('synthetic-bergamot-vocab');
    const catalog: readonly BergamotModelManifestEntry[] = [
      {
        pairId: 'ja-en',
        from: 'ja',
        to: 'en',
        version: 'v1',
        license: 'MPL-2.0',
        totalBytes: modelPayload.byteLength + vocabPayload.byteLength,
        artifacts: [
          {
            role: 'model',
            filename: 'model.jaen.bin',
            url: 'https://storage.googleapis.com/test/model.jaen.bin',
            bytes: modelPayload.byteLength,
            sha256: sha256Buffer(modelPayload),
          },
          {
            role: 'vocab',
            filename: 'vocab.jaen.spm',
            url: 'https://storage.googleapis.com/test/vocab.jaen.spm',
            bytes: vocabPayload.byteLength,
            sha256: sha256Buffer(vocabPayload),
          },
        ],
      },
    ];

    const pairDir = path.join(sharedModelsDir, 'ja-en');
    await fs.mkdir(pairDir, { recursive: true });
    await fs.writeFile(path.join(pairDir, 'model.jaen.bin'), modelPayload);
    await fs.writeFile(path.join(pairDir, 'vocab.jaen.spm'), vocabPayload);

    const sharedBefore = new Map<string, string>();
    for (const name of (await fs.readdir(pairDir)).sort()) {
      sharedBefore.set(name, sha256Buffer(await fs.readFile(path.join(pairDir, name))));
    }

    const fetchFn = vi.fn(async () => {
      throw new Error('bergamotFetchFn must not be called when sharedModelsDir has verified pair');
    }) as unknown as typeof fetch;

    const modelDeletes = vi.fn();
    const serviceDeletes = vi.fn();
    const fakeWasm: BergamotWasmModule = {
      asm: {},
      AlignedMemory: class {
        private view: Int8Array;
        constructor(size: number) {
          this.view = new Int8Array(size);
        }
        getByteArrayView() {
          return this.view;
        }
        size() {
          return this.view.byteLength;
        }
        delete() {}
      },
      AlignedMemoryList: class {
        push_back() {}
        size() {
          return 1;
        }
        delete() {}
      },
      TranslationModel: class {
        delete() {
          modelDeletes();
        }
      },
      BlockingService: class {
        translate(_m: unknown, input: { items: string[] }) {
          return {
            size: () => input.items.length,
            get: (idx: number) => ({
              getTranslatedText: () => `${input.items[idx]}-BRG`,
            }),
            delete() {},
          };
        }
        delete() {
          serviceDeletes();
        }
      },
      VectorString: class {
        items: string[] = [];
        push_back(t: string) {
          this.items.push(t);
        }
        size() {
          return this.items.length;
        }
        delete() {}
      },
      VectorResponseOptions: class {
        push_back() {}
        size() {
          return 1;
        }
        delete() {}
      },
    } as unknown as BergamotWasmModule;

    const progressEvents: ProgressEvent[] = [];
    await runTranslateAction(
      {
        kind: 'translate',
        verbosity: 'normal',
        gameDir,
        addonDataDir,
        sharedModelsDir,
        sourceLang: 'ja',
        targetLang: 'en',
        providerConfig: { provider: 'bergamot' },
        maxLineWidth: 52,
        concurrency: 1,
      },
      {
        progress: (ev) => progressEvents.push(ev),
        bergamotCatalog: catalog,
        bergamotFetchFn: fetchFn,
        bergamotRuntimeFactory: async () => fakeWasm,
      }
    );

    expect(progressEvents.at(-1)!.percent).toBe(100);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(modelDeletes).toHaveBeenCalledTimes(1);
    expect(serviceDeletes).toHaveBeenCalledTimes(1);

    // (a) sidecar output and .yumeshelf-item.json descriptor
    const sidecarDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    const descriptor = JSON.parse(
      await fs.readFile(path.join(sidecarDir, '.yumeshelf-item.json'), 'utf8')
    ) as { swapTarget: string; metadata: Record<string, string> };
    expect(descriptor.swapTarget).toBe('data');
    expect(descriptor.metadata.provider).toBe('bergamot');
    expect(descriptor.metadata.model).toBe('ja-en');
    expect(descriptor.metadata.sourceLang).toBe('ja');
    expect(descriptor.metadata.targetLang).toBe('en');

    const translatedMap = JSON.parse(
      await fs.readFile(path.join(sidecarDir, 'Map001.json'), 'utf8')
    ) as { displayName: string };
    expect(translatedMap.displayName).toBe('始まりの村-BRG');

    // (b) read-only sharedModelsDir untouched and zero mutation
    const sharedAfter = new Map<string, string>();
    for (const name of (await fs.readdir(pairDir)).sort()) {
      sharedAfter.set(name, sha256Buffer(await fs.readFile(path.join(pairDir, name))));
    }
    expect(sharedAfter).toEqual(sharedBefore);
    expect(await fs.readdir(sharedModelsDir)).toEqual(['ja-en']);

    for (const [name, expectedHash] of originalHashes) {
      expect(sha256Buffer(await fs.readFile(path.join(dataDir, name)))).toBe(expectedHash);
    }
  });

  it.skipIf(!process.env.BERGAMOT_E2E_MODELS_DIR)(
    'runs real-weights bergamot subprocess E2E using BERGAMOT_E2E_MODELS_DIR',
    async () => {
      const gameDir = await makeTempDir('rpgm-bergamot-real-');
      const addonDataDir = await makeTempDir('rpgm-bergamot-real-data-');
      await seedFixtureGame(gameDir, 'data');

      const res = await runCliSubprocess([
        'translate',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
        '--shared-models-dir',
        process.env.BERGAMOT_E2E_MODELS_DIR!,
        '--provider',
        'bergamot',
        '--source-lang',
        'ja',
        '--target-lang',
        'en',
      ]);
      expect(res.code).toBe(0);
      expect(parseJsonStreamStdout(res.stdout).at(-1)!.percent).toBe(100);
    }
  );
});
