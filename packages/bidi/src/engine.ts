/**
 * The experimental WebDriver BiDi engine for e2e: a browser driven through
 * the W3C WebDriver BiDi protocol, built with the public `defineEngine`,
 * validated by the same rules and graded by the same capabilities as any
 * other engine. Firefox speaks BiDi itself; Chromium speaks it through the
 * chromium-bidi mapper, which this package runs in a child process over
 * the browser's DevTools endpoint. Core imports nothing from here, and this
 * package imports nothing from another engine and no automation library.
 * It contributes the `browser` fixture the way `@e2e-dev/web` does, a subset
 * of it with the same names.
 */

import { createRequire } from 'node:module';
import {
  ConfigurationError,
  defineEngine,
  LOCATOR_ACTION_KINDS,
  POINTER_ACTION_KINDS,
  type EngineAppCheckInfo,
  type EngineAppDeclaration,
  type EngineHandle,
} from '@e2e-dev/core/engine';
import { createBrowserFixture } from './browser.ts';
import type { BidiFixtures } from './fixtures.ts';
import { resolveOptions, type BidiOptions } from './options.ts';
import { BidiSurface } from './surface.ts';

/**
 * The handle `bidi()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface BidiEngine extends EngineHandle<BidiFixtures, 'web', 'attempt'> {}

/** App fields that describe an installed native app, which a browser target cannot open. */
const NATIVE_APP_KEYS = ['bundleId', 'appPath', 'launchArguments'] as const;

/**
 * Creates one WebDriver BiDi engine: one browser per worker, launched from a
 * pinned build the engine downloads (or `executablePath`), and one user
 * context per attempt, so every test starts with no cookies, storage, or
 * tabs of another. Experimental: the `browser` fixture covers navigation,
 * reads, `evaluate`, the keyboard and mouse, cookies, the viewport, dialogs,
 * and tabs; routes, the clock, downloads, and video are not implemented yet.
 */
export function bidi(options: BidiOptions = {}): BidiEngine {
  const resolved = resolveOptions(options);
  const surface = new BidiSurface(resolved);
  return defineEngine<BidiFixtures, 'web', 'attempt'>({
    name: 'bidi',
    version: ownVersion(),
    spiVersion: 1,
    platform: 'web',
    prepare: (info) => surface.prepare(info),
    doctor: (info) => surface.doctor(info),
    init: (info) => surface.init(info),
    startAttempt: (context) => surface.startAttempt(context),
    settleAttempt: (context) => surface.settleAttempt(context),
    endAttempt: (context) => surface.endAttempt(context),
    dispose: (context) => surface.dispose(context),
    observe: (operation, observeOptions) => surface.observe(operation, observeOptions),
    locate: (expression, operation) => surface.locate(expression, operation),
    readStyle: (ref, properties, operation) => surface.readStyle(ref, properties, operation),
    viewportIntersection: (ref, operation) => surface.viewportIntersection(ref, operation),
    perform: (ref, action, operation) => surface.perform(ref, action, operation),
    actions: [...LOCATOR_ACTION_KINDS, 'blur', 'multiTap', 'scrollTo'],
    tapModifiers: true,
    // Both browsers paint the whole page past the viewport, and the masks with it.
    fullPageScreenshots: true,
    performAt: (point, action, operation) => surface.performAt(point, action, operation),
    pointerActions: POINTER_ACTION_KINDS,
    keyboard: {
      type: (text, keyboardOptions, operation) => surface.typeText(text, keyboardOptions, operation),
      press: (key, operation) => surface.pressKey(key, operation),
    },
    validateApp: (app, info) => validateApp(app, info),
    session: {
      open: (url, operation) => surface.open(url, operation),
      back: (operation) => surface.back(operation),
      resize: (size, operation) => surface.resize(size, operation),
      switchTab: (index, operation) => surface.switchTab(index, operation),
      closeTab: (index, operation) => surface.closeTab(index, operation),
      restart: (operation) => surface.restart(operation),
      reset: (operation) => surface.reset(operation),
    },
    state: {
      capture: (operation) => surface.captureState(operation),
      restore: (state, operation) => surface.restoreState(state, operation),
    },
    artifacts: {
      screenshot: (label, operation, screenshotOptions) => surface.screenshot(label, operation, screenshotOptions),
    },
    fixtures: {
      browser: (context) => createBrowserFixture(surface, context),
    },
  });
}

/** A bidi target opens its app at `app.url`, over http(s): it has no installed app and sets no permissions yet. */
function validateApp(app: EngineAppDeclaration, { targetName }: EngineAppCheckInfo): void {
  for (const key of NATIVE_APP_KEYS) {
    if (app[key] !== undefined) throw new ConfigurationError('INVALID_CONFIG', `target "${targetName}" declares app.${key}, which describes an installed device app; a bidi() target opens app.url`);
  }
  if (app.url === undefined) throw new ConfigurationError('INVALID_CONFIG', `target "${targetName}" needs app.url: bidi() opens the app at a URL, such as app: { url: 'http://localhost:3000' }`);
  if (app.permissions !== undefined) throw new ConfigurationError('INVALID_CONFIG', `target "${targetName}" declares app.permissions, which a bidi() target cannot set yet`);
}

/** This package's published version, read through require resolution. */
function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
