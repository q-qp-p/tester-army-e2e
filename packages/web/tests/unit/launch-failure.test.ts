import { ConfigurationError, EngineError } from '@e2e-dev/core/engine';
import { beforeEach, expect, it, vi } from 'vitest';
import type { WebOptions } from '../../src/options.ts';
import { startWorker } from '../helpers/harness.ts';

const acquire = vi.hoisted(() => vi.fn());
const browserLibraryGaps = vi.hoisted(() => vi.fn());
vi.mock('../../src/chromium/launch.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/chromium/launch.ts')>()),
  launchChromium: () => acquire(),
  connectChromium: () => acquire(),
}));
vi.mock('../../src/install.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/install.ts')>()),
  browserLibraryGaps,
}));

const LAUNCH_ERROR = 'Chromium exited before it answered (127)\nerror while loading shared libraries: libnss3.so';

async function initFailure(options: Omit<WebOptions, 'app'>, signal: AbortSignal = new AbortController().signal, headed = false): Promise<EngineError | ConfigurationError> {
  const failure: unknown = await startWorker(options, { signal, headed }).then(
    async ({ worker }) => {
      await worker.dispose({ signal: AbortSignal.timeout(1_000) });
      return undefined;
    },
    (cause: unknown) => cause,
  );
  if (!(failure instanceof EngineError || failure instanceof ConfigurationError)) throw new Error(`start did not fail with an engine error: ${String(failure)}`);
  return failure;
}

beforeEach(() => {
  acquire.mockReset();
  acquire.mockRejectedValue(new Error(LAUNCH_ERROR));
  browserLibraryGaps.mockReset();
  browserLibraryGaps.mockResolvedValue({ missing: [], outdated: [] });
});

it('names the missing libraries and the install that adds them, then the reason the launch gave', async () => {
  browserLibraryGaps.mockResolvedValue({ missing: ['libnss3.so', 'libgbm.so.1'], outdated: [] });
  const failure = await initFailure({});
  expect(failure.code).toBe('ENGINE_FAILURE');
  expect(failure).toMatchObject({ retryable: false });
  for (const part of ['libnss3.so', 'libgbm.so.1', 'npx @e2e-dev/web install chromium --with-deps', LAUNCH_ERROR]) {
    expect(failure.message).toContain(part);
  }
  expect(failure.cause).toMatchObject({ message: LAUNCH_ERROR });
});

it('fails as an unsupported host when its glibc is too old, without suggesting an install', async () => {
  browserLibraryGaps.mockResolvedValue({ missing: ['libnss3.so'], outdated: [{ library: 'glibc', needed: '2.39', present: '2.36' }] });
  const failure = await initFailure({});
  expect(failure).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', category: 'configuration' });
  for (const part of ['glibc 2.39 or newer (this system has glibc 2.36)', LAUNCH_ERROR]) expect(failure.message).toContain(part);
  expect(failure.message).not.toContain('--with-deps');
});

it('keeps the whole launch error when every library resolves', async () => {
  expect((await initFailure({})).message).toBe(`browser launch failed: ${LAUNCH_ERROR}`);
});

it('probes the build the failed launch used, bounded by the start signal', async () => {
  const controller = new AbortController();
  await initFailure({}, controller.signal, true);
  expect(browserLibraryGaps.mock.calls).toEqual([['chromium', process.env, true, { signal: controller.signal }]]);
});

it('does not probe this machine when the browser it could not reach runs elsewhere', async () => {
  browserLibraryGaps.mockResolvedValue({ missing: ['libnss3.so'], outdated: [] });
  const failure = await initFailure({ connect: { cdpEndpoint: () => 'http://127.0.0.1:9222' } });
  expect(failure.message).toBe(`browser connect failed: ${LAUNCH_ERROR}`);
  expect(browserLibraryGaps).not.toHaveBeenCalled();
});
