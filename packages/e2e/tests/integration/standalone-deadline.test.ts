import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Engine } from '@e2e-dev/core/engine';
import { resolveProjectConfig } from '../../src/config/project.ts';
import { localArtifacts } from '@e2e-dev/core/lib/run/artifacts';
import { launchSession, type SessionOutputOptions } from '@e2e-dev/core/lib/run/automation-session';
import { startHost, type StandaloneHost } from '@e2e-dev/core/lib/run/standalone';
import { createFakeEngine } from '../helpers/fake-engine.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('standalone session deadline', { timeout: 30_000 }, () => {
  const output = ({ id }: SessionOutputOptions) => localArtifacts(path.join(dir, id), id);
  let dir = '';
  let workers: StandaloneHost[] = [];

  beforeEach(() => {
    mkdirSync(PROJECTS, { recursive: true });
    dir = mkdtempSync(path.join(PROJECTS, 'deadline-'));
    workers = [];
  });

  afterEach(async () => {
    for (const opened of workers) await opened.close();
  });

  async function openOn(engine: Engine): Promise<StandaloneHost> {
    const config = resolveProjectConfig({ targets: [{ name: 'fake', engine }], actionTimeout: 30_000 }, { projectRoot: dir, env: {} });
    const opened = await startHost({ config, target: config.targets[0]!, headed: false, signal: new AbortController().signal });
    workers.push(opened);
    return opened;
  }

  it('cuts an operation the engine never finishes when its timer fires, then opens the next session', async () => {
    const fake = createFakeEngine({ perform: () => new Promise<never>(() => undefined) });
    const opened = await openOn(fake.engine);
    const attempt = await launchSession(opened, { output, signal: new AbortController().signal, timeoutMs: 100 });
    const started = Date.now();
    await expect(attempt.client.screen.getByRole('button', 'Submit').click()).rejects.toMatchObject({ code: 'TEST_TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(attempt.signal.aborted).toBe(true);
    expect(await attempt.close()).toContainEqual(expect.objectContaining({ code: 'TEST_TIMEOUT', message: 'session timed out after 100 ms' }));
    const next = await launchSession(opened, { output, signal: new AbortController().signal, timeoutMs: 5_000 });
    expect(await next.close()).toEqual([]);
  });

  it('times out a session closed past its deadline before its timer ran', async () => {
    const fake = createFakeEngine();
    const opened = await openOn(fake.engine);
    const attempt = await launchSession(opened, { output, signal: new AbortController().signal, timeoutMs: 20 });
    const busyUntil = Date.now() + 60;
    while (Date.now() < busyUntil) { }
    expect(attempt.signal.aborted).toBe(false);
    expect(await attempt.close()).toEqual([expect.objectContaining({ code: 'TEST_TIMEOUT', message: 'session timed out after 20 ms' })]);
  });

  it('ends a session closed within its deadline with no failure', async () => {
    const fake = createFakeEngine();
    const opened = await openOn(fake.engine);
    const attempt = await launchSession(opened, { output, signal: new AbortController().signal, timeoutMs: 5_000 });
    expect(await attempt.close()).toEqual([]);
    expect(attempt.signal.aborted).toBe(true);
  });
});
