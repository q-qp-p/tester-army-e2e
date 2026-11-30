import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  installedPackage: vi.fn<(entry: string) => { name: string; version: string; directory: string; manifest: unknown }>(() => {
    throw new Error('agent-device resolved while importing the provider');
  }),
}));

vi.mock('../../src/lease/package.ts', async (original) => ({
  ...(await original<typeof import('../../src/lease/package.ts')>()),
  installedPackage: mocks.installedPackage,
}));

it('reports the resolved agent-device version when it differs from the declared dependency', async () => {
  const { harness, PROJECT_ROOT } = await import('../helpers/harness.ts');
  expect(mocks.installedPackage).not.toHaveBeenCalled();

  const declared = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> }).dependencies['agent-device'];
  const resolved = '99.0.0-resolved';
  expect(resolved).not.toBe(declared);
  mocks.installedPackage.mockReturnValue({ name: 'agent-device', version: resolved, directory: '/resolved/agent-device', manifest: {} });

  let requestedVersion: string | undefined;
  const h = harness({
    device: {
      name: 'versioned-cloud',
      async acquire(request) {
        requestedVersion = request.agentDeviceVersion;
        return { id: 'lease-0', daemon: { baseUrl: 'https://device.example' } };
      },
      async release() {},
    },
  });
  await h.prepare({
    runId: 'run-1',
    targetName: 'ios',
    projectRoot: PROJECT_ROOT,
    slots: 1,
    env: {},
    signal: new AbortController().signal,
    headed: false,
    log: () => undefined,
  });

  expect(requestedVersion).toBe(resolved);
  expect(mocks.installedPackage).toHaveBeenCalledExactlyOnceWith(import.meta.resolve('agent-device'));
});
