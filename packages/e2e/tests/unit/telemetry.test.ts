import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { runsFromCheckout } from '../../src/telemetry/checkout.ts';
import { EVENT_CLI_SESSION, EVENT_RUN_COMPLETED, runCompletedEvent, type RunContext } from '../../src/telemetry/events.ts';
import { POSTHOG_HOST, POSTHOG_PROJECT_KEY } from '../../src/telemetry/posthog.ts';
import { collectEnvironment, fleetName, statedIdentity } from '../../src/telemetry/environment.ts';
import { preferencesPath, TelemetryStore } from '../../src/telemetry/store.ts';
import { NOTICE_VERSION, Telemetry, type TelemetryOptions } from '../../src/telemetry/telemetry.ts';
import { initRepo } from '../helpers/git-repo.ts';
import { sampleReport } from '../helpers/sample-report.ts';

const temporaries: string[] = [];
const RUN: RunContext = { command: 'run', flags: [], config: undefined };

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-telemetry-'));
  temporaries.push(dir);
  return dir;
}

function unwritableDir(): string {
  const blocker = path.join(tempDir(), 'blocker');
  writeFileSync(blocker, '');
  return path.join(blocker, 'e2e');
}

afterEach(() => {
  for (const dir of temporaries.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface SentBatch {
  readonly url: string;
  readonly body: {
    readonly api_key: string;
    readonly batch: readonly {
      readonly event: string;
      readonly timestamp: string;
      readonly properties: Record<string, unknown>;
    }[];
  };
}

function recordingFetch(status = 200): { calls: SentBatch[]; fetch: typeof fetch } {
  const calls: SentBatch[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.signal?.aborted) throw init.signal.reason;
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as SentBatch['body'] });
    return new Response(null, { status });
  }) as typeof fetch;
  return { calls, fetch: impl };
}

function create(overrides: Partial<TelemetryOptions> = {}) {
  const output: string[] = [];
  const sent = recordingFetch();
  const configDir = overrides.configDir ?? tempDir();
  const telemetry = new Telemetry({
    version: '1.2.3',
    env: {},
    cwd: tempDir(),
    configDir,
    fetch: sent.fetch,
    write: (text) => void output.push(text),
    ...overrides,
  });
  return { telemetry, output, sent, configDir };
}

describe('Telemetry', () => {
  it('is off in a source checkout of the repository: no notice, no events, and the reason names it', async () => {
    const { telemetry, output, sent } = create({ checkout: true });
    expect(telemetry.enabled).toBe(false);
    expect(telemetry.disabledBy).toBe('checkout');
    telemetry.notice();
    telemetry.session('run');
    telemetry.endSession(0);
    await telemetry.flush();
    expect(output).toEqual([]);
    expect(sent.calls).toEqual([]);
  });

  it('is on by default, prints the notice once as the first batch goes, and sends it with identity and environment', async () => {
    const cwd = tempDir();
    initRepo(cwd);
    const { telemetry, output, sent, configDir } = create({ cwd });
    expect(telemetry.enabled).toBe(true);
    expect(telemetry.disabledBy).toBeUndefined();

    telemetry.notice();
    telemetry.notice();
    expect(output).toEqual([]);
    telemetry.session('run', ['--headed']);
    await telemetry.flush();
    expect(output).toHaveLength(1);
    expect(output[0]).toContain('e2e collects anonymous usage telemetry');
    expect(output[0]).toContain('e2e telemetry disable');
    expect(output[0]).toContain('E2E_TELEMETRY_DISABLED=1');
    expect(output[0]).toContain('/telemetry');
    expect(TelemetryStore.open(configDir)!.wasNotified(NOTICE_VERSION)).toBe(true);

    expect(sent.calls).toHaveLength(1);
    const [call] = sent.calls;
    expect(call!.url).toBe(`${POSTHOG_HOST}/batch/`);
    expect(call!.body.api_key).toBe(POSTHOG_PROJECT_KEY);
    expect(call!.body.batch).toHaveLength(1);
    const [item] = call!.body.batch;
    expect(item!.event).toBe(EVENT_CLI_SESSION);
    expect(Date.parse(item!.timestamp)).not.toBeNaN();
    const { properties } = item!;
    expect(properties['command']).toBe('run');
    expect(properties['flags']).toEqual(['--headed']);
    expect(properties['distinct_id']).toBe(TelemetryStore.open(configDir)!.anonymousId);
    expect(properties['session_id']).toBe(telemetry.sessionId);
    expect(properties['project_id']).toMatch(/^[a-f0-9]{64}$/u);
    expect(properties['project_id_source']).toBe('root-commit');
    expect(properties['$lib_version']).toBe('1.2.3');
    expect(properties['$process_person_profile']).toBe(false);
    expect(properties['$geoip_disable']).toBe(true);
    expect(properties['ci']).toBe(false);
  });

  it('tells a returning machine from a first run and counts the days since', async () => {
    const configDir = tempDir();
    const first = create({ configDir });
    first.telemetry.session('list', []);
    await first.telemetry.flush();
    expect(first.sent.calls[0]!.body.batch[0]!.properties).toMatchObject({ first_run: true, days_since_first_run: 0 });

    const file = preferencesPath(configDir);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...saved, createdAt: new Date(Date.now() - 3.5 * 86_400_000).toISOString() }));
    const later = create({ configDir });
    later.telemetry.session('list', []);
    await later.telemetry.flush();
    const { properties } = later.sent.calls[0]!.body.batch[0]!;
    expect(properties['first_run']).toBe(false);
    expect(properties['days_since_first_run']).toBe(3);
    expect(properties['distinct_id']).toBe(saved['anonymousId']);
  });

  it('batches every event of an invocation into one request and then has nothing left', async () => {
    const { telemetry, sent } = create();
    telemetry.session('run', []);
    telemetry.record(runCompletedEvent(sampleReport(), RUN));
    await telemetry.flush();
    expect(sent.calls).toHaveLength(1);
    expect(sent.calls[0]!.body.batch.map((item) => item.event)).toEqual([EVENT_CLI_SESSION, EVENT_RUN_COMPLETED]);
    expect(sent.calls[0]!.body.batch[1]!.timestamp).toBe('2026-09-08T10:00:05.000Z');

    await telemetry.flush();
    expect(sent.calls).toHaveLength(1);
  });

  it('sends what a long-lived command queued before it ends, and leaves the session event to the flush', async () => {
    const { telemetry, sent } = create();
    telemetry.session('mcp', []);
    telemetry.record(runCompletedEvent(sampleReport(), RUN));
    const sending = telemetry.sendQueued();
    telemetry.endSession(0);
    await telemetry.flush();
    await sending;
    expect(sent.calls.map((call) => call.body.batch.map((item) => item.event))).toEqual([[EVENT_RUN_COMPLETED], [EVENT_CLI_SESSION]]);
    expect(sent.calls[0]!.body.batch[0]!.properties['session_id']).toBe(sent.calls[1]!.body.batch[0]!.properties['session_id']);
  });

  it('stops sending what a long-lived command queues once another process saved an opt-out', async () => {
    const configDir = tempDir();
    const running = create({ configDir });
    running.telemetry.session('mcp', []);
    running.telemetry.record(runCompletedEvent(sampleReport(), RUN));
    await running.telemetry.sendQueued();
    create({ configDir }).telemetry.setEnabled(false);
    running.telemetry.record(runCompletedEvent(sampleReport(), RUN));
    await running.telemetry.sendQueued();
    await running.telemetry.flush();
    expect(running.sent.calls).toHaveLength(1);
  });

  it('sends the session first, named as the CLI last named it', async () => {
    const { telemetry, sent } = create();
    telemetry.record(runCompletedEvent(sampleReport(), RUN));
    telemetry.session('run');
    telemetry.session('run', ['--tag']);
    await telemetry.flush();
    const batch = sent.calls[0]!.body.batch;
    expect(batch.map((item) => item.event)).toEqual([EVENT_CLI_SESSION, EVENT_RUN_COMPLETED]);
    expect(batch[0]!.properties['flags']).toEqual(['--tag']);
    expect(batch[0]!.properties).not.toHaveProperty('exit_code');
  });

  it('stamps how the invocation ended on the session event alone', async () => {
    const { telemetry, sent } = create();
    telemetry.session('run');
    telemetry.record(runCompletedEvent(sampleReport(), RUN));
    telemetry.endSession(0);
    await telemetry.flush();
    const [session, run] = sent.calls[0]!.body.batch;
    expect(session!.properties['exit_code']).toBe(0);
    expect(session!.properties['error_code']).toBeNull();
    expect(session!.properties['duration_ms']).toBeGreaterThanOrEqual(0);
    expect(run!.properties['exit_code']).toBe(1);
    expect(run!.properties).not.toHaveProperty('error_code');
  });

  it('names the first failure as the one that ended the command, folded like every code', async () => {
    const { telemetry, sent } = create();
    telemetry.session('run');
    telemetry.failSession('CONFIG_NOT_FOUND');
    telemetry.failSession('INVALID_CONFIG');
    telemetry.endSession(2);
    await telemetry.flush();
    expect(sent.calls[0]!.body.batch[0]!.properties['error_code']).toBe('CONFIG_NOT_FOUND');

    const folded = create();
    folded.telemetry.session('run');
    folded.telemetry.failSession('not-a-runner-code');
    folded.telemetry.endSession(1);
    await folded.telemetry.flush();
    expect(folded.sent.calls[0]!.body.batch[0]!.properties['error_code']).toBe('OTHER');
  });

  it('sends nothing for an invocation that never reached a command, or whose session the CLI discarded', async () => {
    const { telemetry, sent } = create();
    telemetry.endSession(2);
    await telemetry.flush();

    const discarded = create();
    discarded.telemetry.session('run');
    discarded.telemetry.discardSession();
    discarded.telemetry.endSession(0);
    await discarded.telemetry.flush();
    expect([...sent.calls, ...discarded.sent.calls]).toEqual([]);
  });

  it.each([
    ['E2E_TELEMETRY_DISABLED', { E2E_TELEMETRY_DISABLED: '1' }],
    ['DO_NOT_TRACK', { DO_NOT_TRACK: 'true' }],
  ] as const)('sends nothing and prints no notice when %s is set', async (reason, env) => {
    const { telemetry, output, sent } = create({ env });
    expect(telemetry.disabledBy).toBe(reason);
    expect(telemetry.enabled).toBe(false);
    telemetry.notice();
    telemetry.session('run', []);
    await telemetry.flush();
    expect(output).toEqual([]);
    expect(sent.calls).toEqual([]);
  });

  it('reads a variable set to 0 or false as unset', () => {
    expect(create({ env: { E2E_TELEMETRY_DISABLED: '0' } }).telemetry.enabled).toBe(true);
    expect(create({ env: { DO_NOT_TRACK: 'false' } }).telemetry.enabled).toBe(true);
    expect(create({ env: { E2E_TELEMETRY_DISABLED: ' ' } }).telemetry.enabled).toBe(true);
  });

  it('honors a saved opt-out across instances and lets the user opt back in', async () => {
    const configDir = tempDir();
    const first = create({ configDir });
    expect(first.telemetry.setEnabled(false)).toBe(preferencesPath(configDir));
    expect(first.telemetry.disabledBy).toBe('preference');

    const second = create({ configDir });
    expect(second.telemetry.disabledBy).toBe('preference');
    second.telemetry.notice();
    second.telemetry.session('run', []);
    await second.telemetry.flush();
    expect(second.output).toEqual([]);
    expect(second.sent.calls).toEqual([]);

    expect(second.telemetry.setEnabled(true)).toBe(preferencesPath(configDir));
    expect(second.telemetry.disabledBy).toBeUndefined();
  });

  it('keeps an opt-out another process saved before the notice was due, and prints no notice', async () => {
    const configDir = tempDir();
    const running = create({ configDir });
    running.telemetry.notice();
    running.telemetry.session('run', []);
    expect(create({ configDir }).telemetry.setEnabled(false)).toBe(preferencesPath(configDir));
    running.telemetry.applyConfig({ telemetry: true });
    await running.telemetry.flush();
    expect(running.output).toEqual([]);
    expect(running.sent.calls).toEqual([]);
    expect(JSON.parse(readFileSync(preferencesPath(configDir), 'utf8'))).toMatchObject({ enabled: false });
  });

  it('drops a batch when a config turns telemetry off while the project lookup runs', async () => {
    let lookedUp: (project: { readonly id: string; readonly source: 'root-commit' }) => void = () => undefined;
    const { telemetry, sent } = create({ projectId: () => new Promise((resolve) => (lookedUp = resolve)) });
    telemetry.session('run', []);
    const flushed = telemetry.flush();
    telemetry.applyConfig({ telemetry: false });
    lookedUp({ id: 'project', source: 'root-commit' });
    await flushed;
    expect(sent.calls).toEqual([]);
  });

  it('prints the notice as soon as a loaded config leaves telemetry on, before anything is sent', () => {
    const { telemetry, output, configDir } = create();
    telemetry.notice();
    telemetry.applyConfig(undefined);
    expect(output).toEqual([]);
    telemetry.applyConfig({ telemetry: true });
    expect(output).toHaveLength(1);
    expect(output[0]).toContain('e2e collects anonymous usage telemetry');
    expect(TelemetryStore.open(configDir)!.wasNotified(NOTICE_VERSION)).toBe(true);
  });

  it('prints no notice and records none when a loaded config turns telemetry off before the flush', async () => {
    const { telemetry, output, sent, configDir } = create();
    telemetry.notice();
    telemetry.session('run', []);
    telemetry.applyConfig({ telemetry: false });
    await telemetry.flush();
    expect(output).toEqual([]);
    expect(sent.calls).toEqual([]);
    expect(TelemetryStore.open(configDir)!.wasNotified(NOTICE_VERSION)).toBe(false);
  });

  it('drops what was queued once a loaded config says telemetry: false, in CI too', async () => {
    const { telemetry, sent } = create({ env: { CI: 'true', GITHUB_ACTIONS: 'true' } });
    telemetry.session('run', []);
    telemetry.record({ name: 'e2e_run_completed', properties: {} });
    telemetry.applyConfig(undefined);
    telemetry.applyConfig({ telemetry: true });
    expect(telemetry.disabledBy).toBeUndefined();
    telemetry.applyConfig({ telemetry: false });
    expect(telemetry.disabledBy).toBe('config');
    telemetry.applyConfig({ telemetry: true });
    expect(telemetry.disabledBy).toBe('config');
    await telemetry.flush();
    expect(sent.calls).toEqual([]);
  });

  it('treats an unwritable preferences directory as off', async () => {
    const { telemetry, output, sent } = create({ configDir: unwritableDir() });
    expect(telemetry.disabledBy).toBe('store');
    expect(telemetry.setEnabled(true)).toBeUndefined();
    telemetry.notice();
    telemetry.session('run', []);
    await telemetry.flush();
    expect(output).toEqual([]);
    expect(sent.calls).toEqual([]);
  });

  it('attributes CI runs to the vendor, writes no preferences, and prints no notice', async () => {
    const { telemetry, output, sent, configDir } = create({ env: { CI: 'true', GITHUB_ACTIONS: 'true' } });
    telemetry.notice();
    telemetry.session('run', ['--reporter']);
    await telemetry.flush();
    expect(output).toEqual([]);
    expect(existsSync(preferencesPath(configDir))).toBe(false);
    const { properties } = sent.calls[0]!.body.batch[0]!;
    expect(properties['distinct_id']).toBe('ci:github-actions');
    expect(properties['ci']).toBe(true);
    expect(properties['ci_name']).toBe('github-actions');
    expect(properties['project_id']).toBeNull();
    expect(properties['project_id_source']).toBeNull();

    const withRepo = create({ env: { CI: 'true', GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/app' } });
    withRepo.telemetry.session('run', []);
    await withRepo.telemetry.flush();
    expect(withRepo.sent.calls[0]!.body.batch[0]!.properties['project_id']).toMatch(/^[a-f0-9]{64}$/u);
    expect(withRepo.sent.calls[0]!.body.batch[0]!.properties['project_id_source']).toBe('ci-env');
  });

  it('attributes a coding agent shell that sets CI without a vendor to the machine', async () => {
    const { telemetry, sent, configDir } = create({ env: { CI: '1', CLAUDECODE: '1' } });
    telemetry.session('run', []);
    await telemetry.flush();
    const saved = JSON.parse(readFileSync(preferencesPath(configDir), 'utf8')) as { anonymousId: string };
    const { properties } = sent.calls[0]!.body.batch[0]!;
    expect(properties['distinct_id']).toBe(saved.anonymousId);
    expect(properties['ci']).toBe(true);
    expect(properties['ci_name']).toBe('unknown');
    expect(properties['coding_agent']).toBe('claude-code');
  });

  it('attributes a fleet to its name, writes no preferences, and prints no notice', async () => {
    const { telemetry, output, sent, configDir } = create({ env: { E2E_TELEMETRY_FLEET: 'acme-cloud' } });
    expect(telemetry.enabled).toBe(true);
    telemetry.notice();
    telemetry.session('run', ['--reporter']);
    await telemetry.flush();
    expect(output).toEqual([]);
    expect(existsSync(preferencesPath(configDir))).toBe(false);
    const { properties } = sent.calls[0]!.body.batch[0]!;
    expect(properties['distinct_id']).toBe('fleet:acme-cloud');
    expect(properties['fleet']).toBe('acme-cloud');
    expect(properties['ci']).toBe(false);
    expect(properties['first_run']).toBeNull();
    expect(properties['days_since_first_run']).toBeNull();
    expect(properties['project_id']).toBeNull();
  });

  it('reads the fleet name as a plain token and a blank variable as unset', () => {
    expect(fleetName({ E2E_TELEMETRY_FLEET: ' ' })).toBeNull();
    expect(fleetName({ E2E_TELEMETRY_FLEET: 'Cloud_Sandbox.v2' })).toBe('Cloud_Sandbox.v2');
    expect(statedIdentity({ E2E_TELEMETRY_FLEET: 'runner-7.internal.acme.example/eu', CI: '1', GITHUB_ACTIONS: '1' })).toBe('fleet:other');
    expect(statedIdentity({ CI: '1' })).toBe('ci:unknown');
    expect(statedIdentity({ CI: 'true', EAS_BUILD: 'true' })).toBe('ci:eas');
    expect(statedIdentity({ CI: '1', CLAUDECODE: '1' })).toBeUndefined();
    expect(statedIdentity({ CI: '1', CLAUDECODE: '1', GITHUB_ACTIONS: 'true' })).toBe('ci:github-actions');
    expect(statedIdentity({ GITHUB_ACTIONS: 'true' })).toBeUndefined();
  });

  it('still honors an opt-out inside a fleet', async () => {
    const { telemetry, sent } = create({ env: { E2E_TELEMETRY_FLEET: 'acme', E2E_TELEMETRY_DISABLED: '1' } });
    expect(telemetry.disabledBy).toBe('E2E_TELEMETRY_DISABLED');
    telemetry.session('run', []);
    await telemetry.flush();
    expect(sent.calls).toEqual([]);
  });

  it('names the sandbox the kernel announces and the runtime the CLI runs under', () => {
    const cwd = tempDir();
    const sandboxed = collectEnvironment({
      env: {},
      cwd,
      version: '1.2.3',
      host: { release: '6.18.36-cloudflare-firecracker-2026.6.17', versions: { ...process.versions, bun: '1.3.9', node: '24.20.0' } },
    });
    expect(sandboxed).toMatchObject({ sandbox: 'firecracker', runtime: 'bun', runtime_version: '1.3.9', node_version: '24.20.0' });
    expect(collectEnvironment({ env: {}, cwd, version: '1.2.3', host: { release: '25.6.0', versions: process.versions } }).sandbox).toBeNull();
  });

  it('prints every event under E2E_TELEMETRY_DEBUG and sends nothing', async () => {
    const { telemetry, output, sent } = create({ env: { E2E_TELEMETRY_DEBUG: '1' } });
    expect(telemetry.debug).toBe(true);
    telemetry.session('cache ls', []);
    await telemetry.flush();
    expect(sent.calls).toEqual([]);
    const lines = output.filter((text) => text.startsWith('[telemetry] '));
    expect(lines).toHaveLength(1);
    const printed = JSON.parse(lines[0]!.slice('[telemetry] '.length)) as { event: string; properties: Record<string, unknown> };
    expect(printed.event).toBe(EVENT_CLI_SESSION);
    expect(printed.properties['command']).toBe('cache ls');
  });

  it('gives up at the flush deadline and swallows transport failures', async () => {
    const hanging = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
          return;
        }
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const slow = create({ fetch: hanging });
    slow.telemetry.session('run', []);
    const started = Date.now();
    await slow.telemetry.flush(50);
    expect(Date.now() - started).toBeLessThan(1_500);

    const throwing = create({
      fetch: (() => {
        throw new Error('offline');
      }) as typeof fetch,
    });
    throwing.telemetry.session('run', []);
    await expect(throwing.telemetry.flush()).resolves.toBeUndefined();

    const rejected = recordingFetch(500);
    const refused = create({ fetch: rejected.fetch });
    refused.telemetry.session('run', []);
    await expect(refused.telemetry.flush()).resolves.toBeUndefined();
    expect(rejected.calls).toHaveLength(1);
  });

  it('holds the project lookup to the same deadline as the request', async () => {
    const stuck = create({ projectId: () => new Promise<undefined>(() => undefined) });
    stuck.telemetry.session('run', []);
    const started = Date.now();
    await stuck.telemetry.flush(50);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(stuck.sent.calls).toEqual([]);

    const prompt = create({ projectId: async () => ({ id: 'f'.repeat(64), source: 'root-commit' }) });
    prompt.telemetry.session('run', []);
    await prompt.telemetry.flush();
    expect(prompt.sent.calls[0]!.body.batch[0]!.properties['project_id']).toBe('f'.repeat(64));
    expect(prompt.sent.calls[0]!.body.batch[0]!.properties['project_id_source']).toBe('root-commit');
  });

  it('defers project lookup until a batch is actually sent', async () => {
    let lookups = 0;
    const projectId = async () => {
      lookups += 1;
      return { id: 'a'.repeat(64), source: 'root-commit' as const };
    };
    const disabled = create({ projectId });
    disabled.telemetry.session('run', []);
    disabled.telemetry.record(runCompletedEvent(sampleReport(), RUN));
    disabled.telemetry.applyConfig({ telemetry: false });
    await disabled.telemetry.flush();

    const discarded = create({ projectId });
    discarded.telemetry.session('run', []);
    discarded.telemetry.discardSession();
    await discarded.telemetry.flush();
    expect(lookups).toBe(0);
  });

  it('dispatches batches in a detached background process without blocking flush and resolves git project_id out of band', async () => {
    const cwd = tempDir();
    const root = initRepo(cwd);
    const configDir = tempDir();
    const output: string[] = [];

    let responded = false;
    let releaseResponse: () => void = () => undefined;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    let resolveReceived: (body: SentBatch['body']) => void = () => undefined;
    const received = new Promise<SentBatch['body']>((resolve) => {
      resolveReceived = resolve;
    });

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => void chunks.push(chunk));
      req.on('end', () => {
        resolveReceived(JSON.parse(Buffer.concat(chunks).toString('utf8')) as SentBatch['body']);
        void responseGate.then(() => {
          responded = true;
          res.writeHead(200);
          res.end();
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(async () => {
      releaseResponse();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { port } = server.address() as AddressInfo;

    const telemetry = new Telemetry({
      version: '1.2.3',
      env: {},
      cwd,
      configDir,
      write: (text) => void output.push(text),
      endpoint: `http://127.0.0.1:${port}/batch/`,
    });
    telemetry.notice();
    telemetry.session('run', ['--headed']);
    telemetry.endSession(0);

    await telemetry.flush(60_000);
    expect(responded).toBe(false);
    expect(output).toHaveLength(1);
    expect(output[0]).toContain('e2e collects anonymous usage telemetry');

    const body = await received;
    releaseResponse();
    expect(body.api_key).toBe(POSTHOG_PROJECT_KEY);
    expect(body.batch).toHaveLength(1);
    const [item] = body.batch;
    expect(item!.event).toBe(EVENT_CLI_SESSION);
    expect(item!.properties).toMatchObject({
      command: 'run',
      flags: ['--headed'],
      exit_code: 0,
      session_id: telemetry.sessionId,
      distinct_id: TelemetryStore.open(configDir)!.anonymousId,
      project_id: sha256Hex(`git\n${root}`),
      project_id_source: 'root-commit',
    });
  });
});

describe('runsFromCheckout', () => {
  it('is true only where the CLI source sits beside the build: this repository, not an install or an unpacked package', () => {
    expect(runsFromCheckout(new URL('../../dist/cli/index.js', import.meta.url).href)).toBe(true);
    expect(runsFromCheckout(new URL('../../src/cli/index.ts', import.meta.url).href)).toBe(true);
    const root = tempDir();
    for (const packageDir of ['node_modules/e2e', 'node_modules/.pnpm/e2e@0.15.0/node_modules/e2e', 'opt/e2e']) {
      const dist = path.join(root, packageDir, 'dist', 'cli');
      mkdirSync(dist, { recursive: true });
      writeFileSync(path.join(dist, 'index.js'), '', 'utf8');
      expect(runsFromCheckout(pathToFileURL(path.join(dist, 'index.js')).href)).toBe(false);
    }
    mkdirSync(path.join(root, 'opt', 'e2e', 'src', 'cli'), { recursive: true });
    writeFileSync(path.join(root, 'opt', 'e2e', 'src', 'cli', 'index.ts'), '', 'utf8');
    expect(runsFromCheckout(pathToFileURL(path.join(root, 'opt', 'e2e', 'dist', 'cli', 'index.js')).href)).toBe(true);
  });
});
