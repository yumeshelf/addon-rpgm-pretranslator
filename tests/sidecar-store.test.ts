import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renameWithRetry } from '../src/storage/atomic-fs.js';
import {
  buildSidecarDescriptor,
  DESCRIPTOR_FILE_NAME,
  MAX_DESCRIPTOR_BYTES,
  MAX_DESCRIPTOR_METADATA_ENTRIES,
  MAX_DESCRIPTOR_STRING_CHARS,
  stageAndPromoteSidecarDir,
} from '../src/storage/sidecar-store.js';
import { sanitizeTargetLangSegment } from '../src/utils/lang.js';
import { createSecretRedactor } from '../src/utils/secret-redactor.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('sanitizeTargetLangSegment', () => {
  it('folds valid language tags to lowercase', () => {
    expect(sanitizeTargetLangSegment('en')).toBe('en');
    expect(sanitizeTargetLangSegment('zh-CN')).toBe('zh-cn');
    expect(sanitizeTargetLangSegment('pt_BR')).toBe('pt_br');
    expect(sanitizeTargetLangSegment('ja')).toBe('ja');
  });

  it('rejects Windows reserved device names, trailing dot/space before trim, and leading separator tags', () => {
    const invalid = [
      'CON',
      'con',
      'PRN',
      'AUX',
      'NUL',
      'COM1',
      'com9',
      'LPT1',
      'en.',
      'en ',
      'zh-CN.',
      'ja ',
      '-ja',
      '_en',
      '--',
      '__',
      'a',
      'a'.repeat(17),
      '../en',
      'en/us',
      'en\\us',
    ];
    for (const tag of invalid) {
      expect(() => sanitizeTargetLangSegment(tag), tag).toThrow(RangeError);
    }
  });
});

describe('buildSidecarDescriptor', () => {
  it('omits metadata.model when undefined and redacts label & model before bounds checks', () => {
    const withoutModel = buildSidecarDescriptor({
      label: 'English (google-gtx)',
      swapTarget: 'data',
      targetLang: 'en',
      sourceLang: 'auto',
      provider: 'google-gtx',
      createdAt: '2026-12-20T00:00:00.000Z',
    });
    expect(Object.prototype.hasOwnProperty.call(withoutModel.metadata, 'model')).toBe(false);
    expect(withoutModel.swapTarget).toBe('data');

    const secret = 'sk-super-secret-model-key';
    const redact = createSecretRedactor({ secrets: [secret] });
    const withRedactedModel = buildSidecarDescriptor({
      label: `English (openai / ${secret})`,
      swapTarget: 'bin/www/data',
      targetLang: 'en',
      sourceLang: 'ja',
      provider: 'openai',
      model: secret,
      createdAt: '2026-12-20T00:00:00.000Z',
      redact,
    });
    expect(withRedactedModel.label).toBe('English (openai / [REDACTED])');
    expect(withRedactedModel.metadata['model']).toBe('[REDACTED]');
    expect(withRedactedModel.label).not.toContain(secret);
    expect(withRedactedModel.metadata['model']).not.toContain(secret);
  });

  it('rejects control chars, oversized strings, forbidden keys, and > 65536 UTF-8 byte descriptors', () => {
    expect(() =>
      buildSidecarDescriptor({
        label: 'Bad\nLabel',
        swapTarget: 'data',
        targetLang: 'en',
        sourceLang: 'auto',
        provider: 'openai',
        createdAt: '2026-12-20T00:00:00.000Z',
      })
    ).toThrow(RangeError);

    expect(() =>
      buildSidecarDescriptor({
        label: 'x'.repeat(MAX_DESCRIPTOR_STRING_CHARS + 1),
        swapTarget: 'data',
        targetLang: 'en',
        sourceLang: 'auto',
        provider: 'openai',
        createdAt: '2026-12-20T00:00:00.000Z',
      })
    ).toThrow(RangeError);

    // Multi-byte UTF-8 CJK check: 1000 CJK chars = 3000 UTF-8 bytes per entry.
    // 25 entries of 1000 CJK chars => length < 65536 per string, total UTF-8 bytes > 65536.
    const cjkValue = 'あ'.repeat(1000);
    const bigMeta: Record<string, string> = {};
    for (let i = 0; i < 25; i++) {
      bigMeta[`k${i}`] = cjkValue;
    }
    expect(Object.keys(bigMeta).length).toBeLessThanOrEqual(MAX_DESCRIPTOR_METADATA_ENTRIES);
    expect(JSON.stringify(bigMeta).length).toBeLessThan(MAX_DESCRIPTOR_BYTES);
    expect(Buffer.byteLength(JSON.stringify(bigMeta), 'utf8')).toBeGreaterThan(MAX_DESCRIPTOR_BYTES);
  });
});

describe('renameWithRetry', () => {
  it('retries EBUSY, EPERM, and EACCES and validates ingress bounds', async () => {
    for (const badAttempts of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        renameWithRetry('a', 'b', { maxRenameAttempts: badAttempts })
      ).rejects.toThrow(RangeError);
    }
    for (const badDelay of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(renameWithRetry('a', 'b', { retryDelayMs: badDelay })).rejects.toThrow(
        RangeError
      );
    }

    const codes = ['EBUSY', 'EPERM', 'EACCES'];
    let call = 0;
    const sleepFn = vi.fn(async () => {});
    const renameFn = vi.fn(async () => {
      if (call < codes.length) {
        const code = codes[call++];
        throw Object.assign(new Error(code), { code });
      }
    });

    await renameWithRetry('old', 'new', {
      maxRenameAttempts: 5,
      retryDelayMs: 10,
      sleepFn,
      renameFn,
    });
    expect(renameFn).toHaveBeenCalledTimes(4);
    expect(sleepFn).toHaveBeenCalledTimes(3);
  });
});

describe('stageAndPromoteSidecarDir', () => {
  it('skips depth-0 descriptor (file or dir, case-insensitive) and whitelisted files while preserving nested files byte-identically', async () => {
    const gameDir = await makeTempDir('rpgm-sidecar-depth-');
    const sourceDataDir = path.join(gameDir, 'data');
    const nestedDir = path.join(sourceDataDir, 'nested');
    await fs.mkdir(nestedDir, { recursive: true });

    const originalSystemSentinel = '{"gameTitle":"ORIGINAL_SENTINEL"}';
    const callbackSystemBytes = '{"gameTitle":"TRANSLATED_BY_CALLBACK"}';
    const nestedSystemBytes = '{"gameTitle":"NESTED_SYSTEM_VERBATIM"}';
    const nestedDescriptorBytes = '{"label":"NESTED_DESCRIPTOR_VERBATIM"}';

    await fs.writeFile(path.join(sourceDataDir, 'System.json'), originalSystemSentinel, 'utf8');
    // Case-variant directory masquerading as descriptor at depth 0 must be skipped prior to lstatFn
    await fs.mkdir(path.join(sourceDataDir, '.YumeShelf-Item.JSON'));
    await fs.writeFile(path.join(sourceDataDir, 'CustomPlugin.json'), '{"ok":true}', 'utf8');
    await fs.writeFile(path.join(nestedDir, 'System.json'), nestedSystemBytes, 'utf8');
    await fs.writeFile(path.join(nestedDir, DESCRIPTOR_FILE_NAME), nestedDescriptorBytes, 'utf8');

    const descriptor = buildSidecarDescriptor({
      label: 'English (openai / gpt-4o-mini)',
      swapTarget: 'data',
      targetLang: 'en',
      sourceLang: 'auto',
      provider: 'openai',
      model: 'gpt-4o-mini',
      createdAt: '2026-12-20T00:00:00.000Z',
    });

    const result = await stageAndPromoteSidecarDir({
      gameDir,
      layout: 'data',
      sourceDataDir,
      targetLang: 'en',
      descriptor,
      populateWhitelisted: async (stagingDir) => {
        await fs.writeFile(path.join(stagingDir, 'System.json'), callbackSystemBytes, 'utf8');
        return 1;
      },
    });

    expect(result.writtenFiles).toBe(1);
    const targetDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    expect(await fs.readFile(path.join(targetDir, 'System.json'), 'utf8')).toBe(
      callbackSystemBytes
    );
    expect(await fs.readFile(path.join(sourceDataDir, 'System.json'), 'utf8')).toBe(
      originalSystemSentinel
    );
    expect(await fs.readFile(path.join(targetDir, 'CustomPlugin.json'), 'utf8')).toBe(
      '{"ok":true}'
    );
    expect(await fs.readFile(path.join(targetDir, 'nested', 'System.json'), 'utf8')).toBe(
      nestedSystemBytes
    );
    expect(await fs.readFile(path.join(targetDir, 'nested', DESCRIPTOR_FILE_NAME), 'utf8')).toBe(
      nestedDescriptorBytes
    );

    const diskDescriptor = JSON.parse(
      await fs.readFile(path.join(targetDir, DESCRIPTOR_FILE_NAME), 'utf8')
    );
    expect(diskDescriptor).toEqual(descriptor);

    const sidecarEntries = await fs.readdir(targetDir);
    expect(sidecarEntries.filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('rejects descriptor with FORBIDDEN_KEYS and > 65536 UTF-8 byte CJK payload', async () => {
    const gameDir = await makeTempDir('rpgm-sidecar-bad-desc-');
    const sourceDataDir = path.join(gameDir, 'data');
    await fs.mkdir(sourceDataDir, { recursive: true });

    const forbiddenDesc = {
      label: 'Test',
      swapTarget: 'data' as const,
      metadata: JSON.parse('{"__proto__":"evil"}') as Record<string, string>,
    };
    await expect(
      stageAndPromoteSidecarDir({
        gameDir,
        layout: 'data',
        sourceDataDir,
        targetLang: 'en',
        descriptor: forbiddenDesc,
        populateWhitelisted: async () => 0,
      })
    ).rejects.toThrow(RangeError);

    const cjkVal = '漢'.repeat(1000);
    const meta: Record<string, string> = {};
    for (let i = 0; i < 23; i++) {
      meta[`field_${i}`] = cjkVal;
    }
    const overByteDesc = { label: 'CJK', swapTarget: 'data' as const, metadata: meta };
    expect(JSON.stringify(overByteDesc).length).toBeLessThan(MAX_DESCRIPTOR_BYTES);
    expect(Buffer.byteLength(JSON.stringify(overByteDesc), 'utf8')).toBeGreaterThan(
      MAX_DESCRIPTOR_BYTES
    );

    await expect(
      stageAndPromoteSidecarDir({
        gameDir,
        layout: 'data',
        sourceDataDir,
        targetLang: 'en',
        descriptor: overByteDesc,
        populateWhitelisted: async () => 0,
      })
    ).rejects.toThrow(RangeError);
  });

  it('rejects non-directory targetSidecarDir at Step 1 and symlinks in static copy', async () => {
    const gameDir = await makeTempDir('rpgm-sidecar-sym-');
    const sourceDataDir = path.join(gameDir, 'data');
    await fs.mkdir(sourceDataDir, { recursive: true });
    await fs.writeFile(path.join(sourceDataDir, 'extra.txt'), 'hi', 'utf8');

    const targetDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    await fs.writeFile(targetDir, 'not-a-directory', 'utf8');

    const descriptor = buildSidecarDescriptor({
      label: 'English',
      swapTarget: 'data',
      targetLang: 'en',
      sourceLang: 'auto',
      provider: 'google-gtx',
      createdAt: '2026-12-20T00:00:00.000Z',
    });

    await expect(
      stageAndPromoteSidecarDir({
        gameDir,
        layout: 'data',
        sourceDataDir,
        targetLang: 'en',
        descriptor,
        populateWhitelisted: async () => 0,
      })
    ).rejects.toThrow(/regular directory/i);

    await fs.unlink(targetDir);

    // Symlink rejected in static copy via injected lstatFn
    const lstatFn = async (targetPath: string): Promise<Stats> => {
      const real = await fs.lstat(targetPath);
      if (targetPath.endsWith('extra.txt')) {
        return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
          isSymbolicLink: () => true,
        }) as Stats;
      }
      return real;
    };

    await expect(
      stageAndPromoteSidecarDir({
        gameDir,
        layout: 'data',
        sourceDataDir,
        targetLang: 'en',
        descriptor,
        lstatFn,
        populateWhitelisted: async () => 0,
      })
    ).rejects.toThrow(/symbolic link/i);

    const siblings = await fs.readdir(gameDir);
    expect(siblings.filter((f) => f.includes('.tmp-yumeshelf-'))).toEqual([]);
  });

  it('rethrows non-ENOENT lstatFn error on Step 1 targetSidecarDir', async () => {
    const gameDir = await makeTempDir('rpgm-sidecar-lstat-err-');
    const sourceDataDir = path.join(gameDir, 'data');
    await fs.mkdir(sourceDataDir, { recursive: true });

    const descriptor = buildSidecarDescriptor({
      label: 'English',
      swapTarget: 'data',
      targetLang: 'en',
      sourceLang: 'auto',
      provider: 'google-gtx',
      createdAt: '2026-12-20T00:00:00.000Z',
    });

    const targetDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    const lstatFn = async (targetPath: string): Promise<Stats> => {
      if (path.resolve(targetPath) === path.resolve(targetDir)) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return fs.lstat(targetPath);
    };

    await expect(
      stageAndPromoteSidecarDir({
        gameDir,
        layout: 'data',
        sourceDataDir,
        targetLang: 'en',
        descriptor,
        lstatFn,
        populateWhitelisted: async () => 0,
      })
    ).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('cleans up stagingDir and preserves existing targetSidecarDir when populateWhitelisted throws', async () => {
    const gameDir = await makeTempDir('rpgm-sidecar-pop-throw-');
    const sourceDataDir = path.join(gameDir, 'data');
    const targetDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    await fs.mkdir(sourceDataDir, { recursive: true });
    await fs.mkdir(targetDir, { recursive: true });
    const sentinelPath = path.join(targetDir, 'sentinel.json');
    await fs.writeFile(sentinelPath, '{"keep":true}', 'utf8');

    const renameFn = vi.fn(fs.rename);
    const descriptor = buildSidecarDescriptor({
      label: 'English',
      swapTarget: 'data',
      targetLang: 'en',
      sourceLang: 'auto',
      provider: 'google-gtx',
      createdAt: '2026-12-20T00:00:00.000Z',
    });

    await expect(
      stageAndPromoteSidecarDir({
        gameDir,
        layout: 'data',
        sourceDataDir,
        targetLang: 'en',
        descriptor,
        renameFn,
        populateWhitelisted: async (stagingDir) => {
          await fs.writeFile(path.join(stagingDir, 'partial.json'), '{}', 'utf8');
          throw new Error('populate boom');
        },
      })
    ).rejects.toThrow('populate boom');

    expect(await fs.readFile(sentinelPath, 'utf8')).toBe('{"keep":true}');
    expect(renameFn).not.toHaveBeenCalled();
    const siblings = await fs.readdir(gameDir);
    expect(siblings.filter((f) => f.includes('.tmp-yumeshelf-'))).toEqual([]);
  });

  it('rolls back on Step 2 failure even when AbortSignal is aborted, and warns safely on rollback failure', async () => {
    const gameDir = await makeTempDir('rpgm-sidecar-rollback-');
    const sourceDataDir = path.join(gameDir, 'data');
    const targetDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    await fs.mkdir(sourceDataDir, { recursive: true });
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'existing.json'), '{"v":1}', 'utf8');

    const descriptor = buildSidecarDescriptor({
      label: 'English',
      swapTarget: 'data',
      targetLang: 'en',
      sourceLang: 'auto',
      provider: 'google-gtx',
      createdAt: '2026-12-20T00:00:00.000Z',
    });

    // (a) Rollback succeeds even when AbortSignal is aborted after Step 1
    const controller = new AbortController();
    let step = 0;
    const renameRollbackOk = vi.fn(async (oldPath: string, newPath: string) => {
      step += 1;
      if (step === 1) {
        await fs.rename(oldPath, newPath);
        controller.abort(new DOMException('aborted mid-swap', 'AbortError'));
        return;
      }
      // Step 2 aborts inside renameWithRetry before invoking renameFn, so step 2 here is the rollback call
      await fs.rename(oldPath, newPath);
    });

    await expect(
      stageAndPromoteSidecarDir({
        gameDir,
        layout: 'data',
        sourceDataDir,
        targetLang: 'en',
        descriptor,
        signal: controller.signal,
        renameFn: renameRollbackOk,
        sleepFn: async () => {},
        populateWhitelisted: async () => 0,
      })
    ).rejects.toThrow(/aborted mid-swap|AbortError/i);

    expect(await fs.readFile(path.join(targetDir, 'existing.json'), 'utf8')).toBe('{"v":1}');

    // (b) Rollback failure invokes warnFn without gameDir and stays fault-isolated even if warnFn throws
    const warnings: string[] = [];
    let step2 = 0;
    const renameRollbackFail = vi.fn(async (oldPath: string, newPath: string) => {
      step2 += 1;
      if (step2 === 1) {
        await fs.rename(oldPath, newPath);
        return;
      }
      if (step2 === 2) {
        throw new Error('primary step 2 failure');
      }
      throw Object.assign(new Error('rollback boom'), { code: 'EIO' });
    });

    await expect(
      stageAndPromoteSidecarDir({
        gameDir,
        layout: 'data',
        sourceDataDir,
        targetLang: 'en',
        descriptor,
        renameFn: renameRollbackFail,
        sleepFn: async () => {},
        warnFn: (msg) => {
          warnings.push(msg);
          throw new Error('logger boom');
        },
        populateWhitelisted: async () => 0,
      })
    ).rejects.toThrow('primary step 2 failure');

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(gameDir);
    expect(warnings[0]).toContain('EIO');
  });

  it('resolves cleanly when Step 4 oldBackupDir cleanup fails with EBUSY and warns without gameDir (even if warnFn throws)', async () => {
    const gameDir = await makeTempDir('rpgm-sidecar-cleanup-');
    const sourceDataDir = path.join(gameDir, 'data');
    const targetDir = path.join(gameDir, 'data.yumeshelf-lang-en');
    await fs.mkdir(sourceDataDir, { recursive: true });
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'old.json'), '{"old":true}', 'utf8');

    const warnings: string[] = [];
    const rmFn: typeof fs.rm = vi.fn(async (targetPath: Parameters<typeof fs.rm>[0], opts) => {
      if (String(targetPath).includes('.tmp-yumeshelf-old-')) {
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return fs.rm(targetPath, opts);
    });

    const descriptor = buildSidecarDescriptor({
      label: 'English v2',
      swapTarget: 'data',
      targetLang: 'en',
      sourceLang: 'auto',
      provider: 'google-gtx',
      createdAt: '2026-12-20T00:00:00.000Z',
    });

    const res = await stageAndPromoteSidecarDir({
      gameDir,
      layout: 'data',
      sourceDataDir,
      targetLang: 'en',
      descriptor,
      rmFn,
      warnFn: (msg) => {
        warnings.push(msg);
        throw new Error('throwing warnFn');
      },
      populateWhitelisted: async (stagingDir) => {
        await fs.writeFile(path.join(stagingDir, 'System.json'), '{"v":2}', 'utf8');
        return 1;
      },
    });

    expect(res.writtenFiles).toBe(1);
    expect(await fs.readFile(path.join(targetDir, 'System.json'), 'utf8')).toBe('{"v":2}');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(gameDir);
    expect(warnings[0]).toContain('EBUSY');
  });
});
