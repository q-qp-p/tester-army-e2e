import { isRegExp } from 'node:util/types';
import { FIRST_SCREEN } from '../engine/contract.ts';
import type { EngineScreen } from '../engine/surface.ts';
import { asEngineError, ConfigurationError, TestError, translateEngineError } from '../internal/errors.ts';
import { guardKeyboard } from '../internal/keys.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { testPattern } from '../internal/regexp.ts';
import { POLL_INTERVAL_MS, sleep } from '../internal/time.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import { createScreen, type ScreenContext } from '../locator/screen.ts';
import type { ActionOptions, Agent, App, Keyboard, Screen, ScreenMatcher, WindowScreen } from '../types.ts';
import type { Context, ContextStorage, WindowScreens } from '../types/context.ts';
import type { AppLifecycle } from './app.ts';
import { recordedPageEnding } from './recordings.ts';
import { pinnedEngine, screenLifecycle } from './screen-lifecycle.ts';
import { redactOpening } from './redact-opening.ts';

export interface ContextParts {
  readonly platform: string;
  readonly screen: OwnScreen;
  readonly app: () => App;
  readonly base: ScreenContext;
  readonly lifecycle: (engine: LocatorEngine) => AppLifecycle;
  readonly members?: (() => object) | undefined;
  readonly metadata?: (() => object | undefined) | undefined;
  readonly screenExtension?: ScreenExtender | undefined;
}

export interface ScreenExtension {
  readonly keyboard?: ((core: Keyboard) => Keyboard) | undefined;
  readonly members?: ((screen: Screen) => object) | undefined;
}

export type ScreenExtender = (context: ScreenContext) => ScreenExtension;

export type OwnScreen =
  | { readonly windowed: false; readonly screen: Screen }
  | { readonly windowed: true; readonly screen: WindowScreen };

export function addMembers<T extends object>(core: T, members: object, what: string, reserved: readonly PropertyKey[] = []): T {
  if (!isPlainObject(members)) throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} members must be a plain object`);
  for (const name of Reflect.ownKeys(members)) {
    const descriptor = Object.getOwnPropertyDescriptor(members, name);
    if (descriptor === undefined) continue;
    if (name === 'then') {
      throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} cannot define "then" because promises would treat it as a thenable`);
    }
    if (name in core || reserved.includes(name)) {
      throw new ConfigurationError('INVALID_CONFIG', `the engine's ${what} member "${String(name)}" would replace the core one of that name; rename it`);
    }
    Object.defineProperty(core, name, descriptor);
  }
  return core;
}

function windowMembers(context: ScreenContext, id: string): Omit<WindowScreen, keyof Screen> {
  const { engine, steps } = context;
  const { windows } = engine.session;
  const status = async (): Promise<'active' | 'background' | 'closed'> => {
    const { screenId: _screen, ...operation } = engine.operation();
    const { screens, primaryId, activeId } = await windows.list(operation);
    const target = id === FIRST_SCREEN ? primaryId : id;
    if (!screens.some((screen) => screen.id === target)) return 'closed';
    return target === activeId ? 'active' : 'background';
  };
  const read = async (key: 'url' | 'title'): Promise<string> => {
    try {
      return await windows[key](engine.operation());
    } catch (cause) {
      const error = asEngineError(cause);
      if (error?.retryable) throw new TestError('ACTION_FAILED', error.message, { cause });
      throw translateEngineError(cause);
    }
  };
  const { logs, errors } = steps.appLogs.streams({ owner: 'screen', screen: id, steps, session: engine.session });
  return {
    logs,
    errors,
    title: () => steps.unrecorded(() => read('title')),
    ...(windows.hasUrl && { url: () => steps.run('resource', 'screen.url', '', () => read('url')) }),
    isClosed: () => steps.unrecorded(async () => (await status()) === 'closed'),
    isActive: () => steps.unrecorded(async () => (await status()) === 'active'),
    activate: (): Promise<void> => steps.run('screen', 'screen.activate', '', () => windows.focus(id, engine.operation())),
    close: (): Promise<void> =>
      steps.run('screen', 'screen.close', '', async () => {
        const shown = await status();
        if (shown === 'closed') return;
        if (shown === 'active') recordedPageEnding(engine.session);
        try {
          await windows.close(id, engine.operation());
        } catch (error) {
          if ((await status()) !== 'closed') throw error;
        }
      }),
  };
}

function buildScreen<Built extends Screen>(
  context: ScreenContext,
  extender: ScreenExtender | undefined,
  lifecycle: (engine: LocatorEngine) => AppLifecycle,
  window: Omit<Built, keyof Screen>,
): Built {
  const extension = extender?.(context) ?? {};
  const core = createScreen(context);
  const screen = compose<Built>(
    core,
    extension.keyboard === undefined ? {} : { keyboard: guardKeyboard(extension.keyboard(core.keyboard)) },
    screenLifecycle(() => lifecycle(context.engine)),
    window,
  );
  return extension.members === undefined ? screen : addMembers(screen, extension.members(screen), 'screen');
}

export function ownScreen(pinned: ScreenContext, extender: ScreenExtender | undefined, lifecycle: (engine: LocatorEngine) => AppLifecycle): OwnScreen {
  if (!pinned.engine.session.windows.addressable) return { windowed: false, screen: buildScreen<Screen>(pinned, extender, lifecycle, {}) };
  return { windowed: true, screen: buildScreen<WindowScreen>(pinned, extender, lifecycle, windowMembers(pinned, FIRST_SCREEN)) };
}

const MATCHED = ['title', 'url'] as const satisfies readonly (keyof ScreenMatcher)[];

function matchesText(text: string | undefined, wanted: string | RegExp | undefined): boolean {
  if (wanted === undefined) return true;
  if (text === undefined) return false;
  return typeof wanted === 'string' ? text === wanted : testPattern(wanted.source, wanted.flags, text);
}

function matches(screen: EngineScreen, match: ScreenMatcher | undefined): boolean {
  return matchesText(screen.title, match?.title) && matchesText(screen.location, match?.url);
}

function checkMatcher(api: string, match: ScreenMatcher | undefined): void {
  rejectUnknownOptions(api, match, MATCHED);
  for (const name of MATCHED) {
    const wanted = match?.[name];
    if (wanted !== undefined && typeof wanted !== 'string' && !isRegExp(wanted)) {
      throw new TestError('INVALID_ARGUMENT', `${api} takes { title, url }, each a string or a RegExp`);
    }
  }
}

function describeMatcher(match: ScreenMatcher): string {
  return MATCHED.filter((name) => match[name] !== undefined)
    .map((name) => `${name} ${typeof match[name] === 'string' ? JSON.stringify(match[name]) : String(match[name])}`)
    .join(' and ');
}

export const CORE_CONTEXT_MEMBERS: ReadonlySet<string> = new Set<string>([
  'name', 'target', 'platform', 'metadata', 'app', 'agent', 'screen', 'storage', 'dispose', 'screens', 'waitForScreen', 'newScreen',
]);

const OWNER_MEMBERS = ['agent', 'dispose'] as const satisfies readonly (keyof Context)[];

export type OwnerlessContext = Omit<Context, (typeof OWNER_MEMBERS)[number] | typeof Symbol.asyncDispose>;

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- callers supply the type of the composed descriptors
export function compose<T extends object>(...parts: readonly object[]): T {
  const built = {};
  for (const part of parts) Object.defineProperties(built, Object.getOwnPropertyDescriptors(part));
  return built as T;
}

function baseMembers(parts: ContextParts): Pick<Context, 'platform' | 'metadata' | 'app' | 'screen' | 'storage'> {
  const lifecycle = parts.lifecycle(pinnedEngine(parts.base.engine));
  const storage: ContextStorage = {
    get: lifecycle.readStorage.bind(lifecycle),
    set: lifecycle.writeStorage.bind(lifecycle),
    clear: lifecycle.clear.bind(lifecycle),
  };
  return {
    platform: parts.platform,
    get metadata() {
      return metadataOf(parts);
    },
    get app() {
      return parts.app();
    },
    screen: parts.screen.screen,
    storage,
  };
}

export function createLaunchedContext(base: OwnerlessContext, agent: () => Agent, dispose: () => Promise<void>): Context {
  const engine = base.storage;
  const storage: ContextStorage = {
    get: () => redactOpening(() => engine.get()),
    set: (data) => redactOpening(() => engine.set(data)),
    clear: () => redactOpening(() => engine.clear()),
  };
  return compose<Context>(base, { storage, get agent() { return agent(); }, dispose, [Symbol.asyncDispose]: dispose });
}

export function createSessionContext(parts: ContextParts): OwnerlessContext {
  return withEngineMembers(compose<OwnerlessContext>(baseMembers(parts), screensMembers(parts)), parts);
}

const NO_METADATA: Readonly<Record<string, unknown>> = Object.freeze({});

function metadataOf(parts: Pick<ContextParts, 'metadata'>): Readonly<Record<string, unknown>> {
  return (parts.metadata?.() as Readonly<Record<string, unknown>> | undefined) ?? NO_METADATA;
}

function withEngineMembers<Built extends object>(context: Built, parts: ContextParts): Built {
  return parts.members === undefined ? context : addMembers(context, parts.members(), 'context', [...CORE_CONTEXT_MEMBERS, Symbol.asyncDispose]);
}

function screensMembers(parts: ContextParts): Partial<WindowScreens<WindowScreen>> & { newScreen?: (url?: string) => Promise<WindowScreen> } {
  if (!parts.screen.windowed) return {};
  const { base } = parts;
  const { engine, steps } = base;
  const { windows } = engine.session;

  const held = new Map<string, WindowScreen>();
  const screenOf = (listed: EngineScreen): WindowScreen => {
    let screen = held.get(listed.id);
    if (screen === undefined) {
      const screenContext: ScreenContext = { ...base, engine: engine.onScreen(listed.id) };
      screen = buildScreen<WindowScreen>(screenContext, parts.screenExtension, parts.lifecycle, windowMembers(screenContext, listed.id));
      held.set(listed.id, screen);
    }
    return screen;
  };

  return {
    screens: (match?: ScreenMatcher) => steps.unrecorded(async () => {
      checkMatcher('context.screens', match);
      return (await windows.list(engine.operation())).screens.filter((each) => matches(each, match)).map(screenOf);
    }),
    waitForScreen(what: (() => Promise<void>) | ScreenMatcher, options?: ActionOptions): Promise<WindowScreen> {
      const match = typeof what === 'function' ? undefined : what;
      if (typeof what !== 'function') {
        if (match === undefined || match === null || typeof match !== 'object') {
          throw new TestError('INVALID_ARGUMENT', 'context.waitForScreen() takes the function that opens the screen, or { title, url } for one the app opens on its own');
        }
        checkMatcher('context.waitForScreen', match);
        if (MATCHED.every((name) => match[name] === undefined)) throw new TestError('INVALID_ARGUMENT', 'context.waitForScreen() takes a title or a url to wait for');
      }
      rejectUnknownOptions('context.waitForScreen', options, ['timeout']);
      return steps.run('screen', 'context.waitForScreen', '', async () => {
        const deadline = engine.deadline(options?.timeout);
        let wanted: (each: EngineScreen) => boolean;
        if (typeof what === 'function') {
          const before = new Set((await windows.list(engine.operationWithin(deadline))).screens.map((each) => each.id));
          await what();
          wanted = (each) => !before.has(each.id);
        } else {
          wanted = (each) => matches(each, what);
        }
        let last: readonly EngineScreen[] = [];
        for (;;) {
          let cut: unknown;
          const listed = await windows.list(engine.operationWithin(deadline)).catch((error: unknown) => {
            if (asEngineError(error)?.retryable !== true && deadline.remaining() > 0) throw error;
            cut = error;
            return undefined;
          });
          const found = listed?.screens.find(wanted);
          if (found !== undefined) return screenOf(found);
          last = listed?.screens ?? last;
          if (deadline.remaining() <= 0) {
            throw new TestError(
              'ACTION_FAILED',
              match === undefined
                ? 'context.waitForScreen: no new screen was open in time; the trigger must open a tab or a window, and one that closes itself right after it opens is missed'
                : `context.waitForScreen: no screen with ${describeMatcher(match)} was open in time; open: ${last.map((each) => JSON.stringify(each.title)).join(', ') || 'none'}`,
              cut === undefined ? {} : { cause: cut },
            );
          }
          await sleep(Math.min(POLL_INTERVAL_MS, deadline.remaining()), engine.signal);
        }
      });
    },
    ...(windows.opens
      ? {
          newScreen: async (url?: string): Promise<WindowScreen> => {
            if (url !== undefined && typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', 'context.newScreen takes the URL to open, as a string, or nothing for a blank screen');
            const opened = await steps.run('screen', 'context.newScreen', '', async () => screenOf(await windows.open(engine.operation())));
            if (url === undefined) return opened;
            try {
              await opened.navigate(url);
            } catch (cause) {
              await opened.close().catch(() => undefined);
              throw cause;
            }
            return opened;
          },
        }
      : {}),
  };
}
