import { createRequire } from 'node:module';
import { ConfigurationError, defineEngine, portableAppPath, type Engine, type EngineExtensionOf } from '@e2e-dev/core/engine';
import { validateApp } from './app.ts';
import type { MobileResource } from './bindings.ts';
import type { MobileContext } from './fixtures.ts';
import { mobileDoctor } from './doctor.ts';
import { nativeDriver } from './addon.ts';
import type { MobileDriver } from './driver.ts';
import type { MobileOptions, MobilePlatform } from './options.ts';
import { DevicePool } from './pool.ts';
import { pruneDirtySlotLedger, receiptDirectory } from './state/lifecycle.ts';
import { surfaceSettings } from './surface-settings.ts';
import { startWorker, type MobileRuntime } from './worker.ts';

/** What a mobile handle's `extend` returns, as the `mobile()` engine's type carries it. */
export type MobileExtension = EngineExtensionOf<MobileContext>;

/** Select one local device by name, simulator UDID or Android serial for this launch. */
export interface MobileLaunchOptions {
  readonly device: string;
}

/**
 * The handle `mobile()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface MobileEngine<Platform extends string = string> extends Engine<MobileResource, Platform, MobileExtension, MobileLaunchOptions> {}

const runtimes = new WeakMap<Engine, MobileRuntime>();

export function buildEngine<Platform extends MobilePlatform>(runtime: MobileRuntime<Platform>): MobileEngine<Platform> {
  const { app, options: { platform } } = runtime;
  const engine = defineEngine<MobileResource, Platform, MobileExtension, MobileLaunchOptions>({
    name: 'mobile',
    version: ownVersion(),
    replayProfile: () => undefined,
    platform,
    appIdentity: ({ projectRoot }) => app.bundleId === undefined ? portableAppPath(app.appPath, projectRoot) : app.bundleId,
    validateOverrides: (overrides) => { runtime.pool.launchDevice(overrides); },
    doctor: async (options) => mobileDoctor(runtime, {
      projectRoot: options.projectRoot,
      signal: options.signal,
      log: (message) => options.onEvent({ type: 'notice', message }),
    }),
    provision: async (options) => {
      const { pool } = runtime;
      const held = await pool.prepare({
        slots: options.demand,
        device: pool.launchDevice(options.overrides),
        reservedDevices: pool.reservations(options.reservedResources),
        signal: options.signal,
        log: (message) => options.onEvent({ type: 'notice', message }),
      });
      if (held.length === 0) return {};
      const receiptDir = receiptDirectory();
      return {
        resources: held.map(({ binding }, slot) => ({ binding, session: pool.sessionFor(options.runId, slot, options.targetName), receiptDir })),
        reservedResources: [...pool.reservations(held.map(({ binding }) => binding.deviceId))],
        dispose: async () => {
          pruneDirtySlotLedger(receiptDir);
          for (const { release } of held) release();
        },
      };
    },
    start: (options) => startWorker(runtime, options),
  });
  runtimes.set(engine, runtime);
  return engine;
}

/** Creates one mobile engine: one device per worker; a test launches the pinned app with `app.open()`. */
export function mobile<Platform extends MobilePlatform>(options: MobileOptions<Platform>): MobileEngine<Platform> {
  const platform: unknown = (options as Partial<MobileOptions> | undefined)?.platform;
  if (platform !== 'ios' && platform !== 'android') {
    throw new ConfigurationError('INVALID_CONFIG', `mobile() needs platform: 'ios' or 'android', got ${JSON.stringify(platform) ?? 'no platform'}`);
  }
  return buildEngine(mobileRuntime(options, nativeDriver()));
}

export function mobileRuntime<Platform extends MobilePlatform>(
  options: MobileOptions<Platform>,
  driver: MobileDriver,
  app = validateApp(options.app, options.platform),
): MobileRuntime<Platform> {
  const settings = surfaceSettings(options);
  return { options, app, pool: new DevicePool(options, driver), settings, open: new Set() };
}

export function runtimeOf(engine: Engine): MobileRuntime | undefined {
  return runtimes.get(engine);
}

function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
