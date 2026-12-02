/**
 * The public `run()` honors `telemetry: false` in a config passed as a value,
 * which no file listener sees, also when the config fails to resolve and the
 * outcome carries no resolved config.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { EVENT_RUN_COMPLETED } from '../../src/telemetry/events.ts';

// The suite runs from the repository; telemetry is on only in an installed package.
vi.mock('../../src/telemetry/checkout.ts', () => ({ runsFromCheckout: () => false }));

const { runSuite } = await import('../../src/run/public-run.ts');

let dir: string;
let stderr: MockInstance<typeof process.stderr.write>;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-public-run-telemetry-'));
  vi.stubEnv('CI', undefined);
  vi.stubEnv('E2E_TELEMETRY_DISABLED', undefined);
  vi.stubEnv('DO_NOT_TRACK', undefined);
  vi.stubEnv('E2E_TELEMETRY_DEBUG', '1');
  vi.stubEnv('XDG_CONFIG_HOME', dir);
  vi.stubEnv('APPDATA', dir);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stderr.mockRestore();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const events = (): string[] =>
  stderr.mock.calls
    .map((call) => String(call[0]))
    .flatMap((text) => text.split('\n'))
    .filter((line) => line.startsWith('[telemetry] '))
    .map((line) => (JSON.parse(line.slice('[telemetry] '.length)) as { event: string }).event);

describe('public run telemetry', () => {
  it('sends nothing for a config value with telemetry: false that fails to resolve', async () => {
    expect((await runSuite({ cwd: dir, config: { telemetry: false, timeout: 0, targets: [] } })).exitCode).not.toBe(0);
    // The run after it sends, so once its event is out, the first run's send would have been too.
    await runSuite({ cwd: dir, config: { timeout: 0, targets: [] } });
    await vi.waitFor(() => expect(events()).toHaveLength(1));
    expect(events()).toEqual([EVENT_RUN_COMPLETED]);
  });
});
