import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { classifyError, ConfigurationError, errorMessage, exitCodeForCategory } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets, redactError } from '@e2e-dev/core/lib/run/secrecy';
import { claimSocket, isSocketListening, parseLine, readSocketLines } from '../../internal/local-socket.ts';
import { errorResult, redactResult } from '../../session-tools/tools.ts';
import { liveSessionEvent } from '../../telemetry/events.ts';
import type { Telemetry } from '../../telemetry/telemetry.ts';
import type { SessionHost } from '../host.ts';
import type { CallResultWithMeta, SessionInfo } from '../info.ts';
import { redirectProcessOutput, SessionOutput } from '../output.ts';
import { createProjectSessionHost, guardSessionProcess, readProjectTelemetry } from '../process.ts';
import { daemonSocketPath, generateDaemonToken, pruneScopeLogs, readDaemonMeta, sessionAddress, writeDaemonMeta, type DaemonMeta } from './socket.ts';
import { ClientEnvelope, SESSION_PROTOCOL, type DaemonReply, type DaemonRequest } from './wire.ts';

const DAEMON_STOPPING = 'the session daemon is shutting down; run e2e session open to start a new one';
const DEFAULT_STARTUP_GRACE_MS = 30_000;
const SHUTDOWN_FLUSH_MS = 2_000;
const REQUEST_TIMEOUT_MS = 5_000;

export interface ServeSessionOptions {
  readonly cwd: string;
  readonly scope: string;
  readonly configPath?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly version: string;
  readonly logPath?: string | undefined;
  readonly idleMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly startupGraceMs?: number | undefined;
  readonly telemetry?: Telemetry | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onReady?: ((meta: DaemonMeta) => void) | undefined;
}

function claimDaemonOutput(logPath: string): { output: SessionOutput; close: () => void } {
  const fd = fs.openSync(logPath, 'a', 0o600);
  const sink = (text: string, callback?: () => void): boolean => {
    try {
      fs.writeSync(fd, text);
    } catch {
    }
    if (callback !== undefined) process.nextTick(callback);
    return true;
  };
  const output = new SessionOutput(sink, processSecrets);
  const restore = redirectProcessOutput(output);
  return {
    output,
    close: () => {
      output.end();
      restore();
      try {
        fs.closeSync(fd);
      } catch {
      }
    },
  };
}

function tokensMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function writeReply(socket: net.Socket, reply: DaemonReply): Promise<void> {
  if (socket.destroyed || socket.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    socket.write(`${JSON.stringify(reply)}\n`, () => resolve());
  });
}

function errorReply(cause: unknown, stopping = false): Extract<DaemonReply, { type: 'error' }> {
  const { category, code, message } = classifyError(cause);
  return {
    type: 'error',
    category,
    code,
    message: redactError(message),
    ...(stopping ? { stopping: true } : {}),
  };
}

function redactSessionInfo(info: SessionInfo): SessionInfo {
  const outputDir = info.outputDir !== undefined && redactError(info.outputDir) === info.outputDir ? info.outputDir : undefined;
  return {
    ...info,
    target: redactError(info.target),
    ...(info.platform === undefined ? {} : { platform: redactError(info.platform) }),
    ...(info.engine === undefined ? {} : { engine: { name: redactError(info.engine.name), version: redactError(info.engine.version) } }),
    outputDir,
  };
}

export async function serveSessionDaemon(options: ServeSessionOptions): Promise<number> {
  const address = sessionAddress(options.scope, options.env);
  const logPath = options.logPath ?? address.log;
  const claimedOutput = claimDaemonOutput(logPath);
  const { output } = claimedOutput;

  const token = generateDaemonToken();
  const socketPath = daemonSocketPath(address);
  const startedAt = new Date().toISOString();
  let socketClaimed = false;
  let stopping = false;
  let everOpened = false;
  let inFlight = 0;

  const connections = new Set<net.Socket>();
  const activeCalls = new Set<AbortController>();
  const openWaiters = new Set<net.Socket>();

  let resolveStop!: (reason: string) => void;
  const stopped = new Promise<string>((resolve) => {
    resolveStop = resolve;
  });

  const requestStop = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    for (const controller of activeCalls) controller.abort();
    resolveStop(reason);
  };

  const guard = guardSessionProcess({
    output,
    prefix: 'e2e session',
    onStop: requestStop,
  });

  const log = (level: 'info' | 'warning' | 'error', message: string): void => {
    const clean = processSecrets.redact(message);
    output.log(`e2e session: [${level}] ${clean}`);
    for (const waiter of openWaiters) {
      void writeReply(waiter, { type: 'notice', level, message: clean });
    }
  };

  let projectTelemetry: Promise<boolean> | undefined;
  const readTelemetryOnce = (telemetry: Telemetry): Promise<boolean> =>
    (projectTelemetry ??= readProjectTelemetry({ cwd: options.cwd, config: options.configPath, loaded: guard.loadedConfigs }, telemetry));

  const meta: DaemonMeta = {
    id: address.id,
    pid: process.pid,
    version: options.version,
    socket: socketPath,
    token,
    cwd: options.cwd,
    scope: options.scope,
    log: logPath,
    startedAt,
  };

  const releaseOwnedMeta = (): void => {
    if (!socketClaimed) return;
    socketClaimed = false;
    if (readDaemonMeta(address.meta)?.token === token) fs.rmSync(address.meta, { force: true });
  };

  const checkAutoExit = (): void => {
    if (stopping || !everOpened) return;
    if (!host.hasAny && inFlight === 0 && connections.size === 0) requestStop('all sessions closed');
  };

  const host: SessionHost = createProjectSessionHost({
    cwd: options.cwd,
    version: options.version,
    gateway: 'cli',
    configPath: options.configPath,
    headed: false,
    env: options.env,
    idleMs: options.idleMs,
    ttlMs: options.ttlMs,
    output,
    log,
    onEmpty: checkAutoExit,
    onSessionEnd: (summary) => {
      const { telemetry } = options;
      if (telemetry === undefined) return;
      const ready = guard.loadedConfigs.size === 0 ? readTelemetryOnce(telemetry) : Promise.resolve(telemetry.enabled);
      void ready.then((enabled) => {
        if (!enabled || !telemetry.enabled) return;
        telemetry.record(liveSessionEvent(summary));
        return telemetry.sendQueued();
      });
    },
  });

  const startupTimer = setTimeout(() => {
    if (!everOpened && !host.hasAny && inFlight === 0) requestStop('startup grace elapsed with no session');
  }, options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS);
  startupTimer.unref();

  const onAbortSignal = (): void => requestStop('signal received');
  options.signal?.addEventListener('abort', onAbortSignal, { once: true });

  const dispatch = async (request: DaemonRequest, signal: AbortSignal): Promise<DaemonReply> => {
    switch (request.type) {
      case 'open': {
        const opened = await host.open(request.options, signal);
        const outputDir = opened.outputDir !== undefined && redactError(opened.outputDir) === opened.outputDir ? opened.outputDir : undefined;
        return {
          type: 'opened',
          sessionId: opened.id,
          target: redactError(opened.target),
          ...(opened.platform === undefined ? {} : { platform: redactError(opened.platform) }),
          ...(opened.engine === undefined ? {} : { engine: { name: redactError(opened.engine.name), version: redactError(opened.engine.version) } }),
          headed: opened.headed,
          ...(outputDir === undefined ? {} : { outputDir }),
          text: redactError(opened.text),
        };
      }
      case 'list':
        return {
          type: 'sessions',
          scope: redactError(options.scope),
          sessions: host.list().map(redactSessionInfo),
        };
      case 'tools': {
        const catalog = await host.catalog(request.session, request.tool);
        return {
          type: 'catalog',
          catalog: { ...catalog, target: redactError(catalog.target), text: redactError(catalog.text) },
        };
      }
      case 'call': {
        const { id: sessionId } = host.sessionIdentity(request.session);
        let called: CallResultWithMeta;
        try {
          called = await host.call(sessionId, request.tool, request.args, { signal });
        } catch (cause) {
          const { code, category } = classifyError(cause);
          called = { sessionId, result: redactResult(errorResult(cause), redactError), errorCode: code, errorCategory: category };
        }
        const outputDir = called.outputDir !== undefined && redactError(called.outputDir) === called.outputDir ? called.outputDir : undefined;
        return {
          type: 'called',
          sessionId: called.sessionId,
          ...(outputDir === undefined ? {} : { outputDir }),
          ...(called.errorCode === undefined ? {} : { errorCode: called.errorCode }),
          ...(called.errorCategory === undefined ? {} : { errorCategory: called.errorCategory }),
          result: {
            content: called.result.content,
            ...(called.result.isError === undefined ? {} : { isError: called.result.isError }),
          },
        };
      }
      case 'close': {
        if (request.all === true) {
          stopping = true;
          const summary = await host.closeAll('closed by the user', 'agent');
          return { type: 'closed', closed: summary !== undefined, text: redactError(summary ?? 'No session is open.') };
        }
        const { closed, text } = await host.close('closed by the user', request.session);
        return { type: 'closed', closed, text: redactError(text) };
      }
    }
  };

  const server = net.createServer((client) => {
    connections.add(client);
    let active: AbortController | undefined;
    const handshake = setTimeout(() => client.destroy(), REQUEST_TIMEOUT_MS);
    handshake.unref();

    client.on('error', () => undefined);
    client.once('close', () => {
      clearTimeout(handshake);
      connections.delete(client);
      openWaiters.delete(client);
      if (active !== undefined) {
        activeCalls.delete(active);
        active.abort();
      }
      checkAutoExit();
    });

    readSocketLines(client, (line) => {
      if (line === '') return true;
      clearTimeout(handshake);
      const envelope = parseLine(line, ClientEnvelope);
      if (envelope === undefined) {
        client.destroy();
        return false;
      }
      if (!tokensMatch(token, envelope.token)) {
        void writeReply(client, errorReply(new ConfigurationError('POLICY_DENIED', 'session daemon rejected an invalid client token')))
          .then(() => client.destroy());
        return false;
      }
      if (envelope.protocol !== SESSION_PROTOCOL) {
        const mismatch = new ConfigurationError(
          'SESSION_DAEMON_MISMATCH',
          `running session daemon speaks protocol ${SESSION_PROTOCOL}, while this CLI speaks ${envelope.protocol}; stop pid ${process.pid} and retry`,
        );
        void writeReply(client, errorReply(mismatch)).then(() => client.destroy());
        return false;
      }
      if (stopping) {
        void writeReply(client, errorReply(new ConfigurationError('SESSION_OPEN', DAEMON_STOPPING), true)).then(() => client.destroy());
        return false;
      }

      const { request } = envelope;
      const cancel = new AbortController();
      active = cancel;
      activeCalls.add(cancel);
      inFlight += 1;

      if (request.type === 'open') {
        everOpened = true;
        clearTimeout(startupTimer);
        openWaiters.add(client);
      }

      void (async () => {
        try {
          await writeReply(client, { type: 'accepted' });
          const reply = await output.duringCall(() => dispatch(request, cancel.signal));
          const disconnected = cancel.signal.aborted || client.destroyed || client.writableEnded;
          if (request.type === 'open' && reply.type === 'opened' && disconnected) {
            await host.close('cancelled by the user', reply.sessionId).catch(() => undefined);
            return;
          }
          await writeReply(client, reply);
        } catch (cause) {
          await writeReply(client, errorReply(cause));
        } finally {
          activeCalls.delete(cancel);
          openWaiters.delete(client);
          inFlight -= 1;
          client.end();
          if (request.type === 'close' && request.all === true) resolveStop('closed by the user');
          else checkAutoExit();
        }
      })();

      return false;
    });
  });

  try {
    await claimSocket(
      server,
      { socket: socketPath, lock: address.lock },
      {
        busy: `a session daemon is already running for ${options.scope}; use e2e session list or e2e session close --all`,
        staleLock: (lock) => `${lock} was left by a session daemon killed while starting; remove it and run again`,
      },
      {
        occupied: async () => {
          const current = readDaemonMeta(address.meta);
          return current !== undefined && current.pid !== process.pid && (await isSocketListening(current.socket));
        },
        claimed: () => {
          socketClaimed = true;
          writeDaemonMeta(address.meta, meta);
        },
      },
    );
    pruneScopeLogs(address.dir, address.id, logPath);
    output.log(`e2e session: [info] daemon ${options.version} listening for ${options.scope}`);
    options.onReady?.(meta);

    const reason = await stopped;
    clearTimeout(startupTimer);
    output.log(`e2e session: [info] shutting down (${reason})`);

    const summary = await host.closeAll(reason).catch((cause: unknown) => {
      output.log(`e2e session: [error] teardown failed: ${processSecrets.redact(errorMessage(cause))}`);
      return undefined;
    });
    if (summary !== undefined) output.log(`e2e session: [info] ${summary}`);

    releaseOwnedMeta();

    await new Promise<void>((resolve) => {
      const deadline = setTimeout(() => {
        for (const socket of connections) socket.destroy();
        resolve();
      }, SHUTDOWN_FLUSH_MS);
      deadline.unref();
      for (const socket of connections) socket.end();
      server.close(() => {
        clearTimeout(deadline);
        resolve();
      });
    });

    if (options.telemetry !== undefined) await readTelemetryOnce(options.telemetry);

    if (!guard.crashed()) fs.rmSync(logPath, { force: true });
    return guard.crashed() ? 1 : 0;
  } catch (cause) {
    clearTimeout(startupTimer);
    const error = classifyError(cause);
    output.log(`e2e session: ${error.code}: ${processSecrets.redact(errorMessage(cause))}`);
    if (socketClaimed) {
      releaseOwnedMeta();
      server.close();
    }
    return exitCodeForCategory(error.category);
  } finally {
    clearTimeout(startupTimer);
    options.signal?.removeEventListener('abort', onAbortSignal);
    guard.dispose();
    claimedOutput.close();
  }
}
