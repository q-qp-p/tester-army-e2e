import { createRequire } from 'node:module';
import {
  defineEngine,
  EngineError,
  portableAppPath,
  revocableHandle,
  rejectUnknownOptions,
  type Engine,
  type EngineSessionHandle,
  type LocatorActionKind,
  type PointerActionKind,
} from '@e2e-dev/core/engine';
import { validateDesktopApp, type NamedDesktopApp } from './app.ts';
import type { AppOpenOptions } from '@e2e-dev/core';
import { loadNativeDriver, type DesktopDriver } from './driver.ts';
import type { DesktopExtension } from './fixtures.ts';
import { createDesktopMouse } from './mouse.ts';
import { hostPlatform, requireSupportedOS, resolveOptions, unsupportedPlatform, type DesktopOptions, type DesktopPlatform, type ResolvedDesktopOptions } from './options.ts';
import { DesktopSurface } from './surface.ts';

const ACTIONS: readonly LocatorActionKind[] = ['tap', 'secondaryTap', 'fill', 'clear', 'check', 'uncheck', 'focus', 'scrollIntoView', 'selectOption', 'swipe', 'press'];

const PHYSICAL_ACTIONS: readonly LocatorActionKind[] = [...ACTIONS, 'doubleTap', 'hover'];
const PHYSICAL_POINTER_ACTIONS: readonly PointerActionKind[] = ['tap', 'doubleTap', 'secondaryTap', 'hover'];

/** One desktop context. Its operations fail with `INVALID_STATE` after disposal. */
export type DesktopHandle = EngineSessionHandle<DesktopExtension>;

/**
 * The handle `desktop()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface DesktopEngine<Platform extends string = string> extends Engine<undefined, Platform, DesktopExtension> {}

/**
 * Drives one app on this machine, one context at a time. The platform
 * is the host OS (`macos` or `windows`). A config can load on any OS,
 * but preparation rejects an unsupported host before the first test.
 */
export function desktop(options: DesktopOptions): DesktopEngine<DesktopPlatform> {
  const platform = hostPlatform() ?? 'macos';
  return defineDesktop(resolveOptions(options), platform, loadNativeDriver, validateDesktopApp(options?.app, platform), true);
}

export function defineDesktop(
  resolved: ResolvedDesktopOptions,
  platform: DesktopPlatform,
  loadDriver: () => DesktopDriver,
  app: NamedDesktopApp,
  checkHost = false,
): DesktopEngine<DesktopPlatform> {
  return defineEngine<undefined, DesktopPlatform, DesktopExtension>({
    name: 'desktop',
    version: ownVersion(),
    platform,
    appIdentity: ({ projectRoot }) => app.bundleId === undefined ? portableAppPath(app.appPath, projectRoot) : app.bundleId,
    doctor: async (doctorOptions) =>
      checkHost && hostPlatform() === undefined
        ? [{ id: 'platform', status: 'fail' as const, message: unsupportedPlatform() }]
        : await new DesktopSurface(resolved, platform, loadDriver).doctor({ ...doctorOptions, app }),
    async provision() {
      if (checkHost) requireSupportedOS();
      loadDriver();
      return { limit: 1, reservedResources: ['desktop'] };
    },
    start: async (startOptions) => {
      if (checkHost) requireSupportedOS();
      const surface = new DesktopSurface(resolved, platform, loadDriver);
      try {
        await surface.start({ ...startOptions, app, env: process.env });
      } catch (cause) {
        await surface.dispose(startOptions.signal).catch(() => undefined);
        throw cause;
      }
      let disposal: Promise<void> | undefined;
      return {
        launch: async (openOptions) => {
          rejectUnknownOptions('desktop launch', openOptions.overrides, []);
          if (disposal !== undefined) throw new EngineError('INVALID_STATE', 'cannot open a context on a disposed desktop runtime', { retryable: false });
          if (openOptions.signal.aborted) throw new EngineError('CANCELLED', 'opening the desktop handle was cancelled', { retryable: false });
          surface.open(openOptions);
          return openHandle(surface, resolved.physicalInput);
        },
        dispose: ({ signal, timeoutMs }) => disposal ??= surface.dispose(signal, timeoutMs),
      };
    },
  });
}

function openHandle(surface: DesktopSurface, physical: boolean): DesktopHandle {
  const held = revocableHandle(surface, ({ signal, timeoutMs }) => surface.close(signal, timeoutMs), 'desktop context');
  return {
    observe: async (options, call) => held.value.observe(call, options),
    locate: async (expression, call) => held.value.locate(expression, call),
    perform: async (ref, action, call) => held.value.perform(ref, action, call),
    actions: { kinds: physical ? PHYSICAL_ACTIONS : ACTIONS },
    ...(physical ? { performAt: async (point, action, call) => held.value.performAt(point, action, call), pointerActions: { kinds: PHYSICAL_POINTER_ACTIONS } } : {}),
    info: async () => held.value.info(),
    async openApp(given, call) {
      const options = given as AppOpenOptions | undefined;
      rejectUnknownOptions('app.open', options, ['restart']);
      await held.value.openApp(call, options?.restart);
    },
    closeApp: async (call) => held.value.closeApp(call.signal, call.timeoutMs),
    keyboard: {
      type: async ({ text, replace }, call) => held.value.typeText(text, { replace: replace === true }, call),
      press: async ({ key, modifiers }, call) => held.value.pressKey([...(modifiers ?? []), key].join('+'), call),
    },
    artifacts: {
      screenshot: async (options, call) => new Blob([await held.value.screenshot(options, call)], { type: 'image/png' }),
    },
    screens: {
      list: async (call) => held.value.screens(call),
      focus: async ({ id }, call) => held.value.activateScreen(id, call),
      close: async ({ id }, call) => held.value.closeScreen(id, call),
    },
    extend: () => ({
      metadata: {
        get driverVersion() {
          return held.value.driverVersion;
        },
      },
      screen: (_screen, step) => ({
        mouse: createDesktopMouse(() => held.value, step),
      }),
    }),
    dispose: (options) => held.dispose(options),
  };
}

function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
