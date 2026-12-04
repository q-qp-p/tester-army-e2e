/**
 * Launches a local browser on a fresh profile and opens a WebDriver BiDi
 * session on it. Firefox speaks BiDi natively over a WebSocket; Chromium
 * speaks CDP, so the `chromium-bidi` mapper translates, in a child process
 * of its own.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { InfrastructureError, raceAbort, withTimeout } from '@e2e-dev/core/engine';
import type { BrowserName } from '../install/index.ts';
import { BidiConnection, type BidiTransport } from '../protocol/connection.ts';
import { openSocket, socketTransport } from '../protocol/socket.ts';
import { chromiumArgs, firefoxArgs } from './flags.ts';
import { MAPPER_READY } from './mapper-process.ts';
import { startWatchdog, type Watchdog } from './watchdog.ts';

/** One launched browser with its open BiDi session. */
export interface LaunchedBrowser {
  readonly name: BrowserName;
  /** The browser's version, as the session reports it. */
  readonly version: string;
  readonly connection: BidiConnection;
  /** Why the browser or its connection went away, once it has: an exit code or signal, or the connection's close reason. */
  readonly lostReason: string | undefined;
  /** Whether the browser process is still running. */
  readonly running: boolean;
  /** Ends the session, kills the browser, and removes its profile. */
  close(): Promise<void>;
}

export interface LaunchOptions {
  readonly browser: BrowserName;
  readonly executable: string;
  readonly headed: boolean;
  /** Extra command-line arguments. */
  readonly args: readonly string[];
  /** The browser process's environment. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** How long the launch, start to an open session, may take. */
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/** The line each browser prints once its endpoint listens. */
const ENDPOINT: Readonly<Record<BrowserName, RegExp>> = {
  chromium: /^DevTools listening on (ws:\/\/\S+)/,
  firefox: /^WebDriver BiDi listening on (ws:\/\/\S+)/,
};

/** The mapper's entry point beside this module: the built `.js`, or the source when run from `src`. */
const MAPPER_ENTRY = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './mapper-process.ts' : './mapper-process.js', import.meta.url));

/** Process groups still alive, killed when the worker exits through `exit`; a worker killed outright leaves that to each browser's watchdog. */
const live = new Set<ChildProcess>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const child of live) killTree(child);
  });
}

/** Kills a process and, on POSIX, the process group it leads. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Gone already.
    }
  }
}

function launchFailed(message: string, cause?: unknown): InfrastructureError {
  return new InfrastructureError('BROWSER_LAUNCH_FAILED', message, cause === undefined ? undefined : { cause });
}

/** Spawns the browser, with its watchdog added to `watchdogs`, and resolves with the endpoint URL it prints. */
async function spawnBrowser(options: LaunchOptions, profile: string, watchdogs: Watchdog[]): Promise<{ child: ChildProcess; endpoint: string; output: () => string }> {
  const args = options.browser === 'chromium' ? chromiumArgs(profile, options.headed, options.args) : firefoxArgs(profile, options.headed, options.args);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) if (value !== undefined) env[key] = value;
  if (options.browser === 'firefox') {
    // A crash leaves no reporter dialog waiting on a headless run.
    env.MOZ_CRASHREPORTER_DISABLE = '1';
  }
  const child = spawn(options.executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  installExitHook();
  live.add(child);
  const watchdog = child.pid === undefined ? undefined : startWatchdog(child.pid, profile);
  if (watchdog !== undefined) watchdogs.push(watchdog);
  child.once('exit', () => {
    live.delete(child);
    // The browser leads its process group, and its helpers can outlive it when it crashes: the group goes with it, while its id still names this browser's group.
    if (process.platform !== 'win32' && child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // No helper was left.
      }
    }
    // Only once the group is gone: a worker killed before this line leaves the group to the watchdog.
    watchdog?.exited();
  });
  let output = '';
  const endpoint = new Promise<string>((resolve, reject) => {
    const pattern = ENDPOINT[options.browser];
    const read = (stream: NodeJS.ReadableStream | null): void => {
      if (stream === null) return;
      createInterface({ input: stream }).on('line', (line) => {
        output = `${output}${line}\n`.slice(-8_000);
        const match = pattern.exec(line.trim());
        if (match?.[1] !== undefined) resolve(match[1]);
      });
    };
    read(child.stdout);
    read(child.stderr);
    child.once('error', (cause) => reject(launchFailed(`${options.browser} could not start (${options.executable}): ${cause.message}`, cause)));
    child.once('exit', (code, signal) => reject(launchFailed(`${options.browser} exited before it listened (${signal ?? `code ${String(code)}`})${output.trim() === '' ? '' : `:\n${output.trim()}`}`)));
  });
  try {
    // The promise, not a thunk: an aborted signal never calls a thunk, which would leave `endpoint`'s rejection when the browser is killed unobserved.
    const url = await raceAbort(withTimeout(endpoint, options.timeoutMs, () => launchFailed(`${options.browser} did not open its endpoint within ${options.timeoutMs}ms${output.trim() === '' ? '' : `:\n${output.trim()}`}`)), options.signal, 'browser launch');
    return { child, endpoint: url, output: () => output };
  } catch (cause) {
    killTree(child);
    throw cause;
  }
}

/** Starts the chromium-bidi mapper on Chromium's CDP endpoint and returns BiDi over its stdio. */
async function chromiumMapper(cdpUrl: string, timeoutMs: number, signal: AbortSignal): Promise<{ transport: BidiTransport; child: ChildProcess }> {
  const child = spawn(process.execPath, [MAPPER_ENTRY, cdpUrl], { stdio: ['pipe', 'pipe', 'pipe'] });
  installExitHook();
  live.add(child);
  child.once('exit', () => live.delete(child));
  let errors = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    errors = `${errors}${chunk.toString()}`.slice(-4_000);
  });
  child.stdin?.on('error', () => undefined);
  let deliver: (message: string) => void = () => undefined;
  const closeHandlers: ((reason?: string) => void)[] = [];
  const ready = new Promise<void>((resolve, reject) => {
    createInterface({ input: child.stdout! }).on('line', (line) => {
      if (line === MAPPER_READY) resolve();
      else deliver(line);
    });
    child.once('error', (cause) => reject(launchFailed(`the chromium-bidi mapper could not start: ${cause.message}`, cause)));
    child.once('exit', (code, killedBy) => {
      const reason = `the chromium-bidi mapper exited (${killedBy ?? `code ${String(code)}`})${errors.trim() === '' ? '' : `: ${errors.trim()}`}`;
      reject(launchFailed(reason));
      for (const handler of closeHandlers) handler(reason);
    });
  });
  try {
    await raceAbort(withTimeout(ready, timeoutMs, () => launchFailed(`the chromium-bidi mapper did not start within ${timeoutMs}ms${errors.trim() === '' ? '' : `: ${errors.trim()}`}`)), signal, 'browser launch');
  } catch (cause) {
    killTree(child);
    throw cause;
  }
  return {
    child,
    transport: {
      send: (message) => {
        child.stdin?.write(`${message}\n`);
      },
      onMessage: (handler) => {
        deliver = handler;
      },
      onClose: (handler) => {
        closeHandlers.push(handler);
      },
      close: () => {
        child.stdin?.end();
      },
    },
  };
}

/** Launches the browser and opens a BiDi session on it. */
export async function launchBrowser(options: LaunchOptions): Promise<LaunchedBrowser> {
  const profile = mkdtempSync(path.join(os.tmpdir(), `e2e-bidi-${options.browser}-`));
  const watchdogs: Watchdog[] = [];
  const removeProfile = (): void => {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    // Nothing is left behind now: the watchdog would end the browser only if the worker died first.
    for (const watchdog of watchdogs) watchdog.release();
  };
  const children: ChildProcess[] = [];
  let connection: BidiConnection | undefined;
  const kill = (): void => {
    connection?.close();
    for (const child of children) killTree(child);
  };
  try {
    const started = Date.now();
    const left = (): number => Math.max(1, options.timeoutMs - (Date.now() - started));
    const launched = await spawnBrowser(options, profile, watchdogs);
    const { child, endpoint } = launched;
    children.push(child);
    let transport: BidiTransport;
    if (options.browser === 'chromium') {
      const mapper = await chromiumMapper(endpoint, left(), options.signal);
      children.push(mapper.child);
      transport = mapper.transport;
    } else {
      // Its own signal, so a handshake the launch stopped waiting for is cut, not left to open a socket no one closes.
      const handshake = new AbortController();
      try {
        const socket = await raceAbort(
          () =>
            withTimeout(
              openSocket(`${endpoint.replace(/\/$/, '')}/session`, handshake.signal).catch((cause: unknown) => {
                throw launchFailed(cause instanceof Error ? cause.message : String(cause), cause);
              }),
              left(),
              () => launchFailed(`${options.browser} did not accept a BiDi connection within ${options.timeoutMs}ms`),
            ),
          options.signal,
          'browser launch',
        );
        transport = socketTransport(socket);
      } finally {
        handshake.abort();
      }
    }
    connection = new BidiConnection(transport);
    const opened = connection;
    const session = await raceAbort(
      () =>
        withTimeout(
          opened.send('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: false, unhandledPromptBehavior: { default: 'ignore', file: 'dismiss' } } } }),
          left(),
          () => launchFailed(`${options.browser} did not open a BiDi session within ${options.timeoutMs}ms`),
        ),
      options.signal,
      'browser launch',
    );
    const version = options.browser === 'chromium' ? await chromiumVersion(endpoint, session.capabilities.browserVersion) : session.capabilities.browserVersion;
    let closing: Promise<void> | undefined;
    let lost: string | undefined;
    child.once('exit', (code, signal) => {
      lost ??= `${options.browser} exited (${signal ?? `code ${String(code)}`})`;
    });
    opened.onClose((reason) => {
      lost ??= reason === undefined || reason === '' ? 'the BiDi connection closed' : reason;
    });
    return {
      name: options.browser,
      version,
      connection: opened,
      get lostReason() {
        if (lost === undefined) return undefined;
        const exited = child.exitCode !== null || child.signalCode !== null;
        // The connection usually goes first; the browser's own exit, once it came, says whether it crashed.
        const reason = exited && !lost.startsWith(`${options.browser} exited`) ? `${lost}; ${options.browser} exited (${child.signalCode ?? `code ${String(child.exitCode)}`})` : lost;
        // The browser's last lines of output, which name a crash or a closed pipe when there was one.
        const tail = launched.output().trim().split('\n').slice(-6).join('\n');
        return tail === '' ? reason : `${reason}\n${options.browser} output:\n${tail}`;
      },
      get running() {
        return child.exitCode === null && child.signalCode === null && !opened.closed;
      },
      close: () => {
        closing ??= (async () => {
          // A browser asked to close flushes its profile; one that does not answer in time is killed.
          await withTimeout(opened.send('browser.close', {}), 3_000, () => new Error('browser.close timed out')).catch(() => undefined);
          const exited = new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) resolve();
            else child.once('exit', () => resolve());
          });
          await withTimeout(exited, 2_000, () => new Error('the browser did not exit')).catch(() => undefined);
          kill();
          removeProfile();
        })();
        return closing;
      },
    };
  } catch (cause) {
    kill();
    removeProfile();
    if (cause instanceof Error && cause.name === 'BidiError') throw launchFailed(`${options.browser} refused the BiDi session: ${cause.message}`, cause);
    throw cause;
  }
}

/**
 * Chromium's version as its DevTools endpoint reports it (`Chrome/158.0.8127.107`):
 * the mapper names a build revision in the session's `browserVersion`
 * instead. Falls back to that when the endpoint does not answer.
 */
async function chromiumVersion(endpoint: string, reported: string): Promise<string> {
  try {
    const { host } = new URL(endpoint);
    const response = await fetch(`http://${host}/json/version`, { signal: AbortSignal.timeout(2_000) });
    const body: unknown = await response.json();
    const browser = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).Browser : undefined;
    const match = typeof browser === 'string' ? /\/(\d[\w.]*)$/.exec(browser) : null;
    return match?.[1] ?? reported;
  } catch {
    return reported;
  }
}
