import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InfrastructureError, serializeError } from '@e2e-dev/core/lib/internal/errors';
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

  it('quotes the first and last 20 lines, and only those, of a log longer than both windows', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `line ${String(i + 1).padStart(3, '0')} ${'x'.repeat(40)}`);
    const app = new ManagedProcess('service "compose"', stalled(printThen(lines), { log }), dir, unreachable);
    const failure = await failureOf(app, lines[lines.length - 1]!);
    const quoted = failure.message.split('\n').slice(2);
    expect(quoted).toHaveLength(41);
    expect(quoted.slice(0, 20)).toEqual(lines.slice(0, 20).map((line) => `  ${line}`));
    expect(quoted[20]).toBe('  [startup output omitted]');
    expect(quoted.slice(21)).toEqual(lines.slice(-20).map((line) => `  ${line}`));
  });

  it('quotes whole lines only when the windows cut inside a line at either edge', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${String(i + 1).padStart(2, '0')} ${'y'.repeat(280)}`);
    const script = [
      `const pad = 'y'.repeat(280)`,
      `for (let i = 1; i <= 60; i++) process.stdout.write('line ' + String(i).padStart(2, '0') + ' ' + pad + '\\n')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log }), dir, unreachable);
    const failure = await failureOf(app, lines[lines.length - 1]!);
    const quoted = failure.message.split('\n').slice(2);
    const printed = quoted.filter((line) => line !== '  [startup output omitted]').map((line) => line.slice(2));
    for (const line of printed) expect(lines).toContain(line);
    expect(quoted).toContain('  [startup output omitted]');
    expect(printed[0]).toBe(lines[0]);
    expect(printed[printed.length - 1]).toBe(lines[lines.length - 1]);
  });

  it('quotes the first and last 20 lines of a log that fits the byte window but not the line budget', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
    const app = new ManagedProcess('service "compose"', stalled(printThen(lines), { log }), dir, unreachable);
    const failure = await failureOf(app, 'line 50');
    const quoted = failure.message.split('\n').slice(2);
    expect(quoted).toHaveLength(41);
    expect(quoted.slice(0, 20)).toEqual(lines.slice(0, 20).map((line) => `  ${line}`));
    expect(quoted[20]).toBe('  [startup output omitted]');
    expect(quoted.slice(21)).toEqual(lines.slice(-20).map((line) => `  ${line}`));
  });

  it('keeps the marker when the head window sits inside one huge first line', async () => {
    const script = [
      `process.stdout.write('fatal: ' + 'x'.repeat(5000) + '\\n')`,
      `for (let i = 1; i <= 400; i++) process.stdout.write('watcher: rebuilt module ' + i + '\\n')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log }), dir, unreachable);
    const failure = await failureOf(app, 'watcher: rebuilt module 400');
    const quoted = failure.message.split('\n').slice(2);
    expect(quoted).toHaveLength(21);
    expect(quoted[0]).toBe('  [startup output omitted]');
    expect(quoted[20]).toBe('  watcher: rebuilt module 400');
  });

  it('quotes a log of 25 long lines whole while it stays inside the byte window', async () => {
    const body = (index: number) => `line ${String(index + 1).padStart(2, '0')} ${'w'.repeat(241)}`;
    const lines = Array.from({ length: 25 }, (_, i) => body(i));
    const script = [
      `const pad = 'w'.repeat(241)`,
      `for (let i = 1; i <= 25; i++) process.stdout.write('line ' + String(i).padStart(2, '0') + ' ' + pad + '\\n')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log }), dir, unreachable);
    const failure = await failureOf(app, lines[lines.length - 1]!);
    expect(failure.message.split('\n').slice(2)).toEqual(lines.map((line) => `  ${line}`));
  });

  it('redacts env and inheritEnv values including multiline secrets, keeping short and plain values and the raw log intact', async () => {
    const key = ['-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', '-----END PRIVATE KEY-----'].join('\n');
    vi.stubEnv('E2E_TEST_INHERITED_TOKEN', 'inherited-token-value');
    try {
      const app = new ManagedProcess(
        'service "compose"',
        stalled(
          `process.stdout.write('token=' + process.env.SECRET + ' port=' + process.env.PORT + ' mode=' + process.env.NODE_ENV + ' debug=' + process.env.DEBUG + ' inherited=' + process.env.E2E_TEST_INHERITED_TOKEN + '\\n' + process.env.KEY + '\\nfatal: bad key in test\\n'); setInterval(() => {}, 1000);`,
          { log, env: { SECRET: 'hunter2-hunter2', PORT: '4430', NODE_ENV: 'test', DEBUG: 'true', KEY: key }, inheritEnv: ['E2E_TEST_INHERITED_*'] },
        ),
        dir,
        unreachable,
      );
      const failure = await failureOf(app, 'fatal: bad key in test');
      expect(failure.message.split('\n').slice(2)).toEqual([
        '  token=<secret:SECRET> port=4430 mode=test debug=true inherited=<secret:E2E_TEST_INHERITED_TOKEN>',
        '  <secret:KEY>',
        '  fatal: bad key in test',
      ]);
      expect(failure.message).not.toContain('hunter2-hunter2');
      expect(failure.message).not.toContain('inherited-token-value');
      expect(fs.readFileSync(path.join(dir, log), 'utf8')).toContain('token=hunter2-hunter2');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('redacts a value that spans lines where the quote of a long log stops short of it and starts past its start', async () => {
    const keyLines = Array.from({ length: 6 }, (_, i) => `${String(i)}${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(2)}`);
    const script = [
      `const key = process.env.KEY`,
      `const filler = (n, width) => { for (let i = 1; i <= n; i++) process.stdout.write('filler ' + String(i).padStart(4, '0') + ' ' + 'f'.repeat(width) + '\\n') }`,
      `filler(15, 234); process.stdout.write(key + '\\n'); filler(200, 40); process.stdout.write(key + '\\n'); filler(15, 234)`,
      `process.stdout.write('fatal: done\\n')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { KEY: keyLines.join('\n') } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    const quoted = failure.message.split('\n').slice(2);
    expect(quoted).toContain('  [startup output omitted]');
    expect(quoted.filter((line) => line === '  <secret:KEY>')).toHaveLength(2);
    for (const line of keyLines) expect(failure.message).not.toContain(line.slice(1, 20));
    expect(fs.readFileSync(path.join(dir, log), 'utf8')).toContain(keyLines.join('\n'));
  });

  it('strips the colors an app puts around each line of a value or inside it before redacting, so the value is still matched', async () => {
    const key = ['-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', '-----END PRIVATE KEY-----'].join('\n');
    const script = [
      `const red = (text) => '\\u001b[31m' + text + '\\u001b[0m'`,
      `process.stdout.write(process.env.KEY.split('\\n').map(red).join('\\n') + '\\n')`,
      `const token = process.env.TOKEN`,
      `process.stdout.write('token=' + token.slice(0, 6) + '\\u001b[1m' + token.slice(6) + '\\u001b[0m\\n')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { KEY: key, TOKEN: 'hunter2-hunter2' } }), dir, unreachable);
    const failure = await failureOf(app, 'token=');
    expect(failure.message.split('\n').slice(2)).toEqual(['  <secret:KEY>', '  token=<secret:TOKEN>']);
  });

  it('reads a \\r\\n split across two reads as one line break, so a value that spans lines still matches', async () => {
    const key = ['-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', '-----END PRIVATE KEY-----'].join('\n');
    const script = [
      `process.stdout.write('f'.repeat(65_535 - 27 - 1) + '\\n')`,
      `process.stdout.write(process.env.KEY.split('\\n').join('\\r\\n') + '\\r\\nfatal: done\\r\\n')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { KEY: key } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    expect(failure.message.split('\n').slice(2)).toEqual(['  [startup output omitted]', '  <secret:KEY>', '  fatal: done']);
  });

  it.each([
    ['a value on one line', 'hunter2-hunter2'],
    ['a value that spans lines', '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----'],
  ])('quotes the last lines of a log past 2 MiB when the read of its end starts inside a long line, with %s to redact', async (_, token) => {
    const script = [
      `for (let i = 1; i <= 5000; i++) process.stdout.write('filler ' + String(i).padStart(4, '0') + ' ' + 'f'.repeat(234) + '\\n')`,
      `process.stdout.write('x'.repeat(1_100_000) + '\\ntoken=' + process.env.TOKEN + '\\nError: ECONNREFUSED\\nfatal: server exited')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { TOKEN: token } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: server exited');
    expect(failure.message.split('\n').slice(-4)).toEqual(['  [startup output omitted]', '  token=<secret:TOKEN>', '  Error: ECONNREFUSED', '  fatal: server exited']);
    for (const line of token.split('\n')) expect(failure.message).not.toContain(line);
  });

  it('redacts a secret the run shares that spans lines, which the quote\'s indentation would keep a later pass from matching', async () => {
    const key = ['-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', '-----END PRIVATE KEY-----'].join('\n');
    fs.writeFileSync(path.join(dir, 'key.pem'), key);
    const withdraw = shareLaunchSecrets(new Map([['deployKey', { name: 'deployKey', purpose: 'generic-secret', value: key }]]));
    try {
      const app = new ManagedProcess(
        'service "compose"',
        stalled(`process.stdout.write(require('node:fs').readFileSync('key.pem', 'utf8') + '\\nfatal: bad key\\n'); setInterval(() => {}, 1000);`, { log }),
        dir,
        unreachable,
      );
      const failure = await failureOf(app, 'fatal: bad key');
      expect(failure.message.split('\n').slice(2)).toEqual(['  <secret:deployKey>', '  fatal: bad key']);
    } finally {
      withdraw();
    }
  });

  it('keeps a value util.inspect printed with deep indentation out of the quote when the read of the end starts inside it', async () => {
    const keyLines = Array.from({ length: 6 }, (_, i) => `L${String(i)}${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(2)}`);
    const indent = ' '.repeat(3000);
    const block = keyLines.map((line, i) => `'${line}${i < keyLines.length - 1 ? "\\n' +" : "'"}`).join(`\n${indent}`);
    const offset = block.indexOf(indent) - 5;
    const empty = 1_048_576 + offset - block.length - 13;
    fs.writeFileSync(path.join(dir, 'tail.txt'), `${block}\n${'\n'.repeat(empty)}fatal: done\n`);
    const script = [
      `for (let i = 1; i <= 5000; i++) process.stdout.write('filler ' + String(i).padStart(4, '0') + ' ' + 'f'.repeat(234) + '\\n')`,
      `process.stdout.write(require('node:fs').readFileSync('tail.txt', 'utf8'))`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { KEY: keyLines.join('\n') } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    expect(failure.message.split('\n').slice(-2)).toEqual(['  [startup output omitted]', '  fatal: done']);
    for (const line of keyLines) expect(failure.message).not.toContain(line.slice(2, 20));
  });

  it('keeps a value out of the quote when the read of the end starts inside a long terminal sequence that splits it', async () => {
    const keyLines = Array.from({ length: 6 }, (_, i) => `L${String(i)}${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(2)}`);
    const first = `${keyLines[0]!.slice(0, 6)}\u001b]8;;https://example.test/${'u'.repeat(5000)}\u0007${keyLines[0]!.slice(6)}`;
    const block = [first, ...keyLines.slice(1)].join('\n');
    const offset = block.indexOf('u') + 1000;
    const empty = 1_048_576 + offset - block.length - 13;
    fs.writeFileSync(path.join(dir, 'tail.txt'), `${block}\n${'\n'.repeat(empty)}fatal: done\n`);
    const script = [
      `for (let i = 1; i <= 5000; i++) process.stdout.write('filler ' + String(i).padStart(4, '0') + ' ' + 'f'.repeat(234) + '\\n')`,
      `process.stdout.write(require('node:fs').readFileSync('tail.txt', 'utf8'))`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { KEY: keyLines.join('\n') } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    expect(failure.message.split('\n').slice(-2)).toEqual(['  [startup output omitted]', '  fatal: done']);
    for (const line of keyLines) expect(failure.message).not.toContain(line.slice(2, 20));
  });

  it.each([
    ['across two reads, the first ending in its payload', 65_490],
    ['across two reads, the first ending past its terminator', 65_474],
  ])('redacts a value an OSC sequence holding a line break splits, %s', async (_, filler) => {
    const script = [
      `process.stdout.write('f'.repeat(${String(filler)}) + '\\n')`,
      `const token = process.env.TOKEN`,
      `process.stdout.write('token=' + token.slice(0, 14) + '\\u001b]0;build phase\\nwaiting on fixture\\u0007' + token.slice(14) + '\\nfatal: done\\n')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { TOKEN: 'tokenpart-A001-tokenpart-B002' } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    expect(failure.message.split('\n').slice(-2)).toEqual(['  token=<secret:TOKEN>', '  fatal: done']);
    expect(failure.message).not.toContain('tokenpart');
  });

  it('keeps the rest of a value out of the quote when the read of the end starts inside an OSC sequence holding a line break that splits it', async () => {
    const block = 'token=tokenpart-A001\u001b]0;build phase\nwaiting on fixture\u0007-tokenpart-B002';
    const offset = block.indexOf('build') + 5;
    const empty = 1_048_576 + offset - block.length - 13;
    fs.writeFileSync(path.join(dir, 'tail.txt'), `${block}\n${'\n'.repeat(empty)}fatal: done\n`);
    const script = [
      `for (let i = 1; i <= 5000; i++) process.stdout.write('filler ' + String(i).padStart(4, '0') + ' ' + 'f'.repeat(234) + '\\n')`,
      `process.stdout.write(require('node:fs').readFileSync('tail.txt', 'utf8'))`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    vi.resetModules();
    const fresh = await import('../../src/run/managed-process.ts');
    const { InfrastructureError: FreshInfrastructureError } = await import('@e2e-dev/core/lib/internal/errors');
    const app = new fresh.ManagedProcess('service "compose"', stalled(script, { log, env: { TOKEN: 'tokenpart-A001-tokenpart-B002' } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done', FreshInfrastructureError);
    expect(failure.message.split('\n').slice(-2)).toEqual(['  [startup output omitted]', '  fatal: done']);
    expect(failure.message).not.toContain('tokenpart');
  });

  it('matches a command.env value whole when it holds the marker text of a shared secret in another case, and still redacts that secret', async () => {
    const key = ['-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', '-----END PRIVATE KEY-----'].join('\n');
    fs.writeFileSync(path.join(dir, 'key.pem'), key);
    const withdraw = shareLaunchSecrets(new Map([['deployKey', { name: 'deployKey', purpose: 'generic-secret', value: key }]]));
    try {
      const app = new ManagedProcess(
        'service "compose"',
        stalled(
          `process.stdout.write('token=' + process.env.TOKEN.replace('<SECRET:', '<secret:') + '\\n' + require('node:fs').readFileSync('key.pem', 'utf8') + '\\n'); setInterval(() => {}, 1000);`,
          { log, env: { TOKEN: 'prefix-4410 <SECRET:deployKey> suffix-9921' } },
        ),
        dir,
        unreachable,
      );
      const failure = await failureOf(app, 'END PRIVATE KEY');
      expect(failure.message.split('\n').slice(2)).toEqual(['  token=<secret:TOKEN>', '  <secret:deployKey>']);
    } finally {
      withdraw();
    }
  });

  it('redacts a secret the run shares whole when a command.env value is part of it', async () => {
    const header = '-----BEGIN PRIVATE KEY-----';
    const key = [header, 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', '-----END PRIVATE KEY-----'].join('\n');
    fs.writeFileSync(path.join(dir, 'key.pem'), key);
    const withdraw = shareLaunchSecrets(new Map([['deployKey', { name: 'deployKey', purpose: 'generic-secret', value: key }]]));
    try {
      const app = new ManagedProcess(
        'service "compose"',
        stalled(
          `process.stdout.write('header=' + process.env.HEADER + '\\n' + require('node:fs').readFileSync('key.pem', 'utf8') + '\\n'); setInterval(() => {}, 1000);`,
          { log, env: { HEADER: header } },
        ),
        dir,
        unreachable,
      );
      const failure = await failureOf(app, 'END PRIVATE KEY');
      expect(failure.message.split('\n').slice(2)).toEqual(['  header=<secret:HEADER>', '  <secret:deployKey>']);
    } finally {
      withdraw();
    }
  });

  it('quotes the last lines of a log past 2 MiB after a long line when a command value holds marker text, so two ledgers align the read', async () => {
    const script = [
      `for (let i = 1; i <= 5000; i++) process.stdout.write('filler ' + String(i).padStart(4, '0') + ' ' + 'f'.repeat(234) + '\\n')`,
      `process.stdout.write('x'.repeat(1_100_000) + '\\nError: ECONNREFUSED\\nfatal: server exited')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const env = { KEY: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----', MARKED: 'value<secret:other>held' };
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: server exited');
    expect(failure.message.split('\n').slice(-3)).toEqual(['  [startup output omitted]', '  Error: ECONNREFUSED', '  fatal: server exited']);
  });

  it('quotes the first lines of a log past 2 MiB when a line runs on past the read of its start', async () => {
    const script = [
      `process.stdout.write('fatal: missing config\\n' + 'x'.repeat(2_120_000) + '\\nshutting down\\n')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { APP_NAME: 'Demo App' } }), dir, unreachable);
    const failure = await failureOf(app, 'shutting down');
    expect(failure.message.split('\n').slice(2)).toEqual(['  fatal: missing config', '  [startup output omitted]', '  shutting down']);
  });

  it('keeps a value out of the quote when the read of the start stops inside it', async () => {
    const keyLines = Array.from({ length: 6 }, (_, i) => `L${String(i)}${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(2)}`);
    fs.writeFileSync(
      path.join(dir, 'start.txt'),
      `${'\n'.repeat(1_048_576 - 140)}${keyLines.join('\n')}\n${'x'.repeat(1_100_000)}\nfatal: done\n`,
    );
    const script = [`process.stdout.write(require('node:fs').readFileSync('start.txt', 'utf8'))`, 'setInterval(() => {}, 1000)'].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { KEY: keyLines.join('\n') } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    expect(failure.message.split('\n').slice(-2)).toEqual(['  [startup output omitted]', '  fatal: done']);
    for (const line of keyLines) expect(failure.message).not.toContain(line.slice(2, 20));
  });

  it('keeps a value out of the quote when the read of the start stops inside an OSC sequence holding a line break that splits it', async () => {
    const block = 'token=tokenpart-A001\u001b]0;build phase\nwaiting on fixture\u0007-tokenpart-B002';
    const stop = block.indexOf('waiting') + 7;
    fs.writeFileSync(path.join(dir, 'start.txt'), `${'\n'.repeat(1_048_576 - stop)}${block}\n${'x'.repeat(1_100_000)}\nfatal: done\n`);
    const script = [`process.stdout.write(require('node:fs').readFileSync('start.txt', 'utf8'))`, 'setInterval(() => {}, 1000)'].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { TOKEN: 'tokenpart-A001-tokenpart-B002' } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    expect(failure.message.split('\n').slice(2)).toEqual(['  [startup output omitted]', '  fatal: done']);
  });

  it('keeps a value util.inspect printed out of the quote when the read of the start stops inside it', async () => {
    const keyLines = Array.from({ length: 6 }, (_, i) => `L${String(i)}${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(2)}`);
    const key = keyLines.join('\n');
    const block = inspect({ deployKey: key });
    const stop = block.indexOf("\\n' +", block.indexOf('L2')) + 1;
    fs.writeFileSync(path.join(dir, 'start.txt'), `${'\n'.repeat(1_048_576 - stop)}${block}\n${'x'.repeat(1_100_000)}\nfatal: done\n`);
    const script = [`process.stdout.write(require('node:fs').readFileSync('start.txt', 'utf8'))`, 'setInterval(() => {}, 1000)'].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { KEY: key } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    expect(failure.message).toContain('  fatal: done');
    for (const line of keyLines) expect(failure.message).not.toContain(line.slice(2, 20));
  });

  it('keeps a value out of the quote when the read of the start stops inside a CSI sequence inside it', async () => {
    const keyLines = Array.from({ length: 6 }, (_, i) => `L${String(i)}${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(2)}`);
    const sequence = '\u001b[31m';
    const block = [...keyLines.slice(0, 3), `${sequence}${keyLines[3]!}`, ...keyLines.slice(4)].join('\n');
    const stop = block.indexOf(sequence) + 2;
    fs.writeFileSync(path.join(dir, 'start.txt'), `${'\n'.repeat(1_048_576 - stop)}${block}\n${'x'.repeat(1_100_000)}\nfatal: done\n`);
    const script = [`process.stdout.write(require('node:fs').readFileSync('start.txt', 'utf8'))`, 'setInterval(() => {}, 1000)'].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { KEY: keyLines.join('\n') } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    expect(failure.message.split('\n').slice(2)).toEqual(['  [startup output omitted]', '  fatal: done']);
    for (const line of keyLines) expect(failure.message).not.toContain(line.slice(2, 20));
  });

  it.each([
    ['whose introducer reads as a shorter sequence', '\\u001b]8;;https://example.test/'],
    ['whose introducer reads as no sequence', '\\u001b]!'],
  ])('withholds the quote when it holds an OSC sequence too long to strip %s, which leaves a value split', async (_kind, opener) => {
    const script = `process.stdout.write('token=' + process.env.TOKEN.slice(0, 14) + '${opener}' + 'u'.repeat(2000) + '\\u0007' + process.env.TOKEN.slice(14) + '\\nfatal: done\\n'); setInterval(() => {}, 1000);`;
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { TOKEN: 'tokenpart-A001-tokenpart-B002' } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    expect(failure.message.split('\n').slice(2)).toEqual(['  [startup output withheld: it holds a terminal sequence that could not be stripped]']);
    expect(serializeError(failure).message).not.toContain('tokenpart');
  });

  it('quotes a line whose trailing spaces alone run past the budget, and leaves out a line of nothing but spaces', async () => {
    const script = `process.stdout.write('first\\n' + ' '.repeat(8500) + '\\nwarn' + ' '.repeat(8500) + '\\nlast\\n'); setInterval(() => {}, 1000);`;
    const app = new ManagedProcess('service "compose"', stalled(script, { log }), dir, unreachable);
    const failure = await failureOf(app, 'last');
    expect(failure.message.split('\n').slice(2)).toEqual(['  first', '  warn', '  last']);
  });

  it('quotes a last line with no line break after it whole when it fills the 8 KiB budget', async () => {
    const app = new ManagedProcess('service "compose"', stalled(`process.stdout.write('X'.repeat(8192)); setInterval(() => {}, 1000);`, { log }), dir, unreachable);
    const failure = await failureOf(app, 'XXXX');
    expect(failure.message.split('\n').slice(2)).toEqual([`  ${'X'.repeat(8192)}`]);
  });

  it('reads a log past 2 MiB at its ends, and redacts a value the read of its end starts inside', async () => {
    const keyLines = Array.from({ length: 6 }, (_, i) => `${String(i)}${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(2)}`);
    const script = [
      `const key = process.env.KEY`,
      `for (let i = 1; i <= 5000; i++) process.stdout.write('filler ' + String(i).padStart(4, '0') + ' ' + 'f'.repeat(234) + '\\n')`,
      `process.stdout.write(key + '\\n' + '\\n'.repeat(1_047_968) + key + '\\nfatal: done\\n')`,
      'setInterval(() => {}, 1000)',
    ].join('; ');
    const app = new ManagedProcess('service "compose"', stalled(script, { log, env: { KEY: keyLines.join('\n') } }), dir, unreachable);
    const failure = await failureOf(app, 'fatal: done');
    const quoted = failure.message.split('\n').slice(2);
    expect(quoted.slice(-3)).toEqual(['  [startup output omitted]', '  <secret:KEY>', '  fatal: done']);
    expect(quoted[0]).toMatch(/^ {2}filler 0001 f+$/);
    for (const line of keyLines) expect(failure.message).not.toContain(line.slice(1, 20));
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
