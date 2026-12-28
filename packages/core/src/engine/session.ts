import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  asEngineError,
  ConfigurationError,
  errorMessage,
  isE2EError,
  TestError,
} from '../internal/errors.ts';
import { baseMediaType, writeBlob } from '../internal/blob.ts';
import { requireKey } from '../internal/keys.ts';
import { isFileBase, leftFileApp, normalizeBaseUrl, type NormalizedBaseUrl } from '../internal/urls.ts';
import { pollDelay, sleep, withAbort } from '../internal/time.ts';
import { registerProviderKeys } from '../run/secrecy.ts';
import { screenPixels } from './screen-pixels.ts';
import type {
  Engine,
  EngineDisposeOptions,
  EngineEvent,
  EngineLaunchOptions,
  EngineScreen,
  EngineScreenList,
  EngineScreenshotOptions,
  EngineSessionHandle,
  EngineSnapshot,
  EngineStepFactory,
  EngineStorageData,
  EngineRuntime,
  VideoSegment,
} from './index.ts';
import { FIRST_SCREEN, type EngineCall } from './contract.ts';
import { MAX_UNSETTLED, PendingErrors } from './pending-errors.ts';
import { checkExtension, checkIntersection, checkStorage, handleShapeProblem, withScreenSteps } from './results.ts';
import { acceptLogEvent, appLogEntry, logEventEntry, createAppLogRoute, createDownloadRoute, createEnvironmentFacts, normalizeNetworkEvent, redactHeardEvent, tell, type LogEvent } from './session-routes.ts';
import { callAborted, engineCall, raceAbort } from './timing.ts';
import {
  EngineError,
  type GrammarVerb,
  type LocatorActionKind,
  type NodeRef,
  type Observation,
  type PointerActionKind,
  type SemanticNode,
  type SessionApp,
  type SessionArtifacts,
  type SessionVideoSegment,
  type SessionCall,
  type TargetSession,
} from './surface.ts';

export interface HandleSessionOptions {
  readonly engine: Engine;
  readonly targetName: string;
  readonly artifactsDir: string;
  readonly traced?: boolean;
  readonly onTiming?: EngineLaunchOptions['onTiming'];
  readonly onEvent?: ((event: SessionEvent) => void) | undefined;
  readonly redact?: ((text: string) => string) | undefined;
}

/**
 * What the engine or the app did on its own, as a program's `onEvent` hears
 * it: an engine event other than a download or a snapshot, a `console` or
 * `pageError` one as the app log takes it.
 */
export type SessionEvent = Extract<EngineEvent, { readonly type: 'notice' | 'network' | 'system' | 'navigation' | 'error' }> | LogEvent;

export interface HandleSessionOpenOptions {
  readonly overrides?: object;
  readonly id?: string;
  readonly signal: AbortSignal;
}

export interface HandleSession {
  readonly session: TargetSession;
  readonly open: (runtime: EngineRuntime, options: HandleSessionOpenOptions) => Promise<void>;
}

function isEngineSnapshot(value: unknown): value is EngineSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const { root, viewport } = value as Partial<Record<keyof EngineSnapshot, unknown>>;
  return typeof root === 'object' && root !== null && typeof (root as SemanticNode).ref?.id === 'string' && typeof viewport === 'object' && viewport !== null;
}

const MAX_LOCATED_REFS = 2048;

const LOCATE_REVISION_PREFIX = 'l';
const OBSERVE_REVISION_PREFIX = 'b';
const SCREEN_REVISION_PREFIX = 's';

const INFO_BUDGET_MS = 5000;

function stampRevision(node: SemanticNode, revision: string): SemanticNode {
  return {
    ...node,
    ref: { id: node.ref.id, revision },
    ...(node.children === undefined
      ? {}
      : { children: node.children.map((child) => stampRevision(child, revision)) }),
  };
}

function normalize(cause: unknown, label: string): never {
  if (isE2EError(cause) || asEngineError(cause) !== undefined) {
    throw cause;
  }
  throw new EngineError('ENGINE_FAILURE', `${label} failed: ${errorMessage(cause)}`, {
    retryable: false,
    cause,
  });
}

const KINDS_BY_VERB: readonly (readonly [GrammarVerb, readonly LocatorActionKind[]])[] = [
  ['tap', ['tap']],
  ['doubleTap', ['doubleTap']],
  ['longPress', ['longPress']],
  ['secondaryTap', ['secondaryTap']],
  ['hover', ['hover']],
  ['type', ['fill']],
  ['typeSecret', ['fill']],
  ['press', ['press']],
  ['select', ['selectOption']],
  ['check', ['check', 'uncheck']],
  ['scroll', ['swipe']],
  ['scrollTo', ['scrollIntoView']],
  ['scrollUntil', ['swipe']],
  ['drag', ['dragTo']],
  ['upload', ['setInputFiles']],
];

function leftSince(operation: EngineCall, startedMs: number): EngineCall {
  const timeoutMs = operation.timeoutMs - (Date.now() - startedMs);
  if (timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', 'the first engine call spent the whole budget; nothing was sent', { retryable: false });
  return { ...operation, timeoutMs };
}

async function retryListing(list: (operation: EngineCall) => Promise<EngineScreenList>, operation: EngineCall): Promise<EngineScreenList> {
  const startedMs = Date.now();
  let spentMs = 0;
  for (;;) {
    try {
      return await list(spentMs === 0 ? operation : { ...operation, timeoutMs: operation.timeoutMs - spentMs });
    } catch (cause) {
      const elapsedMs = Date.now() - startedMs;
      const wait = pollDelay(elapsedMs);
      if (asEngineError(cause)?.retryable !== true || operation.timeoutMs - elapsedMs <= wait) throw cause;
      await sleep(wait, operation.signal);
      spentMs = Date.now() - startedMs;
    }
  }
}

function declaredVerbs(engine: EngineSessionHandle): ReadonlySet<GrammarVerb> {
  const verbs = new Set<GrammarVerb>();
  const kinds = new Set(engine.actions?.kinds ?? []);
  for (const [verb, required] of KINDS_BY_VERB) {
    if (required.every((kind) => kinds.has(kind))) verbs.add(verb);
  }
  const pointer = engine.pointerActions?.kinds ?? [];
  if (pointer.includes('tap')) verbs.add('tapAt');
  if (pointer.includes('hover')) verbs.add('hoverAt');
  if (pointer.includes('dragTo')) verbs.add('dragAt');
  if (pointer.includes('swipeTo')) verbs.add('swipeAt');
  if (engine.back !== undefined) verbs.add('back');
  if (engine.resize !== undefined) verbs.add('resize');
  if (engine.screens !== undefined) {
    verbs.add('switchTab');
    verbs.add('closeTab');
  }
  if (engine.keyboard !== undefined) {
    verbs.add('typeText');
    verbs.add('pressKey');
    if (engine.keyboard.dismiss !== undefined) verbs.add('dismissKeyboard');
  }
  if (engine.navigate !== undefined) verbs.add('navigate');
  return verbs;
}

function observedTabs(screens: EngineSnapshot['screens']): { readonly count: number; readonly active: number } | undefined {
  if (typeof screens !== 'object' || screens === null) return undefined;
  const { count, active } = screens;
  if (!Number.isSafeInteger(count) || count < 2) return undefined;
  if (!Number.isSafeInteger(active) || active < 0 || active >= count) return undefined;
  return { count, active };
}

function fileLabel(label: string | undefined, fallback: string): string {
  return (label ?? fallback).replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64).replace(/^\.+/, '') || fallback;
}

const ACTIVE_SCREEN = '';

export function createHandleSession(options: HandleSessionOptions): HandleSession {
  const { engine, targetName, artifactsDir } = options;
  let handle: EngineSessionHandle | undefined;
  let declared: Declared = NOTHING_DECLARED;
  let revision = 0;
  interface ScreenMemory {
    root: NodeRef | undefined;
    readonly located: Map<string, string>;
  }
  const memories = new Map<string, ScreenMemory>();
  const memory = (operation: EngineCall): ScreenMemory => {
    const key = operation.screenId ?? ACTIVE_SCREEN;
    let held = memories.get(key);
    if (held === undefined) {
      held = { root: undefined, located: new Map() };
      memories.set(key, held);
    }
    return held;
  };

  const forgetClosedScreens = ({ screens: listed, primaryId }: EngineScreenList): void => {
    const open = new Set(listed.map((screen) => screen.id));
    if (primaryId !== undefined && open.has(primaryId)) open.add(FIRST_SCREEN);
    for (const key of memories.keys()) {
      if (key !== ACTIVE_SCREEN && !open.has(key)) memories.delete(key);
    }
  };
  const checkScreen = (screen: EngineScreen): EngineScreen => {
    if (screen.id === FIRST_SCREEN) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `engine ${engine.name} reported a screen with the id "${FIRST_SCREEN}", which names the first screen wherever a screen id goes and is never an id; the engine must give the screen another id`,
        { retryable: false },
      );
    }
    return screen;
  };

  const unsupported = (what: string): never => {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `target "${targetName}" has no engine capability for ${what}: the handle engine ${engine.name} opened does not implement it`,
    );
  };

  const requireHandle = (): EngineSessionHandle => {
    if (ended || handle === undefined) throw new EngineError('INVALID_STATE', `the session on target "${targetName}" has no open handle`, { retryable: false });
    return handle;
  };

  const guard =
    <Owner, A extends unknown[], R>(
      what: string,
      receiver: (current: EngineSessionHandle) => Owner | undefined,
      member: (owner: Owner) => ((...args: [...A, EngineCall]) => Promise<R>) | undefined,
      { steps = true, read, bound = false }: { steps?: boolean; bound?: boolean; read?: (result: R) => Promise<R> } = {},
    ) =>
    async (operation: SessionCall, ...args: A): Promise<R> => {
      const owner = receiver(requireHandle());
      if (owner === undefined) return unsupported(what);
      const invoke = member(owner);
      if (invoke === undefined) return unsupported(what);
      const step = steps && operation.diagnostic !== true;
      if (step) pending.throwFirst();
      const { call, done } = engineCall(operation);
      try {
        const run = () => Reflect.apply(invoke, owner, [...args, call]);
        const result = await (bound ? raceAbort(run, call.signal, what) : run());
        return read === undefined ? result : await read(result);
      } catch (cause) {
        if (step) pending.throwOver(cause, operation.signal);
        return normalize(cause, what);
      } finally {
        done();
      }
    };

  const pendingFirst =
    (step: EngineStepFactory): EngineStepFactory =>
    (stepOptions, run) => {
      const verifies = stepOptions.verifies ?? stepOptions.kind === 'assertion';
      return step(stepOptions, (call, ...args) => pending.step(call, (watched) => run(watched, ...args), verifies));
    };

  let locateRevision = 0;

  const stale = (ref: NodeRef): EngineError =>
    new EngineError('NODE_STALE', `node ${ref.id} is stale; re-resolve`, { retryable: true });

  const rejectSupersededLocate = (ref: NodeRef, operation: EngineCall): void => {
    if (!ref.revision.startsWith(LOCATE_REVISION_PREFIX)) return;
    const known = memory(operation).located.get(ref.id);
    if (known !== undefined && known !== ref.revision) throw stale(ref);
  };

  const onHandle = (current: EngineSessionHandle) => current;
  /* oxlint-disable typescript/unbound-method -- guard reads each member once and calls it on its owner with Reflect.apply */
  const listScreensRaw = guard('screens', (h) => h.screens, (screens) => screens.list, { bound: true });
  const focusScreenRaw = guard('screens', (h) => h.screens, (screens) => screens.focus);
  const closeScreenRaw = guard('screens', (h) => h.screens, (screens) => screens.close);
  const openScreenRaw = guard('opening a screen', (h) => h.screens, (screens) => screens.open);
  const screenTitle = guard('screen title', (h) => h.screens, (screens) => screens.title, { bound: true });
  const locateRaw = guard('locators (screen)', onHandle, (h) => h.locate);
  const observeRaw = guard('observation', onHandle, (h) => h.observe);
  const viewportIntersectionRaw = guard('viewport geometry (toBeInViewport)', onHandle, (h) => h.measureViewportIntersection);
  const performRaw = guard('actions', onHandle, (h) => h.perform);
  const performAtRaw = guard('point actions', onHandle, (h) => h.performAt);
  const screenshotRaw = guard('screenshots', (h) => h.artifacts, (artifacts) => artifacts.screenshot);
  const navigateRaw = guard('navigation', onHandle, (h) => h.navigate);
  const storageGetRaw = guard('storage read', (h) => h.storage, (storage) => storage.get, {
    read: (state) => inMemory(checkStorage(state, engine.name)),
  });
  const storageSetRaw = guard('storage restore', (h) => h.storage, (storage) => storage.set);
  const typeRaw = guard('keyboard input', (h) => h.keyboard, (keyboard) => keyboard.type);
  const pressRaw = guard('keyboard input', (h) => h.keyboard, (keyboard) => keyboard.press);
  const startVideoRaw = guard('video recording', (h) => h.artifacts, (artifacts) => artifacts.startVideo);
  const stopVideoRaw = guard('video recording', (h) => h.artifacts, (artifacts) => artifacts.stopVideo, { steps: false });
  const flushRaw = guard('flushing background handlers', onHandle, (h) => h.flush, { steps: false });
  const infoRaw = guard('handle facts', onHandle, (h) => h.info, { steps: false });
  const resizeRaw = guard('viewport resizing', onHandle, (h) => h.resize);
  const openAppRaw = guard('opening the app', onHandle, (h) => h.openApp, { bound: true });
  const closeAppRaw = guard('closing the app', onHandle, (h) => h.closeApp);
  const backRaw = guard('back navigation', onHandle, (h) => h.back);
  const resetRaw = guard('app state reset', onHandle, (h) => h.reset);
  const screenUrlRaw = guard('screen URL', (h) => h.screens, (screens) => screens.url, { bound: true });
  const dismissRaw = guard('keyboard dismissal', (h) => h.keyboard, (keyboard) => keyboard.dismiss);
  /* oxlint-enable typescript/unbound-method */

  const readFacts = async (signal: AbortSignal): Promise<void> => {
    if (handle?.info === undefined || ended) return;
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(INFO_BUDGET_MS)]);
    const facts = await raceAbort(() => infoRaw({ signal: bounded, timeoutMs: INFO_BUDGET_MS, origin: 'test' }), bounded, 'reading handle facts').catch(() => undefined);
    if (facts !== undefined) environment.push(facts);
  };

  const screenAt = async (index: number, operation: EngineCall): Promise<EngineScreen> => {
    const { screens: listed } = await listScreensRaw(operation);
    const screen = Number.isSafeInteger(index) ? listed[index] : undefined;
    if (screen === undefined) throw new TestError('ACTION_FAILED', `there is no tab ${String(index + 1)}: ${String(listed.length)} ${listed.length === 1 ? 'is' : 'are'} open`);
    return checkScreen(screen);
  };

  let tabCloses: Promise<void> = Promise.resolve();
  const closeTab = async (index: number, operation: EngineCall): Promise<void> => {
    const startedMs = Date.now();
    const ahead = tabCloses;
    const turn = (async () => {
      const { call, done } = engineCall(operation);
      try {
        const { signal } = call;
        await withAbort(ahead, signal, () => (signal.reason instanceof EngineError ? signal.reason : new EngineError('CANCELLED', 'closing a tab cancelled', { retryable: false })));
      } finally {
        done();
      }
      const { screens: listed } = await listScreensRaw(leftSince(operation, startedMs));
      if (listed.length <= 1) throw new TestError('ACTION_FAILED', 'the last open tab cannot be closed');
      const screen = Number.isSafeInteger(index) ? listed[index] : undefined;
      if (screen === undefined) throw new TestError('ACTION_FAILED', `there is no tab ${String(index + 1)}: ${String(listed.length)} are open`);
      await closeScreenRaw(leftSince(operation, startedMs), { id: checkScreen(screen).id });
      memories.delete(screen.id);
    })();
    tabCloses = Promise.allSettled([ahead, turn]).then(() => undefined);
    await turn;
  };

  const app: SessionApp = {
    get hasOpen() {
      return handle?.openApp !== undefined;
    },
    open: openAppRaw,
    close: closeAppRaw,
    navigate: (url, operation, extra) => navigateRaw(operation, extra === undefined ? { url } : { url, options: extra }),
    back: backRaw,
    resize: (size, operation) => resizeRaw(operation, size),
    async switchTab(index, operation) {
      const startedMs = Date.now();
      const { id } = await screenAt(index, operation);
      await focusScreenRaw(leftSince(operation, startedMs), { id });
    },
    closeTab,
    reset: resetRaw,
  };

  let screenshots = 0;
  let videos = 0;
  const stopVideo = async (operation: EngineCall, stopOptions?: { readonly discard?: boolean }): Promise<readonly SessionVideoSegment[]> => {
    const segments: readonly VideoSegment[] = await stopVideoRaw(operation);
    const written: SessionVideoSegment[] = [];
    for (const segment of segments) {
      if (!('data' in segment)) {
        written.push(segment);
        continue;
      }
      if (!(segment.data instanceof Blob)) throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} answered stopVideo with a segment whose data is not a Blob`, { retryable: false });
      if (stopOptions?.discard === true) continue;
      videos += 1;
      const relative = path.join('video', `${String(videos).padStart(3, '0')}${baseMediaType(segment.data) === 'video/mp4' ? '.mp4' : '.webm'}`);
      try {
        await mkdir(path.join(artifactsDir, 'video'), { recursive: true });
        await writeBlob(path.join(artifactsDir, relative), segment.data, { signal: operation.signal });
      } catch (cause) {
        await Promise.all(
          written.flatMap((entry) => 'path' in entry ? [rm(path.join(artifactsDir, entry.path), { force: true }).catch(() => undefined)] : []),
        );
        throw cause;
      }
      written.push({ path: relative, startedAt: segment.startedAt });
    }
    return written;
  };
  const startVideo = (operation: SessionCall): Promise<void> => startVideoRaw(operation);
  const screenshot = async (label: string | undefined, operation: SessionCall, screenshotOptions?: EngineScreenshotOptions): Promise<string> => {
    const png = await screenshotRaw(operation, screenshotOptions ?? {});
    if (!(png instanceof Blob) || png.size === 0) throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} answered a screenshot with something other than a non-empty PNG Blob`, { retryable: false });
    const bytes = new Uint8Array(await png.arrayBuffer());
    screenshots += 1;
    const named = label === undefined || options.redact === undefined ? label : options.redact(label);
    const relative = path.join('screenshots', `${String(screenshots).padStart(3, '0')}-${fileLabel(named, 'screenshot')}.png`);
    await mkdir(path.join(artifactsDir, 'screenshots'), { recursive: true });
    await writeFile(path.join(artifactsDir, relative), bytes);
    return relative;
  };
  const artifacts: SessionArtifacts = {
    get screenshot() {
      return handle?.artifacts === undefined ? undefined : screenshot;
    },
    get startVideo() {
      return declared.video ? startVideo : undefined;
    },
    get stopVideo() {
      return declared.video ? stopVideo : undefined;
    },
  };

  let ended = false;
  let screenSink: ((observation: Observation) => void) | undefined;
  let screenRevision = 0;
  const traced = options.traced === true;
  const showScreen = (observation: Observation): void => {
    if (!traced) return;
    try {
      screenSink?.(observation);
    } catch {
    }
  };
  const appLog = createAppLogRoute();
  const downloads = createDownloadRoute((cause) => {
    if (unkeptDownloads.length < MAX_UNSETTLED) unkeptDownloads.push(cause);
  });
  const environment = createEnvironmentFacts();
  const pending = new PendingErrors();
  const unkeptDownloads: unknown[] = [];

  let closing: Promise<void> | undefined;
  const disposeHandle = async (operation: EngineCall): Promise<void> => {
    if (handle === undefined) return;
    const current = handle;
    const { call, done } = engineCall(operation);
    let unkept: { readonly failure: unknown } | undefined;
    try {
      try {
        await raceAbort(downloads.settled(), call.signal, 'keeping the session\'s downloads');
      } catch (cause) {
        unkept = { failure: cause };
      }
      try {
        await current.dispose({ signal: call.signal, timeoutMs: call.timeoutMs });
      } catch (cause) {
        normalize(cause, 'disposing the handle');
      }
    } finally {
      done();
    }
    if (unkept !== undefined) throw unkept.failure;
  };

  const pushScreen = (snapshot: EngineSnapshot): void => {
    if (screenSink === undefined || !isEngineSnapshot(snapshot) || snapshot.treeUnavailable === true || leftFileApp(snapshot.location, declared.baseUrl) !== undefined) return;
    screenRevision += 1;
    const minted = `${SCREEN_REVISION_PREFIX}${screenRevision}`;
    showScreen({
      kind: 'semantic',
      root: { ...snapshot.root.ref, revision: minted },
      revision: minted,
      capturedAt: new Date().toISOString(),
      ...(snapshot.location === undefined ? {} : { location: snapshot.location }),
      viewport: snapshot.viewport,
      tree: stampRevision(snapshot.root, minted),
      truncated: snapshot.truncated === true,
    });
  };

  const redacted = <T extends SessionEvent>(event: T): T => {
    if (options.redact === undefined) {
      return event;
    }

    registerProviderKeys(process.env);
    return redactHeardEvent(event, options.redact);
  };
  const tellRedacted = (event: SessionEvent): void => {
    if (options.onEvent !== undefined) tell(options.onEvent, event);
  };
  const hear = (event: SessionEvent): void => {
    if (options.onEvent !== undefined) tellRedacted(redacted(event));
  };
  const route = (event: EngineEvent): void => {
    if (typeof event !== 'object' || event === null) return;
    switch (event.type) {
      case 'notice': {
        const message: unknown = event.message;
        hear({ type: 'notice', message: String(message) });
        return;
      }
      case 'error':
        pending.report(event.error);
        hear({ type: 'error', error: event.error });
        return;
      case 'console':
      case 'pageError': {
        const accepted = acceptLogEvent(event);
        if (accepted === undefined) return;
        const safe = redacted(accepted);
        appLog.push(logEventEntry(safe));
        tellRedacted(safe);
        return;
      }
      case 'network': {
        const { responseBody: _body, ...withoutBody } = event;
        const keepsBody = traced && typeof event.status === 'number' && event.status >= 400;
        const safe = redacted(keepsBody ? event : withoutBody);
        if (traced) {
          const normalized = normalizeNetworkEvent(safe);
          if (normalized !== undefined) appLog.network(normalized);
        } else {
          const entry = appLogEntry(safe);
          if (entry !== undefined) appLog.push(options.redact === undefined ? entry : { ...entry, text: options.redact(entry.text) });
        }
        tellRedacted(safe);
        return;
      }
      case 'system': {
        const safe = redacted(event);
        const entry = appLogEntry(safe);
        if (entry !== undefined) appLog.push(options.redact === undefined ? entry : { ...entry, text: options.redact(entry.text) });
        tellRedacted(safe);
        return;
      }
      case 'navigation': {
        const safe = redacted(event);
        appLog.navigated(safe.line);
        tellRedacted(safe);
        return;
      }
      case 'download':
        if (!(event.data instanceof Blob)) return;
        downloads.push({ data: event.data, ...(typeof event.suggestedFilename === 'string' ? { suggestedFilename: event.suggestedFilename } : {}) });
        return;
      case 'snapshot':
        if (traced) pushScreen(event.snapshot);
        return;
    }
  };

  const listWindows = async (operation: SessionCall): Promise<EngineScreenList> => {
    const list = await retryListing(listScreensRaw, operation);
    const listed = list.screens.map(checkScreen);
    forgetClosedScreens(list);
    const first = listed.findIndex((screen) => screen.id === list.primaryId);
    return first <= 0 ? list : { ...list, screens: [listed[first]!, ...listed.slice(0, first), ...listed.slice(first + 1)] };
  };

  const captureState = (operation: EngineCall): Promise<EngineStorageData> => storageGetRaw(operation);
  const restoreState = (state: EngineStorageData, operation: SessionCall): Promise<void> => storageSetRaw(operation, state);

  const session: TargetSession = {
    get baseUrl() { return declared.baseUrl; },
    get fileApp() { return declared.fileApp; },
    get hasObserve() { return declared.hasObserve; },
    get verbs() {
      return declared.verbs;
    },
    get actions() {
      return declared.actions;
    },
    get pointerActions() {
      return declared.pointerActions;
    },
    get tapModifiers() {
      return handle?.actions?.modifiers === true;
    },
    get domClasses() {
      return handle?.domClasses === true;
    },
    get reportsLogs() {
      return handle?.logs === true;
    },
    get reportsErrors() {
      return handle?.errors === true;
    },
    get measuresViewport() {
      return handle?.measureViewportIntersection !== undefined;
    },
    app,
    artifacts,
    appLog,
    screens: {
      traced,
      push: pushScreen,
      route(sink) {
        screenSink = sink;
      },
    },
    environment,
    downloads,
    throwPending: () => pending.throwFirst(),
    verify: (operation, run) => pending.step(operation, run, true),
    get captureState() {
      return handle?.storage === undefined ? undefined : captureState;
    },
    get restoreState() {
      return handle?.storage === undefined ? undefined : restoreState;
    },
    async observe(operation, observeOptions) {
      const automated = observeOptions?.automated === true;
      const pixelsAllowed = !automated || !declared.fileApp;
      const requested = pixelsAllowed && observeOptions?.pixels === true;
      const fallback = pixelsAllowed && observeOptions?.pixelFallback === true;
      const snapshot = await observeRaw(operation, {
        ...(requested ? { pixels: true } : {}),
        ...(fallback ? { pixelFallback: true } : {}),
        ...(observeOptions?.comparable === true ? { comparable: true } : {}),
        ...(observeOptions?.fullPage === true ? { fullPage: true } : {}),
        ...(observeOptions?.scale === undefined ? {} : { scale: observeOptions.scale }),
      });
      if (operation.signal.aborted) throw callAborted(operation.signal, 'observation');
      const withheld = leftFileApp(snapshot.location, declared.baseUrl);
      if (withheld !== undefined && automated) {
        throw new ConfigurationError('POLICY_DENIED', withheld);
      }
      const tabs = observedTabs(snapshot.screens);
      const minted = `${OBSERVE_REVISION_PREFIX}${revision + 1}`;
      const metadata = {
        root: { ...snapshot.root.ref, revision: minted },
        revision: minted,
        capturedAt: new Date().toISOString(),
        ...(withheld === undefined ? {} : { withheld }),
        ...(snapshot.location === undefined ? {} : { location: snapshot.location }),
        ...(tabs === undefined ? {} : { tabs }),
        viewport: snapshot.viewport,
      };
      if (snapshot.treeUnavailable === true) {
        if (!fallback || snapshot.pixels === undefined) {
          throw new TestError('UNSUPPORTED_CAPABILITY', 'unavailable semantics require permitted fallback pixels');
        }
        if (Object.keys(snapshot.root).some((key) => key !== 'ref')) {
          throw new EngineError('INVALID_STATE', 'an unavailable semantic tree must contain only the stable root reference', { retryable: false });
        }
        const pixels = screenPixels(snapshot.pixels, snapshot.viewport);
        memory(operation).located.clear();
        revision += 1;
        memory(operation).root = metadata.root;
        return { ...metadata, kind: 'pixels', pixels };
      }
      const pixels = pixelsAllowed && snapshot.pixels !== undefined ? screenPixels(snapshot.pixels, snapshot.viewport) : undefined;
      revision += 1;
      memory(operation).root = metadata.root;
      const observation: Observation = {
        ...metadata,
        kind: 'semantic',
        tree: stampRevision(snapshot.root, minted),
        truncated: snapshot.truncated === true,
        ...(snapshot.keyboardVisible === undefined ? {} : { keyboardVisible: snapshot.keyboardVisible }),
        ...(pixels === undefined ? {} : { pixels }),
      };
      if (withheld === undefined) showScreen(observation);
      return observation;
    },
    async locateNodes(expression, operation) {
      const nodes = await locateRaw(operation, expression);
      const visible = expression.kind === 'query' && expression.query.visible === true;
      locateRevision += 1;
      const locateRev = `${LOCATE_REVISION_PREFIX}${locateRevision}`;
      const stamped: SemanticNode[] = [];
      const { located } = memory(operation);
      for (const node of nodes) {
        if (visible && node.states?.hidden === true) continue;
        const { children: _children, ...match } = node;
        match.ref = { id: node.ref.id, revision: locateRev };
        stamped.push(match);
        located.delete(node.ref.id);
        located.set(node.ref.id, locateRev);
      }
      const keep = Math.max(MAX_LOCATED_REFS, stamped.length);
      for (const oldest of located.keys()) {
        if (located.size <= keep) break;
        located.delete(oldest);
      }
      return stamped;
    },
    async viewportIntersection(ref, operation) {
      rejectSupersededLocate(ref, operation);
      return checkIntersection(await viewportIntersectionRaw(operation, ref), engine.name);
    },
    async perform(ref, action, operation) {
      if (!declared.actions.has(action.kind)) unsupported(`the "${action.kind}" action`);
      let sent = action;
      if ('modifiers' in action && action.modifiers !== undefined && !session.tapModifiers) {
        if (action.modifiers.length > 0) unsupported(`modifiers on the "${action.kind}" action`);
        const { modifiers: _none, ...rest } = action;
        sent = rest;
      }
      if (action.kind === 'press') requireKey(action.key);
      rejectSupersededLocate(ref, operation);
      if (action.kind === 'dragTo') rejectSupersededLocate(action.target, operation);
      await performRaw(operation, ref, sent);
    },
    async swipe(swipe, operation) {
      if (!declared.actions.has('swipe')) unsupported('swipe gestures');
      const { root } = memory(operation);
      if (root !== undefined) return performRaw(operation, root, swipe);
      const startedMs = Date.now();
      const observed = (await session.observe(operation)).root;
      await performRaw(leftSince(operation, startedMs), observed, swipe);
    },
    async rootRef(operation) {
      return memory(operation).root ?? (await session.observe(operation)).root;
    },
    async performAt(point, action, operation) {
      if (!declared.pointerActions.has(action.kind)) unsupported(`the "${action.kind}" action at a point`);
      await performAtRaw(operation, point, action);
    },
    windows: {
      get addressable() {
        return handle?.screens !== undefined;
      },
      get opens() {
        return handle?.screens?.open !== undefined;
      },
      list: listWindows,
      focus: (id, operation) => focusScreenRaw(operation, { id }),
      async close(id, operation) {
        await closeScreenRaw(operation, { id });
        memories.delete(id);
      },
      open: async (operation) => checkScreen(await openScreenRaw(operation)),
      get hasUrl() {
        return handle?.screens?.url !== undefined;
      },
      url: screenUrlRaw,
      async title(operation) {
        if (handle?.screens?.title !== undefined) return screenTitle(operation);
        const listed = await listWindows(operation);
        const { screenId } = operation;
        const id = screenId === FIRST_SCREEN ? listed.primaryId : screenId ?? listed.activeId;
        const found = listed.screens.find((each) => each.id === id);
        if (found === undefined) throw new TestError('ACTION_FAILED', 'the screen has closed; context.screens() lists the open ones');
        return found.title;
      },
    },
    keyboard: {
      type: (text, typeOptions, operation) => typeRaw(operation, { text, ...(typeOptions.replace ? { replace: true } : {}) }),
      press: (key, operation) => {
        requireKey(key);
        return pressRaw(operation, { key });
      },
      dismiss: dismissRaw,
    },
    async settle(operation, settlement) {
      let flushed: { readonly failure: unknown } | undefined;
      if (handle?.flush !== undefined && !pending.waiting) {
        try {
          await flushRaw(operation);
        } catch (cause) {
          flushed = { failure: cause };
        }
      }
      await downloads.settled();
      if (settlement?.refreshFacts !== false) await readFacts(operation.signal);
      const reported = pending.drain();
      if (reported !== undefined) throw reported.error;
      if (unkeptDownloads.length > 0) throw unkeptDownloads.shift();
      if (flushed !== undefined) throw flushed.failure;
    },
    extend(step, screen) {
      const current = requireHandle();
      if (current.extend === undefined) return undefined;
      const extension = checkExtension(current.extend(pendingFirst(step), screen), engine.name);
      return withScreenSteps(extension, pendingFirst);
    },
    close(operation) {
      ended = true;
      closing ??= disposeHandle(operation);
      return closing;
    },
  };

  return {
    session,
    async open(runtime, openOptions) {
      if (ended) throw new EngineError('INVALID_STATE', `the session on target "${targetName}" is already closed`, { retryable: false });
      if (handle !== undefined) throw new EngineError('INVALID_STATE', `the session on target "${targetName}" is already open`, { retryable: false });
      let opened: unknown;
      try {
        opened = await runtime.launch({
          ...(openOptions.overrides === undefined ? {} : { overrides: openOptions.overrides }),
          ...(openOptions.id === undefined ? {} : { id: openOptions.id }),
          ...(traced ? { traced: true } : {}),
          ...(options.onTiming === undefined ? {} : { onTiming: options.onTiming }),
          onEvent: route,
          signal: openOptions.signal,
        });
      } catch (cause) {
        return normalize(cause, `opening a handle on engine ${engine.name}`);
      }
      if (typeof opened !== 'object' || opened === null || typeof (opened as { dispose?: unknown }).dispose !== 'function') {
        throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} launched a handle without dispose()`, { retryable: false });
      }
      const opening = opened as EngineSessionHandle;
      if (ended) {
        await disposeLate(opening);
        throw new EngineError('INVALID_STATE', `the session on target "${targetName}" closed while its handle was opening`, { retryable: false });
      }
      handle = opening;
      let problem: string | undefined;
      try {
        problem = handleShapeProblem(opening);
      } catch (cause) {
        problem = `could not be read: ${errorMessage(cause)}`;
      }
      if (problem !== undefined) {
        throw new EngineError('ENGINE_FAILURE', `engine ${engine.name} opened a handle that ${problem}`, { retryable: false });
      }
      declared = declaredOf(opening, engine.name);
      await readFacts(openOptions.signal);
      if (ended) {
        throw new EngineError('INVALID_STATE', `the session on target "${targetName}" closed while its handle was opening`, { retryable: false });
      }
    },
  };
}

interface Declared {
  readonly baseUrl: NormalizedBaseUrl | undefined;
  readonly fileApp: boolean;
  readonly hasObserve: boolean;
  readonly verbs: ReadonlySet<GrammarVerb>;
  readonly actions: ReadonlySet<LocatorActionKind>;
  readonly pointerActions: ReadonlySet<PointerActionKind>;
  readonly video: boolean;
}

const NOTHING_DECLARED: Declared = { baseUrl: undefined, fileApp: true, hasObserve: false, verbs: new Set(), actions: new Set(), pointerActions: new Set(), video: false };

function declaredOf(handle: EngineSessionHandle, engineName: string): Declared {
  const { baseUrl } = handle;
  if (baseUrl !== undefined && (typeof baseUrl !== 'string' || baseUrl.trim() === '')) {
    throw new EngineError('ENGINE_FAILURE', `engine ${engineName} opened a handle whose baseUrl is not a non-empty string`, { retryable: false });
  }
  let base: NormalizedBaseUrl | undefined;
  if (baseUrl !== undefined) {
    try {
      base = normalizeBaseUrl(baseUrl);
    } catch (cause) {
      throw new ConfigurationError('INVALID_APP_URL', `engine ${engineName} opened a handle with an invalid baseUrl: ${errorMessage(cause)}`, { cause });
    }
  }
  return {
    baseUrl: base,
    fileApp: base !== undefined && isFileBase(base),
    hasObserve: typeof handle.observe === 'function',
    verbs: declaredVerbs(handle),
    actions: new Set(handle.actions?.kinds ?? []),
    pointerActions: new Set(handle.pointerActions?.kinds ?? []),
    video: handle.artifacts?.startVideo !== undefined && handle.artifacts.stopVideo !== undefined,
  };
}

async function inMemory(state: EngineStorageData): Promise<EngineStorageData> {
  const bytes = await state.data.arrayBuffer();
  return { ...state, data: new Blob([bytes], { type: state.data.type }) };
}

async function disposeLate(handle: EngineSessionHandle): Promise<void> {
  const options: EngineDisposeOptions = { signal: AbortSignal.timeout(LATE_HANDLE_DISPOSE_MS), timeoutMs: LATE_HANDLE_DISPOSE_MS };
  await handle.dispose(options).catch(() => undefined);
}

const LATE_HANDLE_DISPOSE_MS = 10_000;
