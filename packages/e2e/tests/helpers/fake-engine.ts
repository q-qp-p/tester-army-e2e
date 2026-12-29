import type {
  ContextBase,
  EngineExtensionOf,
  Engine,
  EngineCall,
  EngineDisposeOptions,
  EngineEvent,
  EngineExtension,
  EngineObserveOptions,
  EngineLaunchOptions,
  EngineSessionHandle,
  EngineStartOptions,
  EngineStepFactory,
  EngineStorageData,
  EngineRuntime,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  NodeRef,
  ObservationPixels,
  PointerAction,
  PointerActionKind,
  SemanticNode,
  ViewportPoint,
} from '@e2e-dev/core/lib/engine/index';
import type { Locator, Screen } from '@e2e-dev/core/lib/types';
import { ConfigurationError, customLocator, defineEngine, engineFailure, LOCATOR_ACTION_KINDS, normalizeBaseUrl, resolveNavigationUrl, scopeScreen, TestError } from './engine-runtime.ts';
import { createFakeScreens, type FakeScreens } from './fake-screens.ts';
import { createScene, type Scene, type ScriptedNode, type Stage } from './scripted-scene.ts';

export interface FakeHandle {
  readonly index: number;
}

export interface FakeResource {
  readonly slot: number;
}

export async function idleStart(): Promise<EngineRuntime> {
  return { launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined };
}

export function startWith(members: Omit<EngineSessionHandle, 'dispose'> | (() => Omit<EngineSessionHandle, 'dispose'>)): () => Promise<EngineRuntime> {
  return async () => ({
    launch: async () => ({ ...(typeof members === 'function' ? members() : members), dispose: async () => undefined }),
    dispose: async () => undefined,
  });
}

export function stubEngine<Platform extends string>(platform: Platform, name = 'stub'): Engine<undefined, Platform> {
  return defineEngine<undefined, Platform>({ name, version: '1.0.0', platform, appIdentity: () => name, start: idleStart });
}

const FAKE_WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00]);
const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FAKE_VIEWPORT = { width: 1280, height: 720 } as const;

export interface RecordedOperation {
  readonly method: string;
  readonly handle: number;
  readonly timeoutMs: number;
  readonly abortedAtCall: boolean;
  readonly origin: EngineCall['origin'];
  readonly screen?: string;
}

export interface RecordedPerform {
  readonly kind: 'perform';
  readonly handle: number;
  readonly id: string;
  readonly action: LocatorAction;
}

export interface RecordedPointerAction {
  readonly kind: 'performAt';
  readonly handle: number;
  readonly point: ViewportPoint;
  readonly action: PointerAction;
}

export interface RecordedKey {
  readonly kind: 'keyboard';
  readonly handle: number;
  readonly method: 'type' | 'press';
  readonly text: string;
  readonly replace?: boolean;
}

export interface RecordedSessionCall {
  readonly kind: 'session';
  readonly handle: number;
  readonly method: 'navigate' | 'back' | 'restart' | 'reset';
  readonly url?: string;
}

export type RecordedCall = RecordedPerform | RecordedPointerAction | RecordedKey | RecordedSessionCall;

export interface FakeApp {
  readonly url?: string;
  readonly bundleId?: string;
  readonly linkBase?: string;
  readonly service?: string;
}

export interface FakeEngineBehavior {
  app?: FakeApp;
  preparedWorkers?: number;
  onPrepare?(): void | Promise<void>;
  onPrepareDispose?(options: EngineDisposeOptions): void | Promise<void>;
  onStart?(options: EngineStartOptions<FakeResource>): void | Promise<void>;
  onOpen?(options: EngineLaunchOptions, index: number): void | Promise<void>;
  onClose?(index: number): void | Promise<void>;
  onFlush?(index: number, open: EngineLaunchOptions): void | Promise<void>;
  onDispose?(options: EngineDisposeOptions): void | Promise<void>;
  onNavigate?(url: string, index: number, screen: string | undefined): void | Promise<void>;
  locate?(expression: LocatorExpression, call: EngineCall, index: number): readonly SemanticNode[] | Promise<readonly SemanticNode[]>;
  perform?(ref: NodeRef, action: LocatorAction, call: EngineCall, index: number): void | Promise<void>;
  observe?(call: EngineCall, index: number): void | Promise<void>;
  tree?: SemanticNode;
  pixels?(options: EngineObserveOptions, index: number): { readonly pixels?: ObservationPixels } | undefined;
  unaskedPixels?: boolean;
  scene?(stage: Stage): ScriptedNode[];
  actions?: readonly LocatorActionKind[];
  modifiers?: boolean;
  pointerActions?: readonly PointerActionKind[];
  keyboard?: boolean | 'dismissible';
  screens?: { readonly open?: boolean };
  extend?(calls: string[]): (handle: FakeHandle, step: EngineStepFactory) => EngineExtension;
  fullPage?: boolean;
  logs?: boolean;
  domClasses?: boolean;
  errors?: boolean;
  navigation?: boolean;
  navigateOnly?: boolean;
  platform?: string;
  version?: string;
  device?: boolean;
  links?: boolean;
  restartLog?: string;
  storage?: boolean;
  storageExpiresAt?: string;
  artifacts?: boolean;
  video?: boolean;
  videoLinks?: readonly string[];
  onStopVideo?(index: number): void | Promise<void>;
  onRestore?(storage: EngineStorageData): void | Promise<void>;
  onReset?(): void | Promise<void>;
  onCapture?(): void | Promise<void>;
  info?: Readonly<Record<string, string>>;
  gadget?: boolean;
  maxHandles?: number;
}

export const FAKE_APP_URL = 'http://127.0.0.1:4599';

export const FAKE_APP: FakeApp = { url: FAKE_APP_URL };

export const FAKE_STORAGE: Uint8Array<ArrayBuffer> = new TextEncoder().encode('{"ok":true}');

export interface FakeScreenMembers {
  navigate(url: string, options?: { readonly timeout?: number }): Promise<void>;
  back(options?: { readonly timeout?: number }): Promise<void>;
}

export type FakeExtension = EngineExtensionOf<ContextBase & { screen: Screen & FakeScreenMembers }>;

export interface FakeEngineHandle {
  readonly engine: Engine<FakeResource, string, FakeExtension>;
  readonly events: string[];
  readonly starts: EngineStartOptions<FakeResource>[];
  readonly opens: EngineLaunchOptions[];
  readonly operations: RecordedOperation[];
  readonly capturedStates: EngineStorageData[];
  readonly restoredStates: EngineStorageData[];
  readonly extensionCalls: string[];
  readonly screens: FakeScreens | undefined;
  callsOf(handle: number): RecordedCall[];
  callsOf<K extends RecordedCall['kind']>(handle: number, kind: K): Extract<RecordedCall, { kind: K }>[];
  emit(handle: number, event: EngineEvent): void;
  stats(): {
    starts: number;
    opens: number;
    closes: number;
    disposes: number;
    maxConcurrentHandles: number;
  };
}

const FAKE_NODE: SemanticNode = {
  ref: { id: 'node-1', revision: '' },
  role: 'button',
  name: 'Submit',
  states: { hidden: false },
};

export function createFakeEngine(behavior: FakeEngineBehavior = {}): FakeEngineHandle {
  const events: string[] = [];
  const starts: EngineStartOptions<FakeResource>[] = [];
  const opens: EngineLaunchOptions[] = [];
  const operations: RecordedOperation[] = [];
  const calls: RecordedCall[] = [];
  const capturedStates: EngineStorageData[] = [];
  const restoredStates: EngineStorageData[] = [];
  const extensionCalls: string[] = [];
  const scenes = new Map<string, Scene>();
  let openHandles = 0;
  let closes = 0;
  let maxConcurrentHandles = 0;
  let disposes = 0;
  const videoStartedAt = new Map<number, string>();

  function record(method: string, handle: { readonly index: number }, call: EngineCall): void {
    operations.push({
      method,
      handle: handle.index,
      timeoutMs: call.timeoutMs,
      abortedAtCall: call.signal.aborted,
      origin: call.origin,
      ...(call.screenId === undefined ? {} : { screen: call.screenId }),
    });
  }

  function callsOf(handle: number): RecordedCall[];
  function callsOf<K extends RecordedCall['kind']>(handle: number, kind: K): Extract<RecordedCall, { kind: K }>[];
  function callsOf(handle: number, kind?: RecordedCall['kind']): RecordedCall[] {
    return calls.filter((call) => call.handle === handle && (kind === undefined || call.kind === kind));
  }

  const screenOf = (call: EngineCall) => screens?.resolve(call.screenId);

  const sceneOf = (handle: { readonly index: number }, call: EngineCall): Scene | undefined => {
    const screen = screenOf(call);
    if (behavior.scene === undefined) return undefined;
    const ofHandle = scenes.get(String(handle.index));
    if (ofHandle === undefined) throw new Error(`no handle ${handle.index} is open`);
    if (screen === undefined || screen.first) return ofHandle;
    const key = `${handle.index}\n${screen.id}`;
    let scene = scenes.get(key);
    if (scene === undefined) {
      scene = createScene(behavior.scene, location);
      scene.open(location);
      scenes.set(key, scene);
    }
    return scene;
  };

  const shownOn = (call: EngineCall, node: SemanticNode): SemanticNode => {
    const screen = screenOf(call);
    return screen === undefined ? node : { ...node, text: screen.title };
  };

  const tree = behavior.tree ?? FAKE_NODE;
  const app = behavior.app ?? (behavior.device === true ? {} : FAKE_APP);
  let appUrl = app.url;
  let base = appUrl === undefined ? undefined : normalizeBaseUrl(appUrl);
  const location = `${FAKE_APP_URL}/`;
  const { preparedWorkers } = behavior;
  const screens = behavior.screens === undefined ? undefined : createFakeScreens({ opens: behavior.screens.open === true, record });
  let notice: ((message: string) => void) | undefined;

  const gadget = (handle: FakeHandle, step: EngineStepFactory, focused: Screen): EngineExtension => ({
    context: {
      gadget: {
        poke: step({ name: 'gadget.poke', label: (what: string) => what }, async (_call, what: string) => {
          extensionCalls.push(`poke:${what}`);
          return `poked ${what}`;
        }),
        slow: step({ name: 'gadget.slow', timeout: (options?: { timeout?: number }) => options?.timeout }, async (_call, options?: { timeout?: number }) => {
          extensionCalls.push('slow');
          await new Promise((resolve) => setTimeout(resolve, options?.timeout ?? 50));
          return 'done';
        }),
        hang: step({ name: 'gadget.hang', timeout: (options?: { timeout?: number }) => options?.timeout }, async (_call, _options?: { timeout?: number }) => {
          await new Promise(() => undefined);
        }),
        pace: step({ name: 'gadget.pace', timeout: 'test' }, async (call, ms: number) => {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, ms);
            call.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(call.signal.reason);
            }, { once: true });
          });
          return 'paced';
        }),
        checkPoked: step({ name: 'gadget.checkPoked', kind: 'assertion' }, async (_call, times: number) => {
          const poked = extensionCalls.filter((call) => call.startsWith('poke:')).length;
          if (poked !== times) throw new Error(`poked ${poked} times, expected ${times}`);
        }),
        describe(): string {
          return `gadget on handle ${handle.index}`;
        },
        frame: () => scopeScreen(focused, (expression) => ({ kind: 'custom', type: 'frame', value: '#pay', source: expression })),
        within: (selector: string, scope: Locator) => customLocator(focused, { kind: 'custom', type: 'selector', value: selector }, { within: scope, api: 'gadget.within' }),
        broken(): never {
          throw new Error('accessor broke');
        },
        knobs: {
          turn: step({ name: 'gadget.knobs.turn', label: (name: string) => name }, async (_call, name: string) => {
            extensionCalls.push(`turn:${name}`);
          }),
        },
      },
    },
    screen: (screen) => ({
      frame: () => scopeScreen(screen, (expression) => ({ kind: 'custom', type: 'frame', value: '#pay', source: expression })),
    }),
  });

  const extend = behavior.extend?.(extensionCalls);

  const operationsOf = (index: number, open: EngineLaunchOptions): Omit<EngineSessionHandle, 'dispose'> => {
    const handle = { index };
    const { info } = behavior;
    return {
      ...(info === undefined ? {} : { info: async () => info }),
      ...(behavior.onFlush === undefined
        ? {}
        : {
            async flush() {
              events.push(`flush:${index}`);
              await behavior.onFlush?.(index, open);
            },
          }),
      async observe(options, call) {
        record('observe', handle, call);
        if (options.fullPage === true && behavior.fullPage !== true) {
          throw engineFailure('UNSUPPORTED_CAPABILITY', 'the fake engine captures the viewport only');
        }
        await behavior.observe?.(call, index);
        const scene = sceneOf(handle, call);
        const captured = options.pixels === true || behavior.unaskedPixels === true ? behavior.pixels?.(options, index) : undefined;
        const listed = screens?.list() ?? [];
        const active = listed.findIndex((screen) => screen.id === screenOf(call)?.id);
        return {
          location: scene?.location ?? location,
          root: scene?.root() ?? shownOn(call, tree),
          viewport: FAKE_VIEWPORT,
          ...(listed.length >= 2 && active >= 0 ? { screens: { count: listed.length, active } } : {}),
          ...(captured?.pixels === undefined ? {} : { pixels: captured.pixels }),
        };
      },
      actions: {
        kinds: behavior.actions ?? LOCATOR_ACTION_KINDS.filter((kind) => kind !== 'swipe'),
        ...(behavior.modifiers === undefined ? {} : { modifiers: behavior.modifiers }),
      },
      ...(behavior.device === true
        ? {
            async openApp(_options: unknown, call: EngineCall) {
              record('restart', handle, call);
              calls.push({ kind: 'session', handle: index, method: 'restart' });
              sceneOf(handle, call)?.open(location);
              if (behavior.restartLog !== undefined) notice?.(behavior.restartLog);
            },
            ...(behavior.links === true
              ? {
                  async navigate({ url }: { readonly url: string }, call: EngineCall) {
                    record('navigate', handle, call);
                    if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url) && app.linkBase === undefined) {
                      throw new ConfigurationError('APP_URL_REQUIRED', `navigation to a path needs app.linkBase; the target declares none`);
                    }
                    calls.push({ kind: 'session', handle: index, method: 'navigate', url });
                    sceneOf(handle, call)?.open(url);
                    await behavior.onNavigate?.(url, index, call.screenId);
                  },
                }
              : {}),
          }
        : {
            async openApp(options: unknown, call: EngineCall) {
              if ((options as { restart?: boolean } | undefined)?.restart) {
                record('restart', handle, call);
                calls.push({ kind: 'session', handle: index, method: 'restart' });
                sceneOf(handle, call)?.close();
              }
              await this.navigate!({ url: base?.href ?? '' }, call);
            },
            async navigate({ url, options }: { readonly url: string; readonly options?: unknown }, call: EngineCall) {
              if (options !== undefined && Object.keys(options as Record<string, unknown>).length > 0) {
                throw new TestError('INVALID_ARGUMENT', `screen.navigate() has unknown option "${Object.keys(options as Record<string, unknown>)[0]}"`);
              }
              const resolved = resolveNavigationUrl(url, base).url;
              record(`navigate(${resolved})`, handle, call);
              if (screens !== undefined && screens.list().length === 0) screens.add('Main');
              calls.push({ kind: 'session', handle: index, method: 'navigate', url: resolved });
              sceneOf(handle, call)?.open(resolved);
              await behavior.onNavigate?.(resolved, index, call.screenId);
            },
            ...(behavior.navigation === true
              ? {
                  async back(call: EngineCall) {
                    record('back', handle, call);
                    calls.push({ kind: 'session', handle: index, method: 'back' });
                  },
                  async closeApp(call: EngineCall) {
                    record('closeApp', handle, call);
                    sceneOf(handle, call)?.close();
                  },
                  async reset(call: EngineCall) {
                    record('reset', handle, call);
                    await behavior.onReset?.();
                    calls.push({ kind: 'session', handle: index, method: 'reset' });
                    sceneOf(handle, call)?.close();
                  },
                }
              : {}),
          }),
      async locate(expression, call) {
        record('locate', handle, call);
        if (behavior.locate !== undefined) return behavior.locate(expression, call, index);
        return sceneOf(handle, call)?.locate(expression) ?? [shownOn(call, FAKE_NODE)];
      },
      async perform(ref, action, call) {
        record(`perform(${ref.id},${action.kind})`, handle, call);
        calls.push({ kind: 'perform', handle: index, id: ref.id, action });
        sceneOf(handle, call)?.perform(ref.id, action);
        await behavior.perform?.(ref, action, call, index);
      },
      domClasses: behavior.domClasses === true,
      ...(behavior.logs === undefined ? {} : { logs: behavior.logs }),
      ...(behavior.errors === undefined ? {} : { errors: behavior.errors }),
      ...(behavior.pointerActions === undefined
        ? {}
        : {
            pointerActions: { kinds: behavior.pointerActions },
            async performAt(point: ViewportPoint, action: PointerAction, call: EngineCall) {
              record('performAt', handle, call);
              screenOf(call);
              calls.push({ kind: 'performAt', handle: index, point, action });
            },
          }),
      ...(screens === undefined ? {} : { screens: screens.hooksFor(handle) }),
      ...(behavior.keyboard === true || behavior.keyboard === 'dismissible'
        ? {
            keyboard: {
              async type({ text, replace }: { readonly text: string; readonly replace?: boolean }, call: EngineCall) {
                record('keyboard.type', handle, call);
                calls.push({ kind: 'keyboard', handle: index, method: 'type', text, replace: replace === true });
                sceneOf(handle, call)?.type(text, replace === true);
              },
              async press({ key }: { readonly key: string }, call: EngineCall) {
                record('keyboard.press', handle, call);
                calls.push({ kind: 'keyboard', handle: index, method: 'press', text: key });
                sceneOf(handle, call)?.press(key);
              },
              ...(behavior.keyboard === 'dismissible'
                ? {
                    async dismiss(call: EngineCall) {
                      record('keyboard.dismiss', handle, call);
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(behavior.storage === true
        ? {
            storage: {
              async get(call: EngineCall) {
                record('storage.get', handle, call);
                await behavior.onCapture?.();
                const state: EngineStorageData = { data: new Blob([FAKE_STORAGE]), ...(behavior.storageExpiresAt === undefined ? {} : { expiresAt: behavior.storageExpiresAt }) };
                capturedStates.push(state);
                return state;
              },
              async set(state: EngineStorageData, call: EngineCall) {
                record('storage.set', handle, call);
                await behavior.onRestore?.(state);
                restoredStates.push(state);
              },
            },
          }
        : {}),
      ...(behavior.artifacts === true || behavior.video === true
        ? {
            artifacts: {
              async screenshot(options: { readonly fullPage?: boolean }, call: EngineCall) {
                record(`artifacts.screenshot${options.fullPage === true ? '(fullPage)' : ''}`, handle, call);
                if (options.fullPage === true && behavior.fullPage !== true) {
                  throw engineFailure('UNSUPPORTED_CAPABILITY', 'the fake engine captures the viewport only');
                }
                return new Blob([FAKE_PNG, `handle-${index}`], { type: 'image/png' });
              },
              ...(behavior.video === true
                ? {
                    async startVideo(call: EngineCall) {
                      record('artifacts.startVideo', handle, call);
                      videoStartedAt.set(index, new Date().toISOString());
                    },
                    async stopVideo(call: EngineCall) {
                      record('artifacts.stopVideo', handle, call);
                      await behavior.onStopVideo?.(index);
                      const startedAt = videoStartedAt.get(index);
                      if (startedAt === undefined) return [];
                      videoStartedAt.delete(index);
                      const links = (behavior.videoLinks ?? []).map((url) => ({ url, mediaType: 'video/mp4', startedAt }));
                      return [...links, { data: new Blob([FAKE_WEBM], { type: 'video/webm' }), startedAt }];
                    },
                  }
                : {}),
            },
          }
        : {}),
    };
  };

  const open = async (options: EngineLaunchOptions): Promise<EngineSessionHandle> => {
    if (behavior.maxHandles !== undefined && openHandles >= behavior.maxHandles) {
      throw engineFailure('UNSUPPORTED_CAPABILITY', `the fake engine holds at most ${behavior.maxHandles} handles at once`);
    }
    const index = opens.length;
    opens.push(options);
    events.push(`open:${index}`);
    openHandles += 1;
    maxConcurrentHandles = Math.max(maxConcurrentHandles, openHandles);
    if (behavior.scene !== undefined) scenes.set(String(index), createScene(behavior.scene, location));
    const self: FakeHandle = { index };
    const handleOperations = operationsOf(index, options);
    const handle: EngineSessionHandle = {
      ...handleOperations,
      ...(appUrl === undefined ? {} : { baseUrl: appUrl }),
      ...(extend === undefined && behavior.gadget !== true
        ? {}
        : {
            extend: (step: EngineStepFactory, focused: Screen): EngineExtension => {
              const own = extend?.(self, step) ?? {};
              const added = behavior.gadget === true ? gadget(self, step, focused) : {};
              const screenHooks = [own.screen, added.screen].filter((each) => each !== undefined);
              return {
                ...own,
                ...(added.context === undefined ? {} : { context: { ...own.context, ...added.context } }),
                ...(screenHooks.length === 0 ? {} : { screen: (screen: Screen, screenStep: EngineStepFactory) => Object.assign({}, ...screenHooks.map((each) => each(screen, screenStep))) as Record<string, unknown> }),
              };
            },
          }),
      async dispose() {
        openHandles -= 1;
        closes += 1;
        events.push(`close:${index}`);
        for (const [key, scene] of scenes) {
          if (key !== String(index) && !key.startsWith(`${index}\n`)) continue;
          scene.dispose();
          scenes.delete(key);
        }
        await behavior.onClose?.(index);
      },
    };
    try {
      await behavior.onOpen?.(options, index);
    } catch (cause) {
      await handle.dispose({ signal: options.signal });
      throw cause;
    }
    if (behavior.navigateOnly) delete handle.openApp;
    return handle;
  };

  const engine = defineEngine<FakeResource, string, FakeExtension, object, EngineRuntime<FakeExtension>>({
    name: 'fake',
    version: behavior.version ?? '1.0.0',
    platform: behavior.platform ?? 'fake',
    ...(app.service === undefined ? {} : { service: app.service }),
    appIdentity: () => app.service === undefined ? app.bundleId ?? app.url ?? 'fake' : `service:${app.service}`,
    ...(preparedWorkers === undefined
      ? {}
      : {
          async provision() {
            events.push('prepare');
            await behavior.onPrepare?.();
            return {
              resources: Array.from({ length: preparedWorkers }, (_, slot) => ({ slot })),
              async dispose(options: EngineDisposeOptions) {
                events.push('prepare.dispose');
                await behavior.onPrepareDispose?.(options);
              },
            };
          },
        }),
    async start(options) {
      events.push('start');
      starts.push(options);
      if (app.service !== undefined) {
        const value = options.services?.[app.service];
        const url = typeof value === 'object' && value !== null ? Reflect.get(value, 'url') : undefined;
        if (typeof url !== 'string') throw new Error(`the fake engine needs service "${app.service}" to yield a url`);
        appUrl = url;
        base = normalizeBaseUrl(url);
      }
      notice = (message) => options.onEvent({ type: 'notice', message });
      await behavior.onStart?.(options);
      return {
        launch: open as (options: EngineLaunchOptions) => Promise<EngineSessionHandle<FakeExtension>>,
        async dispose(disposeOptions) {
          disposes += 1;
          events.push('dispose');
          await behavior.onDispose?.(disposeOptions);
        },
      };
    },
  });

  return {
    engine,
    events,
    starts,
    opens,
    operations,
    capturedStates,
    restoredStates,
    extensionCalls,
    screens,
    callsOf,
    emit: (handle, event) => opens[handle]?.onEvent?.(event),
    stats: () => ({
      starts: starts.length,
      opens: opens.length,
      closes,
      disposes,
      maxConcurrentHandles,
    }),
  };
}
