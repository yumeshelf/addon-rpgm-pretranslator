import { getEventListeners } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic } from '../src/storage/atomic-fs.js';
import { cancellableSleep, MAX_SLEEP_MS } from '../src/utils/sleep.js';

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

describe('cancellableSleep', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('detaches abort listeners across 15 consecutive completed sleeps', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();

    for (let i = 0; i < 15; i++) {
      const p = cancellableSleep(10, controller.signal);
      await vi.advanceTimersByTimeAsync(10);
      await p;
    }

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects immediately on mid-sleep abort with zero leaked listeners or timers', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();

    const p = cancellableSleep(5_000, controller.signal);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();

    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects immediately on pre-aborted signal with zero timers', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();

    await expect(cancellableSleep(100, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves immediately for ms === 0 with zero timers and zero listeners', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();

    await expect(cancellableSleep(0, controller.signal)).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('rejects out-of-range durations with RangeError and zero timers or listeners', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const invalidValues = [-1, Number.NaN, Number.POSITIVE_INFINITY, MAX_SLEEP_MS + 1];

    for (const ms of invalidValues) {
      await expect(cancellableSleep(ms, controller.signal)).rejects.toThrow(RangeError);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    }
  });
});

describe('writeFileAtomic', () => {
  it('recovers from transient EBUSY/EPERM rename errors via injected renameFn and sleepFn', async () => {
    const dir = await makeTempDir('rpgm-atomic-retry-');
    const target = path.join(dir, 'System.json');
    let attempts = 0;
    const sleepCalls: number[] = [];

    await writeFileAtomic(target, '{"ok":true}', {
      maxRenameAttempts: 5,
      retryDelayMs: 10,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      renameFn: async (oldPath, newPath) => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        }
        if (attempts === 2) {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
        await fs.rename(oldPath, newPath);
      },
    });

    expect(attempts).toBe(3);
    expect(sleepCalls).toEqual([10, 20]);
    expect(await fs.readFile(target, 'utf8')).toBe('{"ok":true}');
    const remaining = await fs.readdir(dir);
    expect(remaining).toEqual(['System.json']);
  });

  it('cleans up unique .tmp files on rename failure and rejects pre-aborted signals without creating .tmp', async () => {
    const dir = await makeTempDir('rpgm-atomic-cleanup-');
    const target = path.join(dir, 'System.json');

    // Pre-aborted signal creates zero files
    const abortedController = new AbortController();
    abortedController.abort();
    await expect(
      writeFileAtomic(target, '{}', { signal: abortedController.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.readdir(dir)).toEqual([]);

    // Non-retryable rename failure cleans up .tmp file
    await expect(
      writeFileAtomic(target, '{}', {
        renameFn: async () => {
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
        },
      })
    ).rejects.toThrow(/ENOSPC/);
    expect(await fs.readdir(dir)).toEqual([]);

    // Mid-retry AbortSignal cleans up .tmp file
    const midController = new AbortController();
    await expect(
      writeFileAtomic(target, '{}', {
        signal: midController.signal,
        sleepFn: async () => {
          midController.abort();
          throw new DOMException('Aborted', 'AbortError');
        },
        renameFn: async () => {
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        },
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
