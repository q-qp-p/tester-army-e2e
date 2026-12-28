import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { ManagedProcess, stopsSettled } from '../../src/run/managed-process.ts';
import { shareLaunchSecrets } from '@e2e-dev/core/lib/run/secrecy';
import type { SpawnedCommand } from '../../src/config/command.ts';
import { freePort } from '../helpers/free-port.ts';

describe('ManagedProcess', () => {
  it('does not report planned shutdown as an unexpected exit', async () => {
    const unexpectedExit = vi.fn();
    const port = await freePort();
    const app = new ManagedProcess('command', {
      executable: process.execPath,
      args: ['-e', `require('node:http').createServer((_request, response) => response.end('ready')).listen(${port}, '127.0.0.1');`],
      shutdownTimeout: 1_000,
    }, process.cwd(), `http://127.0.0.1:${port}/`, { unexpectedExit });
    try {
      await app.stop();
      await app.start();
      expect(await isReachable(`http://127.0.0.1:${port}/`)).toBe(true);
    } finally {
      await app.stop();
    }
    expect(unexpectedExit).not.toHaveBeenCalled();
  });

  it('releases the response body of a failed readiness probe and the one that succeeds', async () => {
    const cancelled: number[] = [];
    const response = (status: number) => new Response(new ReadableStream({
      cancel() { cancelled.push(status); },
    }), { status });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(200));
    const app = new ManagedProcess('command', {
      executable: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    }, process.cwd(), 'http://localhost/');
    try {
      await app.start();
      expect(cancelled).toEqual([503, 200]);
    } finally {
      fetch.mockRestore();
      await app.stop();
    }
  });

  it.each(['preflight', 'startup'] as const)('cancels an in-flight %s readiness probe', async (phase) => {
    let probing!: () => void;
    const probeStarted = new Promise<void>((resolve) => { probing = resolve; });
    let requests = 0;
    const server = http.createServer((_request, response) => {
      requests += 1;
      if (phase === 'startup' && requests === 1) response.writeHead(503).end();
      else probing();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-probe-'));
    const app = new ManagedProcess('command', {
      executable: process.execPath,
      log: 'server.log',
      args: ['-e', 'setInterval(() => {}, 1000)'],
      startupTimeout: 10_000,
      shutdownTimeout: 1_000,
    }, dir, `http://127.0.0.1:${address.port}/`);
    const controller = new AbortController();
    const pending = app.start(controller.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        probeStarted,
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`no ${phase} probe was issued`)), 2_000); }),
      ]);
      clearTimeout(timer);
      controller.abort();
      const completed = await Promise.race([
        pending.then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 500); }),
      ]);
      expect(completed).toBe(true);
      expect(fs.existsSync(path.join(dir, 'server.log'))).toBe(phase === 'startup');
    } finally {
      clearTimeout(timer);
      controller.abort();
      server.closeAllConnections();
      await pending;
      await app.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('stops waiting for readiness and takes the process down when the signal aborts', async () => {
    const app = new ManagedProcess(
      'command',
      {
        executable: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        startupTimeout: 10_000,
        shutdownTimeout: 2_000,
      },
      process.cwd(),
      'http://127.0.0.1:1/',
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const startedAt = Date.now();
    await app.start(controller.signal);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    await app.stop();
  }, 20_000);

  it('finishes stopping when startup is cancelled as a missing executable fails to spawn', async () => {
    const controller = new AbortController();
    const app = new ManagedProcess('command', { executable: 'no-such-executable' }, process.cwd(), 'http://127.0.0.1:1/', {
      get env() {
        queueMicrotask(() => controller.abort());
        return process.env;
      },
    });

    await expect(app.start(controller.signal)).resolves.toBeUndefined();
    await expect(stopsSettled()).resolves.toBeUndefined();
  }, 5_000);

  it.skipIf(process.platform === 'win32')('keeps stopsSettled pending until a stop force-kills a process that ignores SIGTERM at shutdownTimeout', async () => {
    const port = await freePort();
    const app = new ManagedProcess(
      'command',
      {
        executable: process.execPath,
        args: ['-e', `process.on('SIGTERM', () => {}); require('node:http').createServer((request, response) => response.end()).listen(${port}, '127.0.0.1');`],
        startupTimeout: 10_000,
        shutdownTimeout: 500,
      },
      process.cwd(),
      `http://127.0.0.1:${port}/`,
    );
    await app.start(new AbortController().signal);
    const stopped = app.stop();
    let settled = false;
    const settling = stopsSettled().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    await stopped;
    await settling;
    expect(settled).toBe(true);
  }, 20_000);

  it.skipIf(process.platform === 'win32')('waits for an in-flight stop when stop is called a second time concurrently', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-mp-stop-race-'));
    const stoppingFile = path.join(dir, 'stopping');
    const releaseFile = path.join(dir, 'release');
    const stoppedFile = path.join(dir, 'stopped');
    const port = await freePort();
    const app = new ManagedProcess(
      'command',
      {
        executable: process.execPath,
        args: ['-e', `
          const fs = require('node:fs');
          process.on('SIGTERM', () => {
            fs.writeFileSync(${JSON.stringify(stoppingFile)}, '1');
            const timer = setInterval(() => {
              if (!fs.existsSync(${JSON.stringify(releaseFile)})) return;
              clearInterval(timer);
              fs.writeFileSync(${JSON.stringify(stoppedFile)}, '1');
              process.exit(0);
            }, 10);
          });
          require('node:http').createServer((_request, response) => response.end()).listen(${port}, '127.0.0.1');
        `],
        startupTimeout: 10_000,
        shutdownTimeout: 10_000,
      },
      dir,
      `http://127.0.0.1:${port}/`,
    );
    try {
      await app.start(new AbortController().signal);
      const firstStop = app.stop();
      await expect.poll(() => fs.existsSync(stoppingFile), { timeout: 5_000 }).toBe(true);
      let secondReturned = false;
      const secondStop = app.stop().then(() => {
        secondReturned = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(secondReturned).toBe(false);
      expect(fs.existsSync(stoppedFile)).toBe(false);
      fs.writeFileSync(releaseFile, '1');
      await Promise.all([firstStop, secondStop]);
      expect(secondReturned).toBe(true);
      expect(fs.existsSync(stoppedFile)).toBe(true);
    } finally {
      fs.writeFileSync(releaseFile, '1');
      await app.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

async function runServer(dir: string, script: string, extra: Partial<SpawnedCommand>, env?: NodeJS.ProcessEnv): Promise<void> {
  const port = await freePort();
  const listen = `require('node:http').createServer((_req, res) => res.end()).listen(${port}, '127.0.0.1')`;
  const server = new ManagedProcess('command', {
    executable: process.execPath, args: ['-e', `${script}; ${listen}`], ...extra,
  }, dir, `http://127.0.0.1:${port}/`, env === undefined ? {} : { env });
  try {
    await server.start();
  } finally {
    await server.stop();
  }
}

describe('ManagedProcess log', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-process-log-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const step = (log: string) => runServer(dir, "console.log('to stdout'); console.error('to stderr')", { log });

  it('captures stdout and stderr into nested log directories and appends across runs', async () => {
    const log = path.join('.e2e', 'logs', 'nested', 'app.log');
    await step(log);
    await step(log);
    const lines = fs.readFileSync(path.join(dir, log), 'utf8').trim().split('\n');
    expect(lines.filter((line) => line === 'to stdout')).toHaveLength(2);
    expect(lines.filter((line) => line === 'to stderr')).toHaveLength(2);
  });

  it('fails with APP_UNREACHABLE when the log path cannot be opened', async () => {
    fs.mkdirSync(path.join(dir, 'app.log'));
    await expect(step('app.log')).rejects.toMatchObject({
      code: 'APP_UNREACHABLE', message: expect.stringContaining('could not open its log file'),
    });
  });
});

function printThen(lines: readonly string[], exitCode?: number): string {
  const print = `for (const line of ${JSON.stringify(lines)}) process.stdout.write(line + '\\n');`;
  return exitCode === undefined ? `${print} setInterval(() => {}, 1000);` : `${print} process.exit(${exitCode});`;
}

async function logged(file: string, text: string): Promise<void> {
  while (!(fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text))) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('ManagedProcess stall diagnostics', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-stall-'));
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const log = path.join('out', 'services.log');
  const unreachable = 'http://127.0.0.1:1/';
  const stalled = (script: string, extra: Partial<SpawnedCommand> = {}): SpawnedCommand => ({
    executable: process.execPath,
    args: ['-e', script],
    startupTimeout: 1_000,
    shutdownTimeout: 1_000,
    ...extra,
  });
  const failureOf = async (app: ManagedProcess, printed?: string, Failure: typeof InfrastructureError = InfrastructureError): Promise<InfrastructureError> => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pending = app.start().catch((error: unknown) => error);
    if (printed !== undefined) await logged(path.join(dir, log), printed);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    const failure = await pending;
    expect(failure).toBeInstanceOf(Failure);
    expect((failure as InfrastructureError).code).toBe('APP_UNREACHABLE');
    return failure as InfrastructureError;
  };

  it('ends a readiness timeout with the lines the process appended, controls stripped, earlier runs left out', async () => {
    fs.mkdirSync(path.join(dir, 'out'));
    fs.writeFileSync(path.join(dir, log), 'from an earlier run\n');
    const notices: string[] = [];
    const app = new ManagedProcess(
      'target "web" command',
      stalled(printThen(['booting', '\u001b[32mlistening soon\u001b[0m', '']), { log }),
      dir,
      unreachable,
      { notice: (message) => notices.push(message) },
    );
    const failure = await failureOf(app, 'listening soon');
    expect(notices).toEqual([]);
    expect(failure.message).toBe(
      `target "web" command was not reachable at http://127.0.0.1:1/ within 1000 ms\noutput in ${log} since target "web" command started:\n  booting\n  listening soon`,
    );
    await app.stop();
  });

  it('ends an early exit with the same tail', async () => {
    const app = new ManagedProcess(
      'target "web" command',
      stalled(printThen(['migrations pending', 'fatal: database "app" does not exist'], 1), { log }),
      dir,
      'http://127.0.0.1:1/',
    );
    const failure = (await app.start().catch((error: unknown) => error)) as InfrastructureError;
    expect(failure.code).toBe('APP_UNREACHABLE');
    expect(failure.message).toBe(
      `target "web" command exited with code 1 before becoming ready\noutput in ${log} since target "web" command started:\n  migrations pending\n  fatal: database "app" does not exist`,
    );
  });

  it('quotes the last 20 lines of a log longer than one read, colors and carriage returns stripped', async () => {
    const lines = Array.from({ length: 1_500 }, (_, i) => `line ${String(i + 1).padStart(4, '0')} ${'x'.repeat(60)}`);
    const script = [
      `for (let i = 1; i <= 1500; i++) process.stdout.write('\\u001b[31mline ' + String(i).padStart(4, '0') + ' ' + 'x'.repeat(60) + '\\u001b[0m\\r\\n');`,
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const app = new ManagedProcess('service "compose"', stalled(script, { log }), dir, unreachable);
    const failure = await failureOf(app, lines.at(-1));
    expect(failure.message.split('\n').slice(2)).toEqual(lines.slice(-20).map((line) => `  ${line}`));
  });

  it('quotes no more than 4096 characters of long lines, always whole ones, and cuts a longer last line', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `${i}${'y'.repeat(999)}`);
    const wide = new ManagedProcess('service "compose"', stalled(printThen(lines), { log }), dir, unreachable);
    expect((await failureOf(wide, lines.at(-1))).message.split('\n').slice(2)).toEqual(lines.slice(-4).map((line) => `  ${line}`));

    const single = new ManagedProcess('service "compose"', stalled(printThen(['z'.repeat(5_000)]), { log }), dir, unreachable);
    expect((await failureOf(single, 'z'.repeat(5_000))).message.split('\n').slice(2)).toEqual([`  ${'z'.repeat(4_095)}…`]);
  });

  it('redacts a secret the run registered, and leaves other environment values and the raw log as printed', async () => {
    const key = ['-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', '-----END PRIVATE KEY-----'].join('\n');
    const withdraw = shareLaunchSecrets(new Map([
      ['TOKEN', { name: 'TOKEN', purpose: 'generic-secret', value: 'token-value-0001' }],
      ['KEY', { name: 'KEY', purpose: 'generic-secret', value: key }],
    ]));
    try {
      const lines = [...key.split('\n'), 'token=\u001b[1mtoken-\u001b[0mvalue-0001 region=eu-west-1'];
      const app = new ManagedProcess('service "compose"', stalled(printThen(lines), { log, env: { REGION: 'eu-west-1' } }), dir, unreachable);
      const failure = await failureOf(app, 'eu-west-1');
      expect(failure.message.split('\n').slice(2)).toEqual(['  <secret:KEY>', '  token=<secret:TOKEN> region=eu-west-1']);
      expect(fs.readFileSync(path.join(dir, log), 'utf8')).toContain(key);
    } finally {
      withdraw();
    }
  });

  it('points at log when the command has none', async () => {
    const app = new ManagedProcess(
      'service "compose"',
      stalled(printThen(['lost without a log'])),
      dir,
      unreachable,
    );
    const failure = await failureOf(app);
    expect(failure.message).toBe(
      'service "compose" was not reachable at http://127.0.0.1:1/ within 1000 ms\nset log on this server() to keep its output',
    );
    expect(fs.existsSync(path.join(dir, 'out'))).toBe(false);
  });

  it('narrates once at half the budget while the wait goes on', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const notices: string[] = [];
    const app = new ManagedProcess(
      'service "compose"',
      stalled('setInterval(() => {}, 1000)', { startupTimeout: 10_000, log }),
      dir,
      unreachable,
      { notice: (message) => notices.push(message) },
    );
    const pending = app.start().catch((error: unknown) => error);
    await new Promise((resolve) => process.nextTick(resolve));
    await vi.advanceTimersByTimeAsync(4_900);
    expect(notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(notices).toEqual([`service "compose" is still starting after 5s: waiting for http://127.0.0.1:1/; log: ${log}`]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(notices).toHaveLength(1);
    vi.useRealTimers();
    const failure = await pending;
    expect((failure as InfrastructureError).code).toBe('APP_UNREACHABLE');
    expect((failure as InfrastructureError).message).toContain('was not reachable at http://127.0.0.1:1/ within 10000 ms');
  });
});

async function alreadyRunning(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_request, response) => {
    response.statusCode = 200;
    response.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function isReachable(url: string): Promise<boolean> {
  try {
    await fetch(url);
    return true;
  } catch {
    return false;
  }
}

describe('ManagedProcess reuseExisting', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-reuse-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const serverApp = (reuseExisting: boolean) => ({
    executable: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000);'],
    startupTimeout: 10_000,
    shutdownTimeout: 2_000,
    reuseExisting,
    log: 'server.log',
  });

  it('attaches to an app already answering at readyUrl: nothing spawns and stop leaves it running', async () => {
    const running = await alreadyRunning();
    const notices: string[] = [];
    try {
      const app = new ManagedProcess(
        'command',
        serverApp(true),
        dir,
        running.url,
        { ci: false, notice: (message) => notices.push(message) },
      );
      await expect(app.start()).resolves.toBe('reused');
      expect(fs.existsSync(path.join(dir, 'server.log'))).toBe(false);
      expect(notices).toEqual([`reusing the process already serving ${running.url}`]);
      await app.stop();
      expect(await isReachable(running.url)).toBe(true);
    } finally {
      await running.close();
    }
  });

  it.each([
    {
      name: 'ignores reuseExisting in CI',
      reuseExisting: true,
      ci: true,
      suffix: 'stop that process (reuseExisting is ignored in CI)',
      notices: ['warning: reuseExisting is ignored in CI, starting the server'],
    },
    {
      name: 'rejects an already-answering URL without reuseExisting',
      reuseExisting: false,
      ci: false,
      suffix: 'stop that process or set reuseExisting: true',
      notices: [],
    },
  ])('$name with APP_ALREADY_RUNNING and spawns nothing', async ({ reuseExisting, ci, suffix, notices: expectedNotices }) => {
    const running = await alreadyRunning();
    const notices: string[] = [];
    try {
      const app = new ManagedProcess(
        'command',
        serverApp(reuseExisting),
        dir,
        running.url,
        { ci, notice: (message, level) => notices.push(`${level}: ${message}`) },
      );
      const failure = await app.start().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(InfrastructureError);
      expect((failure as InfrastructureError).code).toBe('APP_ALREADY_RUNNING');
      expect((failure as InfrastructureError).message).toBe(
        `${running.url} already answered before command started; ${suffix}`,
      );
      expect(fs.existsSync(path.join(dir, 'server.log'))).toBe(false);
      expect(notices).toEqual(expectedNotices);
      await app.stop();
      expect(await isReachable(running.url)).toBe(true);
    } finally {
      await running.close();
    }
  });

  it('spends the preflight probe from startupTimeout: a slow answer past the budget is APP_UNREACHABLE on time', async () => {
    const server = http.createServer((_request, response) => {
      setTimeout(() => {
        response.statusCode = 200;
        response.end('late');
      }, 5_000);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    try {
      const app = new ManagedProcess(
        'command',
        { ...serverApp(true), startupTimeout: 300 },
        dir,
        `http://127.0.0.1:${address.port}/`,
        { ci: false },
      );
      const startedAt = Date.now();
      const failure = await app.start().catch((error: unknown) => error);
      const elapsed = Date.now() - startedAt;
      expect(failure).toBeInstanceOf(InfrastructureError);
      expect((failure as InfrastructureError).code).toBe('APP_UNREACHABLE');
      expect((failure as InfrastructureError).message).toContain('within 300 ms');
      expect(elapsed).toBeLessThan(1_500);
      await app.stop();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);
});

describe('ManagedProcess env', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-process-env-'));
    vi.stubEnv('E2E_TEST_DATABASE_URL', 'postgres://from-host');
    vi.stubEnv('E2E_TEST_STRIPE_KEY', 'sk_host');
    vi.stubEnv('E2E_TEST_STRIPE_HOOK', 'wh_host');
    vi.stubEnv('E2E_TEST_MODEL_KEY', 'model-key');
    vi.stubEnv('E2E_TEST_DATABASE_URL_RO', 'postgres://replica');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const envOf = async (extra: Partial<SpawnedCommand>, runEnv?: NodeJS.ProcessEnv): Promise<Record<string, string>> => {
    await runServer(dir, `require('node:fs').writeFileSync('env.json', JSON.stringify(process.env))`, extra, runEnv);
    return JSON.parse(fs.readFileSync(path.join(dir, 'env.json'), 'utf8')) as Record<string, string>;
  };

  it('passes only defaults without inheritEnv, copies listed variables, and lets command.env win', async () => {
    const baseline = await envOf({});
    expect(Object.keys(baseline).filter((key) => key.startsWith('E2E_TEST_'))).toEqual([]);

    const env = await envOf({
      inheritEnv: ['E2E_TEST_DATABASE_URL', 'E2E_TEST_STRIPE_*'],
      env: { E2E_TEST_STRIPE_HOOK: 'wh_config' },
    });
    expect(env).toMatchObject({
      E2E_TEST_DATABASE_URL: 'postgres://from-host',
      E2E_TEST_STRIPE_KEY: 'sk_host',
      E2E_TEST_STRIPE_HOOK: 'wh_config',
    });
    expect(env).not.toHaveProperty('E2E_TEST_MODEL_KEY');
    expect(env).not.toHaveProperty('E2E_TEST_DATABASE_URL_RO');
  });

  it('copies from the environment the run resolves against, not process.env, when one is passed', async () => {
    const env = await envOf({ inheritEnv: ['E2E_TEST_DATABASE_URL', 'E2E_TEST_STRIPE_*'] }, { E2E_TEST_DATABASE_URL: 'postgres://per-task' });
    expect(env).toMatchObject({ E2E_TEST_DATABASE_URL: 'postgres://per-task' });
    expect(env).not.toHaveProperty('E2E_TEST_STRIPE_KEY');
  });

  it('matches and replaces names case-insensitively on Windows', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const env = await envOf(
        { inheritEnv: ['E2E_TEST_DATABASE_URL', 'E2E_TEST_STRIPE_*'], env: { e2e_test_stripe_key: 'sk_config' } },
        { E2e_Test_Database_Url: 'postgres://host', E2E_Test_Stripe_Key: 'sk_host' },
      );
      expect(Object.entries(env).filter(([key]) => key.toUpperCase().startsWith('E2E_TEST_'))).toEqual([
        ['E2e_Test_Database_Url', 'postgres://host'],
        ['e2e_test_stripe_key', 'sk_config'],
      ]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
