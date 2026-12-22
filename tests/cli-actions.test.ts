import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTranslateAction } from '../src/actions.js';
import {
  CliUsageError,
  collectProviderSecrets,
  parseCliArgs,
  type TranslateCommand,
} from '../src/cli-args.js';
import { createFatalCrashHandler } from '../src/cli.js';
import { createProgressReporter, type ProgressEvent } from '../src/progress.js';
import { sha256Hex, type writeFileAtomic } from '../src/storage/atomic-fs.js';
import type { BergamotModelManifestEntry } from '../src/storage/bergamot-manifest.js';
import { TranslationCache } from '../src/storage/translation-cache.js';
import type { BergamotWasmModule } from '../src/translate/providers/bergamot.js';
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENAI_MODEL,
  OPENAI_PROMPT_VERSION,
} from '../src/translate/providers/openai-compatible.js';
import { ProviderError } from '../src/translate/types.js';
import { computeGameHash } from '../src/utils/path-safety.js';
import { createSecretRedactor } from '../src/utils/secret-redactor.js';

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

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
    choices: [
      {
        message: {
          content: JSON.stringify({ items }),
        },
      },
    ],
  });
}

function parseOpenAiRequestItems(body: string): { id: number; text: string }[] {
  const parsed = JSON.parse(body) as {
    messages: { role: string; content: string }[];
  };
  const userMsg = parsed.messages.find((m) => m.role === 'user');
  const payload = JSON.parse(userMsg!.content) as {
    items: { id: number; text: string }[];
  };
  return payload.items;
}

async function seedMzGame(
  gameDir: string,
  files: Record<string, string>
): Promise<string> {
  const dataDir = path.join(gameDir, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dataDir, name), content, 'utf8');
  }
  return dataDir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('parseCliArgs boundary, path, verbosity & credential validation', () => {
  const baseEnv = {
    YUMESHELF_ADDON_DATA_DIR: path.resolve('tmp-addon-data'),
    OPENAI_API_KEY: 'sk-valid-key',
    DEEPL_API_KEY: 'dl-valid-key:fx',
  };
  const sampleGameDir = path.resolve('tmp-game-dir');

  it('rejects out-of-range or trailing-suffix maxLineWidth, concurrency, and invalid targetLang', () => {
    const baseArgs = [
      'translate',
      '--game-dir',
      sampleGameDir,
      '--target-lang',
      'en',
      '--provider',
      'google-gtx',
    ];

    for (const badWidth of ['19', '201', 'NaN', '52px', '-5', '']) {
      expect(() => parseCliArgs([...baseArgs, '--max-line-width', badWidth], baseEnv)).toThrow(
        CliUsageError
      );
    }

    for (const badConcurrency of ['0', '17', '3abc', 'NaN', '']) {
      expect(() =>
        parseCliArgs([...baseArgs, '--concurrency', badConcurrency], baseEnv)
      ).toThrow(CliUsageError);
    }

    for (const badLang of ['../en', 'a', 'a'.repeat(17), 'en/us', '']) {
      expect(() =>
        parseCliArgs(
          [
            'translate',
            '--game-dir',
            sampleGameDir,
            '--target-lang',
            badLang,
            '--provider',
            'google-gtx',
          ],
          baseEnv
        )
      ).toThrow(CliUsageError);
    }
  });

  it('rejects mutually exclusive verbosity flags and accepts valid verbosity flags and numeric boundaries', () => {
    const baseArgs = [
      'translate',
      '--game-dir',
      sampleGameDir,
      '--target-lang',
      'en',
      '--provider',
      'google-gtx',
    ];

    expect(() => parseCliArgs([...baseArgs, '--quiet', '--verbose'], baseEnv)).toThrow(
      CliUsageError
    );
    expect(() => parseCliArgs([...baseArgs, '-q', '--debug'], baseEnv)).toThrow(CliUsageError);

    expect(parseCliArgs([...baseArgs, '-v'], baseEnv).verbosity).toBe('verbose');
    expect(parseCliArgs([...baseArgs, '--verbose'], baseEnv).verbosity).toBe('verbose');
    expect(parseCliArgs([...baseArgs, '--debug'], baseEnv).verbosity).toBe('debug');
    expect(parseCliArgs([...baseArgs, '-q'], baseEnv).verbosity).toBe('quiet');
    expect(parseCliArgs([...baseArgs, '--quiet'], baseEnv).verbosity).toBe('quiet');

    const minCmd = parseCliArgs(
      [...baseArgs, '--max-line-width', '20', '--concurrency', '1'],
      baseEnv
    ) as TranslateCommand;
    expect(minCmd.maxLineWidth).toBe(20);
    expect(minCmd.concurrency).toBe(1);

    const maxCmd = parseCliArgs(
      [...baseArgs, '--max-line-width', '200', '--concurrency', '16'],
      baseEnv
    ) as TranslateCommand;
    expect(maxCmd.maxLineWidth).toBe(200);
    expect(maxCmd.concurrency).toBe(16);
  });

  it('validates gameDir and addonDataDir on translate and rejects unknown subcommands', () => {
    const rootPaths = [path.parse(process.cwd()).root, '/'];
    if (process.platform === 'win32') {
      rootPaths.push('C:\\');
    }

    for (const badDir of ['', '   ', 'bad\0dir', ...rootPaths]) {
      expect(() =>
        parseCliArgs(
          [
            'translate',
            '--game-dir',
            badDir,
            '--target-lang',
            'en',
            '--provider',
            'google-gtx',
          ],
          baseEnv
        )
      ).toThrow(CliUsageError);

      // Explicit empty/whitespace/NUL/root --addon-data-dir must NOT fall back to env
      expect(() =>
        parseCliArgs(
          [
            'translate',
            '--game-dir',
            sampleGameDir,
            '--addon-data-dir',
            badDir,
            '--target-lang',
            'en',
            '--provider',
            'google-gtx',
          ],
          baseEnv
        )
      ).toThrow(CliUsageError);
    }

    // Missing both --addon-data-dir and YUMESHELF_ADDON_DATA_DIR
    expect(() =>
      parseCliArgs(
        [
          'translate',
          '--game-dir',
          sampleGameDir,
          '--target-lang',
          'en',
          '--provider',
          'google-gtx',
        ],
        {}
      )
    ).toThrow(CliUsageError);
  });

  it('enforces omitted-vs-explicit --model/--base-url rules, SSRF wrapping, and provider credential ingress', () => {
    const baseOpenAi = [
      'translate',
      '--game-dir',
      sampleGameDir,
      '--target-lang',
      'en',
      '--provider',
      'openai',
    ];

    // Defaults when --base-url and --model omitted
    const defaultCmd = parseCliArgs(baseOpenAi, {
      YUMESHELF_ADDON_DATA_DIR: baseEnv.YUMESHELF_ADDON_DATA_DIR,
      OPENAI_API_KEY: '  sk-test  ',
    }) as TranslateCommand;
    expect(defaultCmd.providerConfig).toEqual({
      provider: 'openai',
      baseUrl: DEFAULT_OPENAI_BASE_URL,
      model: DEFAULT_OPENAI_MODEL,
      apiKey: 'sk-test',
    });

    // Explicit empty/whitespace --model and --base-url rejected
    for (const empty of ['', '   ']) {
      expect(() => parseCliArgs([...baseOpenAi, '--model', empty], baseEnv)).toThrow(CliUsageError);
      expect(() => parseCliArgs([...baseOpenAi, '--base-url', empty], baseEnv)).toThrow(
        CliUsageError
      );
    }

    // Remote OpenAI without key or whitespace-only key
    for (const badEnv of [
      { YUMESHELF_ADDON_DATA_DIR: baseEnv.YUMESHELF_ADDON_DATA_DIR },
      { YUMESHELF_ADDON_DATA_DIR: baseEnv.YUMESHELF_ADDON_DATA_DIR, OPENAI_API_KEY: '   ' },
    ]) {
      try {
        parseCliArgs(baseOpenAi, badEnv);
        expect.unreachable('Should throw CliUsageError');
      } catch (err) {
        expect(err).toBeInstanceOf(CliUsageError);
        expect((err as Error).message).toContain('OPENAI_API_KEY');
      }
    }

    // Loopback OpenAI without key or whitespace-only key succeeds with apiKey: undefined
    const localCmd = parseCliArgs(
      [...baseOpenAi, '--base-url', 'http://127.0.0.1:11434/v1/'],
      { YUMESHELF_ADDON_DATA_DIR: baseEnv.YUMESHELF_ADDON_DATA_DIR, OPENAI_API_KEY: '   ' }
    ) as TranslateCommand;
    expect(localCmd.providerConfig).toEqual({
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: DEFAULT_OPENAI_MODEL,
      apiKey: undefined,
    });

    // DeepL plaintext loopback HTTP rejected as CliUsageError (wrapping ProviderError)
    expect(() =>
      parseCliArgs(
        [
          'translate',
          '--game-dir',
          sampleGameDir,
          '--target-lang',
          'en',
          '--provider',
          'deepl',
          '--base-url',
          'http://127.0.0.1:8080',
        ],
        baseEnv
      )
    ).toThrow(CliUsageError);

    // DeepL missing/whitespace key rejected naming DEEPL_API_KEY
    for (const badEnv of [
      { YUMESHELF_ADDON_DATA_DIR: baseEnv.YUMESHELF_ADDON_DATA_DIR },
      { YUMESHELF_ADDON_DATA_DIR: baseEnv.YUMESHELF_ADDON_DATA_DIR, DEEPL_API_KEY: '   ' },
    ]) {
      try {
        parseCliArgs(
          [
            'translate',
            '--game-dir',
            sampleGameDir,
            '--target-lang',
            'en',
            '--provider',
            'deepl',
          ],
          badEnv
        );
        expect.unreachable('Should throw CliUsageError');
      } catch (err) {
        expect(err).toBeInstanceOf(CliUsageError);
        expect((err as Error).message).toContain('DEEPL_API_KEY');
      }
    }

    // DeepL trimmed key accepted
    const deeplCmd = parseCliArgs(
      [
        'translate',
        '--game-dir',
        sampleGameDir,
        '--target-lang',
        'en',
        '--provider',
        'deepl',
      ],
      { YUMESHELF_ADDON_DATA_DIR: baseEnv.YUMESHELF_ADDON_DATA_DIR, DEEPL_API_KEY: '  dl-key:fx  ' }
    ) as TranslateCommand;
    expect(deeplCmd.providerConfig).toEqual({
      provider: 'deepl',
      baseUrl: undefined,
      apiKey: 'dl-key:fx',
    });

    // Google GTX requires no API keys
    const gtxCmd = parseCliArgs(
      [
        'translate',
        '--game-dir',
        sampleGameDir,
        '--target-lang',
        'en',
        '--provider',
        'google-gtx',
      ],
      { YUMESHELF_ADDON_DATA_DIR: baseEnv.YUMESHELF_ADDON_DATA_DIR }
    ) as TranslateCommand;
    expect(gtxCmd.providerConfig).toEqual({ provider: 'google-gtx' });
  });
});

describe('createProgressReporter redact-before-truncate & EPIPE resilience', () => {
  it('clamps percent, redacts secrets/paths BEFORE truncating to 256 chars, and swallows EPIPE sink errors', () => {
    const secret = 'sk-super-secret-token-9999';
    const gameDir = path.resolve('secret-game-dir');
    const addonDataDir = path.resolve('secret-addon-dir');
    const redact = createSecretRedactor({
      secrets: [secret],
      sensitivePaths: [os.homedir(), gameDir, addonDataDir],
    });

    const lines: string[] = [];
    const report = createProgressReporter({
      redact,
      write: (line) => lines.push(line),
    });

    // Place the secret straddling index 256 (indices 246..272) so naive truncate-before-redact would leak prefix
    const pad = 'x'.repeat(246);
    report({
      percent: 142,
      step: `${pad}${secret} ${gameDir} ${addonDataDir} ${os.homedir()}`,
    });
    report({
      percent: -10,
      step: `Paths: ${gameDir} | ${addonDataDir} | ${os.homedir()}`,
    });

    expect(lines).toHaveLength(2);
    const parsed0 = JSON.parse(lines[0]) as ProgressEvent;
    expect(parsed0.percent).toBe(100);
    expect(parsed0.step.length).toBeLessThanOrEqual(256);
    expect(parsed0.step).toContain('[REDACTED]');
    expect(parsed0.step).not.toContain('sk-super');

    const parsed1 = JSON.parse(lines[1]) as ProgressEvent;
    expect(parsed1.percent).toBe(0);
    expect(parsed1.step).toContain('[REDACTED_PATH]');
    expect(parsed1.step).not.toContain(gameDir);
    expect(parsed1.step).not.toContain(addonDataDir);
    expect(parsed1.step).not.toContain(os.homedir());

    // Broken stdout pipe (EPIPE) must never throw
    const brokenReport = createProgressReporter({
      redact,
      write: () => {
        throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
      },
    });
    expect(() => brokenReport({ percent: 50, step: 'Working' })).not.toThrow();
  });
});

describe('createFatalCrashHandler (import-safe from src/cli.ts)', () => {
  it('redacts secrets/paths, enforces re-entrancy guard, catches throwing sink, handles cyclic/deep causes & non-Error, and collapses verbose multiline errors', () => {
    const secret = 'sk-crash-secret-12345';
    const redact = createSecretRedactor({
      secrets: [secret],
      sensitivePaths: [os.homedir()],
    });

    // (a) Redaction + exit(1) and (b) re-entrancy guard
    const chunks: string[] = [];
    const exitSpy = vi.fn();
    const handler = createFatalCrashHandler({
      getRedact: () => redact,
      getVerbosity: () => 'normal',
      writeStderr: (chunk) => chunks.push(chunk),
      exit: exitSpy,
    });

    handler(new Error(`Crash in ${os.homedir()} using ${secret}`));
    handler(new Error('Second re-entrant error'));

    expect(chunks).toHaveLength(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(chunks[0]).toContain('[REDACTED]');
    expect(chunks[0]).toContain('[REDACTED_PATH]');
    expect(chunks[0]).not.toContain(secret);
    expect(chunks[0]).not.toContain(os.homedir());

    // (c) Throwing writeStderr still calls exit(1)
    const exitSpy2 = vi.fn();
    const throwingHandler = createFatalCrashHandler({
      getRedact: () => redact,
      getVerbosity: () => 'normal',
      writeStderr: () => {
        throw new Error('EPIPE');
      },
      exit: exitSpy2,
    });
    expect(() => throwingHandler(new Error('boom'))).not.toThrow();
    expect(exitSpy2).toHaveBeenCalledWith(1);

    // (d1) Cyclic cause graph
    const cyclicOut: string[] = [];
    const cyclicHandler = createFatalCrashHandler({
      getRedact: () => redact,
      getVerbosity: () => 'normal',
      writeStderr: (c) => cyclicOut.push(c),
      exit: vi.fn(),
    });
    const a = new Error(`Error A ${secret}`) as Error & { cause?: unknown };
    const b = new Error('Error B') as Error & { cause?: unknown };
    a.cause = b;
    b.cause = a;
    cyclicHandler(a);
    expect(cyclicOut[0]).toContain('[Circular]');
    expect(cyclicOut[0]).toContain('[REDACTED]');
    expect(cyclicOut[0]).not.toContain(secret);

    // (d2) Cause chain deeper than 8 levels
    const deepOut: string[] = [];
    const deepHandler = createFatalCrashHandler({
      getRedact: () => redact,
      getVerbosity: () => 'normal',
      writeStderr: (c) => deepOut.push(c),
      exit: vi.fn(),
    });
    let deepErr = new Error('level-12');
    for (let i = 11; i >= 0; i--) {
      deepErr = new Error(`level-${i}`, { cause: deepErr });
    }
    deepHandler(deepErr);
    expect(deepOut[0]).toContain('[Truncated]');
    expect(deepOut[0]).not.toContain('level-12');

    // (d3) Non-Error thrown value containing a secret
    const nonErrOut: string[] = [];
    const nonErrHandler = createFatalCrashHandler({
      getRedact: () => redact,
      getVerbosity: () => 'normal',
      writeStderr: (c) => nonErrOut.push(c),
      exit: vi.fn(),
    });
    nonErrHandler(`raw string throw with ${secret}`);
    expect(nonErrOut[0]).toContain('[REDACTED]');
    expect(nonErrOut[0]).not.toContain(secret);

    // (e) Verbose mode with multiline error message: stack first, unbroken summary line last
    let stderrOut = '';
    const verboseHandler = createFatalCrashHandler({
      getRedact: () => redact,
      getVerbosity: () => 'verbose',
      writeStderr: (c) => {
        stderrOut += c;
      },
      exit: vi.fn(),
    });
    verboseHandler(new Error('Upstream error:\r\n{\n  "error": "invalid_api_key"\n}'));
    const firstFrameIdx = stderrOut.search(/^\s+at\s+/m);
    expect(firstFrameIdx).toBeGreaterThanOrEqual(0);
    const lines = stderrOut.trimEnd().split(/\r?\n/);
    expect(lines.at(-1)).toMatch(/^Error\b.*Upstream error:.*invalid_api_key/);
    expect(stderrOut.lastIndexOf(lines.at(-1)!)).toBeGreaterThan(firstFrameIdx);
  });
});

describe('runTranslateAction in-process streaming, security & teardown tests', () => {
  it('streams Phase 1 reads before HTTP requests and Phase 3 reads after HTTP requests (bounded memory)', async () => {
    const gameDir = await makeTempDir('rpgm-stream-game-');
    const addonDataDir = await makeTempDir('rpgm-stream-data-');
    await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: '勇者の冒険' }),
      'Map001.json': JSON.stringify({
        displayName: '始まりの村',
        events: [null],
      }),
    });

    const events: string[] = [];
    const { url } = await startMockServer((_req, body, res) => {
      events.push('http');
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        buildOpenAiResponse(items.map((it) => ({ id: it.id, text: `${it.text}-en` })))
      );
    });

    const readFileFn = async (
      filePath: string,
      options?: { readonly signal?: AbortSignal }
    ): Promise<Buffer> => {
      events.push(`read:${path.basename(filePath)}`);
      return fs.readFile(filePath, options);
    };

    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    await runTranslateAction(cmd, {
      progress: () => {},
      readFileFn,
    });

    const httpIdx = events.indexOf('http');
    expect(httpIdx).toBeGreaterThan(0);
    const beforeHttp = events.slice(0, httpIdx);
    const afterHttp = events.slice(httpIdx + 1);
    expect(beforeHttp).toContain('read:System.json');
    expect(beforeHttp).toContain('read:Map001.json');
    expect(afterHttp).toContain('read:System.json');
    expect(afterHttp).toContain('read:Map001.json');
  });

  it('fails fast in Phase 1 on corrupt Map001.json with SyntaxError cause and zero HTTP requests', async () => {
    const gameDir = await makeTempDir('rpgm-corrupt-game-');
    const addonDataDir = await makeTempDir('rpgm-corrupt-data-');
    await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: 'タイトル' }),
      'Map001.json': '{ invalid json',
    });

    let httpRequestCount = 0;
    const { url } = await startMockServer((_req, _body, res) => {
      httpRequestCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });

    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    try {
      await runTranslateAction(cmd, { progress: () => {} });
      expect.unreachable('Should reject on corrupt JSON');
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('Map001.json');
      expect((err as Error).cause).toBeInstanceOf(SyntaxError);
    }
    expect(httpRequestCount).toBe(0);
  });

  it('leaves original dataDir byte-identical, creates no promoted sidecar, and cleans up .tmp-yumeshelf-* on Phase 3 failure', async () => {
    const gameDir = await makeTempDir('rpgm-p3fail-game-');
    const addonDataDir = await makeTempDir('rpgm-p3fail-data-');
    const originalSystem = JSON.stringify({ gameTitle: '元のタイトル' });
    const dataDir = await seedMzGame(gameDir, {
      'System.json': originalSystem,
    });

    const { url } = await startMockServer((_req, body, res) => {
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: 'Translated Title' }))));
    });

    let readCount = 0;
    const readFileFn = async (
      filePath: string,
      options?: { readonly signal?: AbortSignal }
    ): Promise<Buffer> => {
      readCount += 1;
      if (readCount === 2) {
        throw new Error('simulated Phase 3 read failure');
      }
      return fs.readFile(filePath, options);
    };

    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    await expect(runTranslateAction(cmd, { progress: () => {}, readFileFn })).rejects.toThrow(
      'simulated Phase 3 read failure'
    );

    const diskContent = await fs.readFile(path.join(dataDir, 'System.json'), 'utf8');
    expect(diskContent).toBe(originalSystem);

    const rootEntries = await fs.readdir(gameDir);
    expect(rootEntries).not.toContain('data.yumeshelf-lang-en');
    expect(rootEntries.filter((f) => f.includes('.tmp-yumeshelf-'))).toEqual([]);
  });

  it('forwards explicit providerConfig.apiKey instead of ambient process.env.OPENAI_API_KEY', async () => {
    const gameDir = await makeTempDir('rpgm-cred-game-');
    const addonDataDir = await makeTempDir('rpgm-cred-data-');
    await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: 'テスト' }),
    });

    let observedAuth: string | undefined;
    const { url } = await startMockServer((req, body, res) => {
      observedAuth = req.headers['authorization'];
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: 'Test' }))));
    });

    const prevKey = process.env['OPENAI_API_KEY'];
    process.env['OPENAI_API_KEY'] = 'sk-ambient-ignored';
    try {
      const cmd: TranslateCommand = {
        kind: 'translate',
        verbosity: 'normal',
        gameDir,
        addonDataDir,
        targetLang: 'en',
        providerConfig: {
          provider: 'openai',
          baseUrl: url,
          model: 'gpt-4o-mini',
          apiKey: 'sk-command-key',
        },
        maxLineWidth: 52,
        concurrency: 1,
      };
      await runTranslateAction(cmd, { progress: () => {} });
    } finally {
      if (prevKey === undefined) {
        delete process.env['OPENAI_API_KEY'];
      } else {
        process.env['OPENAI_API_KEY'] = prevKey;
      }
    }

    expect(observedAuth).toBe('Bearer sk-command-key');
  });

  it('propagates isChoice end-to-end: rejects injected choice syntax, preserves original 102 choice, translates 401 dialogue, and omits poisoned entry from cache', async () => {
    const gameDir = await makeTempDir('rpgm-choice-game-');
    const addonDataDir = await makeTempDir('rpgm-choice-data-');
    const map001 = {
      displayName: '',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [
                { code: 102, indent: 0, parameters: [['攻撃'], 1] },
                { code: 401, indent: 0, parameters: ['こんにちは'] },
              ],
            },
          ],
        },
      ],
    };
    const rawSystem = JSON.stringify({ gameTitle: '' });
    const rawMap = JSON.stringify(map001);
    const dataDir = await seedMzGame(gameDir, {
      'System.json': rawSystem,
      'Map001.json': rawMap,
    });

    const { url } = await startMockServer((_req, body, res) => {
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        buildOpenAiResponse(
          items.map((it) => ({
            id: it.id,
            text: it.text === '攻撃' ? 'Attack <<v[1] > 0>>' : 'Hello',
          }))
        )
      );
    });

    const progressEvents: ProgressEvent[] = [];
    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    await runTranslateAction(cmd, {
      progress: (ev) => progressEvents.push(ev),
      warnFn: () => {},
    });

    const sidecarDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    const patchedMap = JSON.parse(
      await fs.readFile(path.join(sidecarDir, 'Map001.json'), 'utf8')
    ) as typeof map001;
    const list = patchedMap.events[1]!.pages[0].list;
    expect(list[0].parameters[0]).toEqual(['攻撃']);
    expect(list[1].parameters[0]).toBe('Hello');

    // Unchanged whitelisted file is unconditionally present in sidecar; original dataDir stays byte-identical
    expect(await fs.readFile(path.join(sidecarDir, 'System.json'), 'utf8')).toBe(rawSystem);
    expect(await fs.readFile(path.join(dataDir, 'Map001.json'), 'utf8')).toBe(rawMap);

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
    expect(cache.has('攻撃')).toBe(false);
    expect(cache.get('こんにちは')).toBe('Hello');

    const terminal = progressEvents.at(-1)!;
    expect(terminal.percent).toBe(100);
    expect(terminal.step).toContain('1 fallback warnings');
  });

  it('propagates isSpeaker end-to-end: rejects speaker delimiters, falls back only speaker, emits clean 401, omits bad speaker from cache, and reports 1 warning', async () => {
    const gameDir = await makeTempDir('rpgm-speaker-game-');
    const addonDataDir = await makeTempDir('rpgm-speaker-data-');
    const map001 = {
      displayName: '',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [{ code: 401, indent: 0, parameters: ['\\n<受付嬢>こんにちは'] }],
            },
          ],
        },
      ],
    };
    const rawMap = JSON.stringify(map001);
    const dataDir = await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: '' }),
      'Map001.json': rawMap,
    });

    const { url } = await startMockServer((_req, body, res) => {
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        buildOpenAiResponse(
          items.map((it) => ({
            id: it.id,
            text: it.text === '受付嬢' ? 'Receptionist\n(Inn)' : '⟦S0⟧Hello',
          }))
        )
      );
    });

    const progressEvents: ProgressEvent[] = [];
    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    await runTranslateAction(cmd, {
      progress: (ev) => progressEvents.push(ev),
      warnFn: () => {},
    });

    const sidecarDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    const patchedMap = JSON.parse(
      await fs.readFile(path.join(sidecarDir, 'Map001.json'), 'utf8')
    ) as typeof map001;
    const emittedLine = patchedMap.events[1]!.pages[0].list[0].parameters[0];
    expect(emittedLine).toBe('\\n<受付嬢>Hello');
    expect(emittedLine).not.toMatch(/[\r\n]/);
    expect(await fs.readFile(path.join(dataDir, 'Map001.json'), 'utf8')).toBe(rawMap);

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
    expect(cache.has('受付嬢')).toBe(false);
    expect(cache.get('⟦S0⟧こんにちは')).toBe('⟦S0⟧Hello');

    const terminal = progressEvents.at(-1)!;
    expect(terminal.percent).toBe(100);
    expect(terminal.step).toContain('1 fallback warnings');
  });

  it('persists chunk 1 cache entries cleanly on chunk 2 HTTP 401 failure with zero .tmp files left', async () => {
    const gameDir = await makeTempDir('rpgm-flush-game-');
    const addonDataDir = await makeTempDir('rpgm-flush-data-');
    // Seed 26 unique strings (exceeds OpenAI maxItemsPerBatch = 25 -> 2 chunks)
    const itemsList = Array.from({ length: 26 }, (_, i) => ({
      id: i + 1,
      name: `アイテム${i + 1}`,
    }));
    await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: '' }),
      'Items.json': JSON.stringify([null, ...itemsList]),
    });

    let chunkCalls = 0;
    const { url } = await startMockServer((_req, body, res) => {
      chunkCalls += 1;
      if (chunkCalls === 1) {
        const items = parseOpenAiRequestItems(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: `${it.text}-en` }))));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
    });

    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    await expect(runTranslateAction(cmd, { progress: () => {} })).rejects.toBeInstanceOf(
      ProviderError
    );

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
    expect(cache.get('アイテム1')).toBe('アイテム1-en');
    expect(cache.has('アイテム26')).toBe(false);

    const cacheDir = path.dirname(cache.cachePath);
    const dirEntries = await fs.readdir(cacheDir);
    expect(dirEntries.some((f) => f.endsWith('.tmp'))).toBe(false);
  });

  it('preserves primaryError with redacted secondary warning when waitForIdle fails on error path, and propagates waitForIdle error without percent:100 on success path', async () => {
    const gameDir = await makeTempDir('rpgm-finally-game-');
    const addonDataDir = await makeTempDir('rpgm-finally-data-');
    const apiKey = 'sk-finally-secret-7777';
    const itemsList = Array.from({ length: 26 }, (_, i) => ({
      id: i + 1,
      name: `項目${i + 1}`,
    }));
    await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: '' }),
      'Items.json': JSON.stringify([null, ...itemsList]),
    });

    let failSecondChunk = true;
    let chunkCalls = 0;
    const { url } = await startMockServer((_req, body, res) => {
      chunkCalls += 1;
      if (failSecondChunk && chunkCalls === 2) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: `${it.text}-en` }))));
    });

    const cacheWriteAtomicFn: typeof writeFileAtomic = async () => {
      throw new Error(`ENOSPC writing ${addonDataDir} (key=${apiKey}, home=${os.homedir()})`);
    };

    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: {
        provider: 'openai',
        baseUrl: url,
        model: 'gpt-4o-mini',
        apiKey,
      },
      maxLineWidth: 52,
      concurrency: 1,
    };

    // (a) Primary error preserved + redacted secondary warning
    const warnings: string[] = [];
    await expect(
      runTranslateAction(cmd, {
        progress: () => {},
        warnFn: (m) => warnings.push(m),
        cacheWriteAtomicFn,
      })
    ).rejects.toBeInstanceOf(ProviderError);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('[REDACTED]');
    expect(warnings[0]).toContain('[REDACTED_PATH]');
    expect(warnings[0]).not.toContain(apiKey);
    expect(warnings[0]).not.toContain(addonDataDir);
    expect(warnings[0]).not.toContain(os.homedir());

    // (b) Success path: waitForIdle() rejection propagates and percent: 100 is NEVER emitted
    failSecondChunk = false;
    chunkCalls = 0;
    const progressEvents: ProgressEvent[] = [];
    await expect(
      runTranslateAction(cmd, {
        progress: (ev) => progressEvents.push(ev),
        cacheWriteAtomicFn,
      })
    ).rejects.toThrow(/ENOSPC/);

    expect(progressEvents.some((ev) => ev.percent === 100)).toBe(false);
  });

  it('rejects legacy v1 backups, handles non-existent addonDataDir, and fails closed on non-ENOENT lstatFn errors', async () => {
    const gameDir = await makeTempDir('rpgm-legacy-game-');
    const addonDataDir = await makeTempDir('rpgm-legacy-data-');
    const originalSystem = JSON.stringify({ gameTitle: 'Title' });
    const dataDir = await seedMzGame(gameDir, { 'System.json': originalSystem });
    const gameHash = computeGameHash(gameDir);

    const legacyDir = path.join(addonDataDir, 'backups', gameHash);
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, 'manifest.json'), '{}', 'utf8');

    let httpCalls = 0;
    const { url } = await startMockServer((_req, body, res) => {
      httpCalls += 1;
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: 'Translated' }))));
    });

    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    // (a) Existing legacy backup with empty {} manifest.json fails closed and preserves backup
    await expect(runTranslateAction(cmd, { progress: () => {} })).rejects.toThrow(
      /Legacy v1 backup migration failed during Phase 1 verify/
    );
    expect(await fs.readFile(path.join(legacyDir, 'manifest.json'), 'utf8')).toBe('{}');
    expect(httpCalls).toBe(0);
    expect(await fs.readdir(gameDir)).not.toContain('data.yumeshelf-lang-en');
    expect(await fs.readFile(path.join(dataDir, 'System.json'), 'utf8')).toBe(originalSystem);

    // (b) Non-ENOENT lstatFn error on inner candidateLegacyBackupDir fails closed
    const innerLstatErr = async (targetPath: string) => {
      if (targetPath.includes(path.join('backups', gameHash))) {
        throw Object.assign(new Error('inner EACCES'), { code: 'EACCES' });
      }
      return fs.lstat(targetPath);
    };
    await expect(
      runTranslateAction(cmd, { progress: () => {}, lstatFn: innerLstatErr })
    ).rejects.toMatchObject({ code: 'EACCES' });

    // (b2) Non-ENOENT lstatFn error on outer addonDataDir fails closed
    const outerLstatErr = async (targetPath: string) => {
      if (path.resolve(targetPath) === path.resolve(addonDataDir)) {
        throw Object.assign(new Error('outer ENOTDIR'), { code: 'ENOTDIR' });
      }
      return fs.lstat(targetPath);
    };
    await expect(
      runTranslateAction(cmd, { progress: () => {}, lstatFn: outerLstatErr })
    ).rejects.toMatchObject({ code: 'ENOTDIR' });

    // (c) Non-existent addonDataDir skips pre-flight cleanly and lazily creates addonDataDir
    const missingAddonDataDir = path.join(await makeTempDir('rpgm-missing-data-'), 'nested-addon-data');
    const missingCmd: TranslateCommand = { ...cmd, addonDataDir: missingAddonDataDir };
    const observedLstatPaths: string[] = [];
    const spyLstat = async (targetPath: string) => {
      observedLstatPaths.push(targetPath);
      return fs.lstat(targetPath);
    };

    await runTranslateAction(missingCmd, { progress: () => {}, lstatFn: spyLstat });
    expect(httpCalls).toBe(1);
    const sidecarSystem = JSON.parse(
      await fs.readFile(path.join(gameDir, 'data.yumeshelf-lang-en', 'System.json'), 'utf8')
    ) as { gameTitle: string };
    expect(sidecarSystem.gameTitle).toBe('Translated');
    await expect(fs.stat(missingAddonDataDir)).resolves.toBeDefined();
    expect(observedLstatPaths.some((p) => p.endsWith(path.join('data', 'System.json')))).toBe(true);
  });

  it('wires --source-lang through OpenAI userPayload (not system message) and isolates cache filenames', async () => {
    const gameDir = await makeTempDir('rpgm-srclang-game-');
    const addonDataDir = await makeTempDir('rpgm-srclang-data-');
    await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: '勇者の物語' }),
    });

    const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const { url } = await startMockServer((_req, body, res) => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      requests.push(parsed);
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: 'Hero Story' }))));
    });

    const baseCmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'normal',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      sourceLang: 'ja-JP',
      providerConfig: { provider: 'openai', baseUrl: url, model: 'gpt-4o-mini' },
      maxLineWidth: 52,
      concurrency: 1,
    };

    await runTranslateAction(baseCmd, { progress: () => {} });
    const systemMsg1 = requests[0].messages.find((m) => m.role === 'system');
    const userPayload1 = JSON.parse(
      requests[0].messages.find((m) => m.role === 'user')!.content
    ) as { sourceLang?: string };
    expect(userPayload1.sourceLang).toBe('ja-jp');
    expect(systemMsg1?.content).not.toContain('ja-jp');

    // Second run with sourceLang: undefined misses the ja-jp cache and writes legacy auto cache file
    await runTranslateAction({ ...baseCmd, sourceLang: undefined }, { progress: () => {} });
    expect(requests).toHaveLength(2);
    const userPayload2 = JSON.parse(
      requests[1].messages.find((m) => m.role === 'user')!.content
    ) as { sourceLang?: string };
    expect(userPayload2.sourceLang).toBeUndefined();

    const cacheDir = path.join(addonDataDir, 'cache', computeGameHash(gameDir));
    const cacheFiles = await fs.readdir(cacheDir);
    expect(cacheFiles.some((f) => f.endsWith('.src-ja-jp.json'))).toBe(true);
    expect(cacheFiles.some((f) => f.endsWith('-en.json'))).toBe(true);
  });

  it('redacts OPENAI_API_KEY echoed in --model out of .yumeshelf-item.json and respects --quiet for emitWarning', async () => {
    const gameDir = await makeTempDir('rpgm-redact-desc-game-');
    const addonDataDir = await makeTempDir('rpgm-redact-desc-data-');
    const apiKey = 'sk-leaked-in-model-9999';
    await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: 'タイトル' }),
    });

    const { url } = await startMockServer((_req, body, res) => {
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: 'Title' }))));
    });

    const cmd: TranslateCommand = {
      kind: 'translate',
      verbosity: 'quiet',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      providerConfig: { provider: 'openai', baseUrl: url, model: `model-${apiKey}`, apiKey },
      maxLineWidth: 52,
      concurrency: 1,
    };

    const warnings: string[] = [];
    await runTranslateAction(cmd, {
      progress: () => {},
      warnFn: (msg) => warnings.push(msg),
    });

    const descriptorRaw = await fs.readFile(
      path.join(gameDir, 'data.yumeshelf-lang-en', '.yumeshelf-item.json'),
      'utf8'
    );
    expect(descriptorRaw).not.toContain(apiKey);
    expect(descriptorRaw).toContain('[REDACTED]');
    expect(warnings).toHaveLength(0);
  });

  it('parseCliArgs rejects CON, separator-prefixed lang flags, invalid --model, and control chars in API keys', () => {
    const base = [
      'translate',
      '--game-dir',
      '/tmp/game',
      '--addon-data-dir',
      '/tmp/data',
      '--provider',
      'openai',
    ];

    for (const badTarget of ['CON', 'con', 'en.', '-ja', '_en', '--', '__']) {
      expect(() => parseCliArgs([...base, '--target-lang', badTarget], {})).toThrow(CliUsageError);
    }
    for (const badSource of ['-ja', '_en', '--', '__']) {
      expect(() =>
        parseCliArgs([...base, '--target-lang', 'en', '--source-lang', badSource], {})
      ).toThrow(CliUsageError);
    }
    expect(() =>
      parseCliArgs([...base, '--target-lang', 'en', '--source-lang=-ja'], {})
    ).toThrow(CliUsageError);

    expect(() =>
      parseCliArgs([...base, '--target-lang', 'en', '--model', 'bad\nmodel'], {})
    ).toThrow(CliUsageError);
    expect(() =>
      parseCliArgs([...base, '--target-lang', 'en', '--model', 'm'.repeat(1025)], {})
    ).toThrow(CliUsageError);

    expect(() =>
      parseCliArgs([...base, '--target-lang', 'en'], { OPENAI_API_KEY: 'sk-bad\r\nkey' })
    ).toThrow(CliUsageError);
    expect(() =>
      parseCliArgs(
        [
          'translate',
          '--game-dir',
          '/tmp/game',
          '--addon-data-dir',
          '/tmp/data',
          '--provider',
          'deepl',
          '--target-lang',
          'en',
        ],
        { DEEPL_API_KEY: 'dk-bad\u0000key' }
      )
    ).toThrow(CliUsageError);
  });
});

describe('runTranslateAction plugins.js integration', () => {
  it('threads custom MPP_ChoiceEX choiceHelpCommands through both Phase 1 and Phase 3 in runTranslateAction', async () => {
    const gameDir = await makeTempDir('rpgm-mpp-game-');
    const addonDataDir = await makeTempDir('rpgm-mpp-data-');

    const jsDir = path.join(gameDir, 'js');
    await fs.mkdir(jsDir, { recursive: true });
    await fs.writeFile(
      path.join(jsDir, 'plugins.js'),
      'var $plugins = [{"name":"MPP_ChoiceEX","status":true,"parameters":{"Event Comment":"{\\"ChoiceHelp\\":\\"CustomHelp\\"}"}}];',
      'utf8'
    );

    const map001 = {
      displayName: '',
      events: [
        null,
        {
          id: 1,
          pages: [
            {
              list: [
                { code: 108, indent: 0, parameters: ['CustomHelp'] },
                { code: 408, indent: 0, parameters: ['選択肢の説明'] },
              ],
            },
          ],
        },
      ],
    };

    await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: 'Game' }),
      'Map001.json': JSON.stringify(map001),
    });

    const seenTexts: string[] = [];
    const { url } = await startMockServer((_req, body, res) => {
      const items = parseOpenAiRequestItems(body);
      for (const item of items) seenTexts.push(item.text);
      const translated = items.map((item) => ({
        id: item.id,
        text: item.text === '選択肢の説明' ? 'Choice description' : item.text,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(translated));
    });

    const cmd: TranslateCommand = {
      kind: 'translate',
      gameDir,
      addonDataDir,
      targetLang: 'en',
      concurrency: 1,
      maxLineWidth: 52,
      verbosity: 'normal',
      providerConfig: {
        provider: 'openai',
        baseUrl: url,
        model: DEFAULT_OPENAI_MODEL,
        apiKey: 'sk-test-mpp',
      },
    };

    await runTranslateAction(cmd, { progress: () => {} });

    expect(seenTexts).toContain('選択肢の説明');

    const sidecarMapPath = path.join(gameDir, 'data.yumeshelf-lang-en', 'Map001.json');
    const patchedMap = JSON.parse(await fs.readFile(sidecarMapPath, 'utf8')) as typeof map001;
    expect(patchedMap.events[1]!.pages[0].list).toEqual([
      { code: 108, indent: 0, parameters: ['CustomHelp'] },
      { code: 408, indent: 0, parameters: ['Choice description'] },
    ]);
  });

  it('emits redacted plugins.js warning in normal verbosity and suppresses it in quiet verbosity', async () => {
    const gameDir = await makeTempDir('rpgm-mpp-warn-game-');
    const addonDataDir = await makeTempDir('rpgm-mpp-warn-data-');
    const jsDir = path.join(gameDir, 'js');
    await fs.mkdir(jsDir, { recursive: true });
    await fs.writeFile(path.join(jsDir, 'plugins.js'), 'var $plugins = [broken];', 'utf8');

    await seedMzGame(gameDir, {
      'System.json': JSON.stringify({ gameTitle: 'Game' }),
    });

    const { url } = await startMockServer((_req, body, res) => {
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items));
    });

    const normalWarnings: string[] = [];
    await runTranslateAction(
      {
        kind: 'translate',
        gameDir,
        addonDataDir,
        targetLang: 'en',
        concurrency: 1,
        maxLineWidth: 52,
        verbosity: 'normal',
        providerConfig: {
          provider: 'openai',
          baseUrl: url,
          model: DEFAULT_OPENAI_MODEL,
          apiKey: 'sk-test-warn',
        },
      },
      { progress: () => {}, warnFn: (msg) => normalWarnings.push(msg) }
    );
    expect(normalWarnings.some((w) => w.includes('plugins.js') && w.includes('JSON parse error'))).toBe(true);

    const quietWarnings: string[] = [];
    await runTranslateAction(
      {
        kind: 'translate',
        gameDir,
        addonDataDir,
        targetLang: 'en',
        concurrency: 1,
        maxLineWidth: 52,
        verbosity: 'quiet',
        providerConfig: {
          provider: 'openai',
          baseUrl: url,
          model: DEFAULT_OPENAI_MODEL,
          apiKey: 'sk-test-warn',
        },
      },
      { progress: () => {}, warnFn: (msg) => quietWarnings.push(msg) }
    );
    expect(quietWarnings).toHaveLength(0);
  });

  it('expands AggregateError.errors (undici dual-stack, >4 truncation, empty AggregateError, secret redaction)', () => {
    const secret = 'sk-agg-secret-4321';
    const redact = createSecretRedactor({ secrets: [secret] });
    const runFormat = (err: unknown): string => {
      let out = '';
      createFatalCrashHandler({
        getRedact: () => redact,
        getVerbosity: () => 'normal',
        writeStderr: (c) => {
          out += c;
        },
        exit: vi.fn(),
      })(err);
      return out;
    };

    const undiciErr = new TypeError('fetch failed', {
      cause: new AggregateError([
        Object.assign(new Error('connect ECONNREFUSED ::1:11434'), { code: 'ECONNREFUSED' }),
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' }),
      ]),
    });
    const undiciOut = runFormat(undiciErr);
    expect(undiciOut).toContain('ECONNREFUSED');
    expect(undiciOut).toContain('127.0.0.1:11434');
    expect(undiciOut).not.toContain('-> )');

    const manyAgg = new AggregateError([
      { code: 'E1' },
      { code: 'E2' },
      { code: 'E3' },
      { code: 'E4' },
      { code: 'E5' },
    ]);
    const manyOut = runFormat(manyAgg);
    expect(manyOut).toContain('[E1]');
    expect(manyOut).toContain('[E4]');
    expect(manyOut).not.toContain('[E5]');
    expect(manyOut).toContain('+1 more');

    const emptyOut = runFormat(new AggregateError([]));
    expect(emptyOut).toContain('AggregateError');
    expect(emptyOut).not.toContain('-> )');

    const secretAgg = new AggregateError([new Error(`boom ${secret}`)]);
    const secretOut = runFormat(secretAgg);
    expect(secretOut).toContain('[REDACTED]');
    expect(secretOut).not.toContain(secret);
  });

  it('collectProviderSecrets covers all provider branches and strips ollama credentials', () => {
    expect(collectProviderSecrets({ provider: 'openai', baseUrl: DEFAULT_OPENAI_BASE_URL, model: 'm', apiKey: '  sk-pad  ' })).toEqual(['  sk-pad  ']);
    expect(collectProviderSecrets({ provider: 'openai', baseUrl: DEFAULT_OPENAI_BASE_URL, model: 'm', apiKey: '   ' })).toEqual([]);
    expect(collectProviderSecrets({ provider: 'openai', baseUrl: DEFAULT_OPENAI_BASE_URL, model: 'm' })).toEqual([]);
    expect(collectProviderSecrets({ provider: 'deepl', apiKey: 'dk:fx' })).toEqual(['dk:fx']);
    expect(collectProviderSecrets({ provider: 'deepl', apiKey: '   ' })).toEqual([]);
    expect(collectProviderSecrets({ provider: 'google-gtx' })).toEqual([]);
    expect(collectProviderSecrets({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'gemma4:12b' })).toEqual([]);

    // parseCliArgs rejects missing/invalid --model for ollama and ignores OPENAI_API_KEY
    const baseArgs = ['translate', '--game-dir', path.resolve('game'), '--addon-data-dir', path.resolve('data'), '--target-lang', 'en', '--provider', 'ollama'];
    expect(() => parseCliArgs(baseArgs, { OPENAI_API_KEY: 'sk-ignored' })).toThrow(CliUsageError);
    expect(() => parseCliArgs([...baseArgs, '--model', '   '], { OPENAI_API_KEY: 'sk-ignored' })).toThrow(CliUsageError);
    const parsed = parseCliArgs([...baseArgs, '--model', 'gemma4:12b'], { OPENAI_API_KEY: 'sk-ignored' });
    expect(parsed.providerConfig.provider).toBe('ollama');
    expect('apiKey' in parsed.providerConfig).toBe(false);
  });

  it('runs ollama translate end-to-end without Authorization header and writes provider:ollama metadata', async () => {
    const gameDir = await makeTempDir('rpgm-ollama-game-');
    const addonDataDir = await makeTempDir('rpgm-ollama-data-');
    await seedMzGame(gameDir, { 'System.json': JSON.stringify({ gameTitle: '勇者' }) });

    let authHeader: string | undefined = 'unset';
    const { url } = await startMockServer((req, body, res) => {
      authHeader = req.headers.authorization;
      const items = parseOpenAiRequestItems(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(buildOpenAiResponse(items.map((it) => ({ id: it.id, text: 'Hero' }))));
    });

    await runTranslateAction(
      {
        kind: 'translate',
        verbosity: 'normal',
        gameDir,
        addonDataDir,
        targetLang: 'en',
        providerConfig: { provider: 'ollama', baseUrl: url, model: 'gemma4:12b' },
        maxLineWidth: 52,
        concurrency: 1,
      },
      { progress: () => {} }
    );

    expect(authHeader).toBeUndefined();
    const descriptor = JSON.parse(
      await fs.readFile(path.join(gameDir, 'data.yumeshelf-lang-en', '.yumeshelf-item.json'), 'utf8')
    ) as { provider?: string; model?: string; metadata?: { provider?: string; model?: string } };
    const meta = descriptor.metadata ?? descriptor;
    expect(meta.provider).toBe('ollama');
    expect(meta.model).toBe('gemma4:12b');
  });
});

describe('Bergamot CLI flags, redaction, progress monotonicity, and teardown', () => {
  it('enforces explicit --source-lang for bergamot, returns [] secrets, and rejects control chars without echoing raw --shared-models-dir', () => {
    expect(collectProviderSecrets({ provider: 'bergamot' })).toEqual([]);

    const baseArgs = [
      'translate',
      '--game-dir',
      path.join(os.tmpdir(), 'game-x'),
      '--addon-data-dir',
      path.join(os.tmpdir(), 'data-x'),
      '--target-lang',
      'en',
      '--provider',
      'bergamot',
    ];

    expect(() => parseCliArgs(baseArgs, {})).toThrow(CliUsageError);
    expect(() => parseCliArgs([...baseArgs, '--source-lang', 'auto'], {})).toThrow(CliUsageError);

    const parsed = parseCliArgs(
      [...baseArgs, '--source-lang', 'ja', '--shared-models-dir', path.join(os.tmpdir(), 'shared-models')],
      {}
    );
    expect(parsed.providerConfig.provider).toBe('bergamot');
    expect(parsed.sourceLang).toBe('ja');
    expect(parsed.sharedModelsDir).toBe(path.resolve(path.join(os.tmpdir(), 'shared-models')));

    // Ignored cleanly on non-bergamot providers while still captured for redaction
    const gtxWithShared = parseCliArgs(
      [
        'translate',
        '--game-dir',
        path.join(os.tmpdir(), 'game-x'),
        '--addon-data-dir',
        path.join(os.tmpdir(), 'data-x'),
        '--target-lang',
        'en',
        '--provider',
        'google-gtx',
        '--shared-models-dir',
        path.join(os.tmpdir(), 'secret-shared-dir'),
      ],
      {}
    );
    expect(gtxWithShared.sharedModelsDir).toContain('secret-shared-dir');

    // Control char rejection must not echo sentinel folder name
    let caught: unknown;
    try {
      parseCliArgs(
        [
          ...baseArgs,
          '--source-lang',
          'ja',
          '--shared-models-dir',
          'SENTINEL_LEAK_FOLDER\u0007',
        ],
        {}
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CliUsageError);
    expect((caught as Error).message).not.toContain('SENTINEL_LEAK_FOLDER');
  });

  it('rejects same-language and primary-subtag collisions before Step A/B/C or cache construction', async () => {
    const gameDir = await makeTempDir('rpgm-bergamot-noop-game-');
    const addonDataDir = path.join(await makeTempDir('rpgm-bergamot-noop-base-'), 'nonexistent-data');
    await seedMzGame(gameDir, { 'System.json': JSON.stringify({ gameTitle: 'Test' }) });
    const fetchSpy = vi.fn();

    for (const [src, tgt] of [
      ['en', 'en'],
      ['zh-CN', 'zh-TW'],
    ]) {
      await expect(
        runTranslateAction(
          {
            kind: 'translate',
            verbosity: 'normal',
            gameDir,
            addonDataDir,
            sourceLang: src,
            targetLang: tgt,
            providerConfig: { provider: 'bergamot' },
            maxLineWidth: 52,
            concurrency: 1,
          },
          { progress: () => {}, bergamotFetchFn: fetchSpy as unknown as typeof fetch }
        )
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_LANGUAGE_PAIR', retryable: false });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(fs.lstat(addonDataDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('maintains monotonic progress (0 -> 2 -> 2..9 -> 10 -> ... -> 100), disposes WASM resources, and unmasks cache.waitForIdle() errors', async () => {
    const gameDir = await makeTempDir('rpgm-bergamot-act-game-');
    const addonDataDir = await makeTempDir('rpgm-bergamot-act-data-');
    await seedMzGame(gameDir, { 'System.json': JSON.stringify({ gameTitle: '勇者' }) });

    const modelPayload = Buffer.from('MODEL_DATA_1234567890');
    const vocabPayload = Buffer.from('VOCAB_DATA_1234567890');
    const catalog: readonly BergamotModelManifestEntry[] = [
      {
        pairId: 'ja-en',
        from: 'ja',
        to: 'en',
        version: 'test-v1',
        license: 'MPL-2.0',
        totalBytes: modelPayload.byteLength + vocabPayload.byteLength,
        artifacts: [
          {
            role: 'model',
            filename: 'model.jaen.bin',
            url: 'https://storage.googleapis.com/test/model.jaen.bin',
            bytes: modelPayload.byteLength,
            sha256: sha256Hex(modelPayload),
          },
          {
            role: 'vocab',
            filename: 'vocab.jaen.spm',
            url: 'https://storage.googleapis.com/test/vocab.jaen.spm',
            bytes: vocabPayload.byteLength,
            sha256: sha256Hex(vocabPayload),
          },
        ],
      },
    ];

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const data = url.endsWith('.bin') ? modelPayload : vocabPayload;
      return new Response(new Uint8Array(data), { status: 200 });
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
            get: () => ({ getTranslatedText: () => 'Hero' }),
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
        sourceLang: 'ja',
        targetLang: 'en',
        providerConfig: { provider: 'bergamot' },
        maxLineWidth: 52,
        concurrency: 2,
      },
      {
        progress: (ev) => progressEvents.push(ev),
        bergamotCatalog: catalog,
        bergamotFetchFn: fetchFn,
        bergamotRuntimeFactory: async () => fakeWasm,
      }
    );

    expect(progressEvents.length).toBeGreaterThanOrEqual(4);
    expect(progressEvents[0].percent).toBe(0);
    expect(progressEvents[progressEvents.length - 1].percent).toBe(100);
    for (let i = 1; i < progressEvents.length; i++) {
      expect(progressEvents[i].percent).toBeGreaterThanOrEqual(progressEvents[i - 1].percent);
    }
    expect(modelDeletes).toHaveBeenCalledTimes(1);
    expect(serviceDeletes).toHaveBeenCalledTimes(1);

    // Ensure cache.waitForIdle() failure is NOT masked when provider.dispose() throws
    const warnings: string[] = [];
    const throwingDisposeWasm = {
      ...fakeWasm,
      BlockingService: class {
        translate(_m: unknown, input: { items: string[] }) {
          return {
            size: () => input.items.length,
            get: () => ({ getTranslatedText: () => 'Hero' }),
            delete() {},
          };
        }
        delete() {
          throw new Error('dispose secondary boom');
        }
      },
    } as unknown as BergamotWasmModule;
    const cacheIdleSpy = vi
      .spyOn(TranslationCache.prototype, 'waitForIdle')
      .mockRejectedValueOnce(new Error('cache flush primary boom'));

    try {
      await expect(
        runTranslateAction(
          {
            kind: 'translate',
            verbosity: 'normal',
            gameDir,
            addonDataDir,
            sourceLang: 'ja',
            targetLang: 'en',
            providerConfig: { provider: 'bergamot' },
            maxLineWidth: 52,
            concurrency: 1,
          },
          {
            progress: () => {},
            warnFn: (msg) => warnings.push(msg),
            bergamotCatalog: catalog,
            bergamotFetchFn: fetchFn,
            bergamotRuntimeFactory: async () => throwingDisposeWasm,
          }
        )
      ).rejects.toThrow('cache flush primary boom');
      expect(warnings.some((w) => w.includes('dispose secondary boom'))).toBe(true);
    } finally {
      cacheIdleSpy.mockRestore();
    }
  });
});
