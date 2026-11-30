import type { OperationContext } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import type { AppDownload } from '../../src/app-process.ts';
import { resolveOptions } from '../../src/options.ts';
import { ElectronSurface } from '../../src/surface.ts';

/** A surface mid-attempt whose app lists its downloads through `downloads`. */
function surfaceWith(downloads: () => Promise<readonly AppDownload[]>): ElectronSurface {
  const surface = new ElectronSurface(resolveOptions({}));
  Object.assign(surface, { attempt: { artifactsDir: '/nonexistent' } });
  Object.assign(Reflect.get(surface, 'app') as object, { downloads });
  return surface;
}

const operation = (timeoutMs: number): OperationContext => ({ signal: new AbortController().signal, timeoutMs, runId: 'run', attemptId: 'attempt', origin: 'test' }) as OperationContext;

describe('electron.waitForDownload with no download', () => {
  it('times out as no download, not as an app that did not answer, when the app answers each read in a few milliseconds', async () => {
    // The last read starts at the deadline, with a millisecond to answer in: fewer than this app takes.
    const surface = surfaceWith(() => new Promise((resolve) => setTimeout(() => resolve([]), 5)));
    await expect(surface.waitForDownload(() => Promise.resolve(), operation(300))).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/^no download finished within 300ms; the trigger resolved after \d+ms$/),
    });
  });

  it('says the app did not answer when a read with time left gets no answer', async () => {
    let reads = 0;
    // The first read answers; every later one hangs, as a main process stuck in a loop does.
    const surface = surfaceWith(() => (reads++ === 0 ? Promise.resolve([]) : new Promise(() => undefined)));
    await expect(surface.waitForDownload(() => Promise.resolve(), operation(300))).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: 'no download finished within 300ms: the app\'s main process did not answer',
    });
  });
});
