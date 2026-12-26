import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import { OPERATIONS, refused, type DriverCall, type MobileDriver, type MobileDriverOperations, type OpenMobileDriver } from './driver.ts';
import type * as native from './native.ts';
import type { Envelope, SessionInfo } from './wire.ts';

export type NativeMobileDriver = typeof native;

const NATIVE_PLATFORMS: Readonly<Record<string, string>> = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'linux-x64-gnu',
  'win32-x64': 'win32-x64',
};

const ownRequire = createRequire(import.meta.url);

function hasGlibc(): boolean {
  const report = process.report.getReport() as { readonly header?: { readonly glibcVersionRuntime?: string } };
  return report.header?.glibcVersionRuntime !== undefined;
}

export function loadNativeDriver(): NativeMobileDriver {
  const platform = NATIVE_PLATFORMS[`${process.platform}-${process.arch}`];
  const unsupported = (): EngineError =>
    new EngineError('UNSUPPORTED_CAPABILITY', `@e2e-dev/mobile-experimental has no native driver for ${process.platform} on ${process.arch}; it has one for macOS, for Linux x64 with glibc, and for Windows x64`, { retryable: false });
  if (platform === undefined) throw unsupported();
  const packageName = `@e2e-dev/mobile-experimental-${platform}`;
  const localBuild = path.join(import.meta.dirname, '..', `mobile-experimental.${platform}.node`);
  const failures: string[] = [];
  for (const specifier of [localBuild, packageName]) {
    try {
      return ownRequire(specifier) as NativeMobileDriver;
    } catch (cause) {
      failures.push(`${specifier}: ${(cause as Error).message.split('\n')[0] ?? ''}`);
    }
  }
  if (process.platform === 'linux' && !hasGlibc()) throw unsupported();
  throw new EngineError('ENGINE_FAILURE', `the mobile engine's native driver could not be loaded; install ${packageName} beside @e2e-dev/mobile-experimental (${failures.join('; ')})`, { retryable: false });
}

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

function wireTimeout(timeoutMs: number): number {
  return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(timeoutMs)));
}

const CLOSE_LATE_SESSION_MS = 10_000;

export function nativeDriver(load: () => NativeMobileDriver = loadNativeDriver): MobileDriver {
  let loaded: NativeMobileDriver | undefined;
  const addon = (): NativeMobileDriver => (loaded ??= load());

  async function cancellable<T>(sessionId: string | null, { signal, timeoutMs }: DriverCall, start: (options: native.CallOptions) => Promise<Envelope<T>>): Promise<Envelope<T>> {
    if (signal.aborted) return refused('CANCELLED', 'the call was cancelled before it was sent');
    const requestId = randomUUID();
    const cancel = (): void => {
      addon().cancel(sessionId, requestId);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await start({ requestId, timeoutMs: wireTimeout(timeoutMs) });
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  function openDriver(session: SessionInfo): OpenMobileDriver {
    const { sessionId } = session;
    const operations: Record<string, unknown> = Object.fromEntries(OPERATIONS.map((name) => {
      const operation = addon()[name] as (sessionId: string, ...rest: unknown[]) => Promise<Envelope<unknown>>;
      return [name, (...rest: unknown[]) => cancellable(sessionId, rest.at(-1) as DriverCall, (options) => operation(sessionId, ...rest.slice(0, -1), options))];
    }));
    return { ...(operations as MobileDriverOperations), session, close: (call) => cancellable(sessionId, call, (options) => addon().closeSession(sessionId, options)) };
  }

  return {
    listDevices: (platform, call) => cancellable(null, call, (options) => addon().listDevices(platform, options)),
    bootDevice: (platform, deviceId, call) => cancellable(null, call, (options) => addon().bootDevice(platform, deviceId, options)),
    doctor: (platform, deviceId, call) => cancellable(null, call, (options) => addon().doctor(platform, deviceId, options)),
    reserveDevice: (platform, deviceId, bootedFrom, call) => cancellable(null, call, (options) => addon().reserveDevice(platform, deviceId, bootedFrom, options)),
    releaseDevice: (platform, deviceId) => {
      addon().releaseDevice(platform, deviceId);
    },
    openSession: async (config, call) => {
      const opened = await cancellable(null, call, (options) => addon().openSession(config, options));
      if (!opened.ok) return opened;
      if (!call.signal.aborted) return { ok: true, value: openDriver(opened.value) };
      await addon().closeSession(opened.value.sessionId, { timeoutMs: CLOSE_LATE_SESSION_MS });
      return refused('CANCELLED', 'the call was cancelled while the session opened');
    },
  };
}
