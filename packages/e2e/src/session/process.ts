import { setTimeout as delay } from 'node:timers/promises';
import { isAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { discoverConfig, onConfigLoaded } from '../config/load.ts';
import { onBun } from '../internal/runtime.ts';
import { killManagedProcessGroups } from '../run/managed-process.ts';
import { warnOfNodeDebug } from '../run/node-debug.ts';
import { claimStrayRejection } from '../run/standalone-test.ts';
import { claimRunCodeStray } from '../session-tools/code-strays.ts';
import type { SessionGateway } from '../session-tools/surface.ts';
import type { Telemetry } from '../telemetry/telemetry.ts';
import { loadEngineConfig, loadProjectConfig, locateProjectConfig } from './config.ts';
import { userEnginesDir } from './default-engine.ts';
import { SessionHost, type SessionHostOptions } from './host.ts';
import type { SessionOutput } from './output.ts';
import { connectHeldTest } from './step-attachment.ts';

const EXIT_CONFIG_READ_MS = 2_000;

export interface SessionProcessGuard {
  readonly crashed: () => boolean;
  readonly loadedConfigs: ReadonlySet<string>;
  readonly dispose: () => void;
}

export function guardSessionProcess(options: {
  readonly output: Pick<SessionOutput, 'log' | 'report'>;
  readonly prefix: string;
  readonly maxSessions?: number | undefined;
  readonly onStop: (reason: string) => void;
}): SessionProcessGuard {
  const { output, prefix, onStop } = options;
  warnOfNodeDebug();

  let signalled = false;
  let didCrash = false;
  const warn = (message: string): void => output.log(`${prefix}: [warning] ${processSecrets.redact(message)}`);
  const onSignal = (signal: NodeJS.Signals): void => {
    if (!signalled) {
      signalled = true;
      onStop('signal received');
      return;
    }
    if (signal === 'SIGHUP') return;
    killManagedProcessGroups();
    process.exit(130);
  };
  const onUncaught = (cause: unknown): void => {
    if (claimRunCodeStray(cause, warn)) return;
    didCrash = true;
    const text = cause instanceof Error ? (cause.stack ?? errorMessage(cause)) : errorMessage(cause);
    output.report(`${prefix}: [error] uncaught: ${text}`);
    onStop('uncaught error');
  };
  const onRejection = (cause: unknown): void => {
    if (isAbandonedRejection(cause)) return;
    if (claimRunCodeStray(cause, warn)) return;
    if (claimStrayRejection(cause, warn)) return;
    onUncaught(cause);
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onUncaught);

  const loadedConfigs = new Set<string>();
  const stopRecordingConfigs = onConfigLoaded((_config, configPath) => void loadedConfigs.add(configPath));

  if (onBun && (options.maxSessions ?? 1) > 1) {
    output.log(`${prefix}: --max-sessions ${options.maxSessions} ignored: on Bun, one session is open at a time`);
  }

  return {
    crashed: () => didCrash,
    loadedConfigs,
    dispose: () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.off('SIGHUP', onSignal);
      process.off('unhandledRejection', onRejection);
      process.off('uncaughtException', onUncaught);
      stopRecordingConfigs();
    },
  };
}

export async function readProjectTelemetry(
  project: { readonly cwd: string; readonly config: string | undefined; readonly loaded: ReadonlySet<string> },
  telemetry: Telemetry,
): Promise<boolean> {
  if (!telemetry.enabled) return false;
  const read = (async () => {
    const { configPath } = discoverConfig(project.cwd, project.config);
    if (configPath === undefined || project.loaded.has(configPath)) return;
    const config = await loadProjectConfig(configPath, process.env, 'session-exit');
    telemetry.applyConfig(config);
  })();
  return Promise.race([read.then(() => telemetry.enabled, () => false), delay(EXIT_CONFIG_READ_MS, false, { ref: false })]);
}

export interface ProjectSessionHostOptions {
  readonly cwd: string;
  readonly version: string;
  readonly gateway: SessionGateway;
  readonly configPath?: string | undefined;
  readonly defaultTarget?: string | undefined;
  readonly headed: boolean;
  readonly maxSessions?: number | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly idleMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly output?: Pick<SessionOutput, 'trackWork'> | undefined;
  readonly log: SessionHostOptions['log'];
  readonly onSessionEnd?: SessionHostOptions['onSessionEnd'];
  readonly onEmpty?: SessionHostOptions['onEmpty'];
}

export function createProjectSessionHost(options: ProjectSessionHostOptions): SessionHost {
  const { cwd, version, gateway, env, output, log } = options;
  return new SessionHost({
    gateway,
    connectAttachment: (id, sessionId, signal, attachCwd) =>
      connectHeldTest(attachCwd ?? cwd, version, gateway, id, sessionId, signal, (text) => log('info', text)),
    locateConfig: (configPath) => locateProjectConfig({ cwd, configPath: configPath ?? options.configPath, gateway }),
    loadConfig: (configPath, graph) => loadProjectConfig(configPath, env, graph),
    loadEngineConfig: (session) =>
      loadEngineConfig({ cwd, configPath: options.configPath, env, enginesDir: userEnginesDir(), gateway }, session),
    trackWork: output === undefined ? undefined : (work) => output.trackWork(work),
    env,
    headed: options.headed,
    maxSessions: onBun ? 1 : options.maxSessions,
    defaultTarget: options.defaultTarget,
    idleMs: options.idleMs,
    ttlMs: options.ttlMs,
    log,
    onSessionEnd: options.onSessionEnd,
    onEmpty: options.onEmpty,
  });
}
