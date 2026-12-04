import type { ChildProcess } from 'node:child_process';
import * as childProcess from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { launchBrowser } from '../../src/launch/launch.ts';

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-launch-cancel-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('a launch whose signal has already aborted', () => {
  it('fails with CANCELLED and leaves no rejection unobserved when the browser it started is killed', async () => {
    const executable = path.join(root, 'firefox');
    writeFileSync(executable, '#!/bin/sh\nexec sleep 30\n');
    chmodSync(executable, 0o755);
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      const controller = new AbortController();
      controller.abort();
      await expect(
        launchBrowser({ browser: 'firefox', executable, headed: false, args: [], env: { PATH: process.env.PATH }, timeoutMs: 10_000, signal: controller.signal }),
      ).rejects.toMatchObject({ code: 'CANCELLED' });
      const child = vi.mocked(childProcess.spawn).mock.results.at(-1)?.value as ChildProcess;
      if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once('exit', resolve));
      await nextTurn();
      await nextTurn();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
    }
  });
});
