import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { TranslationCache } from '../src/storage/translation-cache.js';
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
  it('runs translate -> cached resume -> Run 2 from pristine backup -> changed:false overwrite -> Map099 drift -> restore byte-identical on MV (www/data, BOM+CRLF) and MZ (data)', async () => {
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

      // Verify BOM+CRLF preserved on MV and non-translatable fields untouched
      const mapRaw = await fs.readFile(path.join(dataDir, 'Map001.json'));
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

      // 3. Post-backup drift: add unbacked-up Map099.json, run Run 2 with different targetLang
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
      // Run 2 received pristine Japanese from backup, NOT Run 1's "-EN1"
      expect(seenRun2Inputs).toContain('始まりの村');
      expect(seenRun2Inputs.some((s) => s.includes('-EN1'))).toBe(false);
      // Map099.json untouched
      expect(await fs.readFile(map099Path, 'utf8')).toBe(map099Content);
      await fs.rm(map099Path);

      // 4. Run 3 with existing backup + changed: false overwrites stale Run 2 output back to pristine JP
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
      const mapAfterPristine = await fs.readFile(path.join(dataDir, 'Map001.json'));
      expect(sha256Buffer(mapAfterPristine)).toBe(originalHashes.get('Map001.json'));

      // 5. Restore round-trip -> exact restoredFiles count & 100% byte-identical SHA-256
      await fs.writeFile(path.join(dataDir, 'System.json'), '{"gameTitle":"DIRTY"}', 'utf8');
      const restoreRes = await runCliSubprocess([
        'restore',
        '--game-dir',
        gameDir,
        '--addon-data-dir',
        addonDataDir,
      ]);
      expect(restoreRes.code).toBe(0);
      const restoreEvents = parseJsonStreamStdout(restoreRes.stdout);
      expect(restoreEvents.at(-1)!.percent).toBe(100);
      expect(restoreEvents.at(-1)!.step).toContain('2');

      for (const [name, expectedHash] of originalHashes) {
        const restoredBuf = await fs.readFile(path.join(dataDir, name));
        expect(sha256Buffer(restoredBuf)).toBe(expectedHash);
      }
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

  it('enforces --addon-data-dir precedence over YUMESHELF_ADDON_DATA_DIR and verifies clear-cache this-game vs all', async () => {
    const gameA = await makeTempDir('rpgm-prec-gameA-');
    const gameB = await makeTempDir('rpgm-prec-gameB-');
    const dirA = await makeTempDir('rpgm-prec-dirA-');
    const dirB = await makeTempDir('rpgm-prec-dirB-');
    await seedFixtureGame(gameA, 'data');
    await seedFixtureGame(gameB, 'data');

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

    const resB = await runCliSubprocess([
      'translate',
      '--game-dir',
      gameB,
      '--addon-data-dir',
      dirA,
      '--provider',
      'openai',
      '--base-url',
      url,
      '--target-lang',
      'en',
    ]);
    expect(resB.code).toBe(0);

    // clear-cache --scope this-game clears only gameA
    const clearOne = await runCliSubprocess([
      'clear-cache',
      '--game-dir',
      gameA,
      '--addon-data-dir',
      dirA,
      '--scope',
      'this-game',
    ]);
    expect(clearOne.code).toBe(0);
    expect(parseJsonStreamStdout(clearOne.stdout).at(-1)).toEqual({
      percent: 100,
      step: 'Cleared translation cache (this-game)',
    });

    const cacheA = new TranslationCache({
      addonDataDir: dirA,
      gameDir: gameA,
      targetLang: 'en',
      keyInput: {
        provider: 'openai',
        normalizedBaseUrl: url,
        modelId: 'gpt-4o-mini',
        promptVersion: OPENAI_PROMPT_VERSION,
      },
    });
    const cacheB = new TranslationCache({
      addonDataDir: dirA,
      gameDir: gameB,
      targetLang: 'en',
      keyInput: {
        provider: 'openai',
        normalizedBaseUrl: url,
        modelId: 'gpt-4o-mini',
        promptVersion: OPENAI_PROMPT_VERSION,
      },
    });
    await expect(fs.stat(cacheA.cachePath)).rejects.toThrow();
    await expect(fs.stat(cacheB.cachePath)).resolves.toBeDefined();

    // clear-cache --scope all clears remaining gameB
    const clearAll = await runCliSubprocess([
      'clear-cache',
      '--addon-data-dir',
      dirA,
      '--scope',
      'all',
    ]);
    expect(clearAll.code).toBe(0);
    expect(parseJsonStreamStdout(clearAll.stdout).at(-1)).toEqual({
      percent: 100,
      step: 'Cleared translation cache (all)',
    });
    await expect(fs.stat(cacheB.cachePath)).rejects.toThrow();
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
});
