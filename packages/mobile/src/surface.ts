import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, openAsBlob, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatPinnedRef, type CaptureSnapshotResult } from 'agent-device';
import type { LaunchArguments } from '@e2e-dev/core';
import {
  Deadline,
  EngineError,
  isTimeoutReason,
  OperationQueue,
  raceAbort,
  rejectUnknownKeys,
  SCROLL_STEP,
  waitDeadline,
  type EngineCall,
  type EngineDisposeOptions,
  type EngineEvent,
  type EngineObserveOptions,
  type EngineScreenshotOptions,
  type EngineLaunchOptions,
  type EngineSnapshot,
  type EngineStorageData,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type ObservationPixels,
  type PointerAction,
  type ScrollEdge,
  type VideoSegment,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
  ConfigurationError,
  TestError,
} from '@e2e-dev/core/engine';
import { obj } from './objects.ts';
import type { MobileAppDeclaration } from './app.ts';
import { afterCover, appNotInstalled, daemonRequestSent, densityUnknown, dismissalRefused, isAppNotRunning, isCoveredRefusal, isDensityUnknown, isIncompleteAndroidCapture, isKeyboardStatusUnavailable, isNoActiveRecording, isNoSession, isProviderRefusal, isSessionAlreadyActive, isSnapshotPresentationFailure, isUnreadableCapture, ORIGIN_UNKNOWN_BOUNDS, ORIGIN_WARNING, refusedSwipePath, runCommand, staleOr, translateError } from './errors.ts';
import { pointerInteraction, DEFAULT_LONG_PRESS_MS, MAX_TAP_COUNT } from './actions.ts';
import { resolveExpression } from './locate.ts';
import { stopProviderRecording, type ProviderRecording } from './provider-recording.ts';
import { launchArgumentList, launchArgumentsForOpen, type ResolvedLaunchArguments } from './launch-arguments.ts';
import {
  isWithin,
  keyboardElementsTop,
  keyboardBand,
  keyboardOnScreen,
  mayTakeText,
  menuTriggerOf,
  projectSnapshot,
  ROOT_ID,
  screenRoot,
  screenTitle,
  scrollBoxAt,
  scrollBoxOf,
  showsCrashDialog,
  withEmptyState,
  type ProjectedNode,
  type ProjectedSnapshot,
} from './nodes.ts';
import { deletesFromNode, describeField, keyboardDragStart, keyboardShownIn, sendSoftKey, softKey, typesIntoNode, type KeyboardUnknown, type SoftKey } from './keyboard.ts';
import type { AgentDeviceClient, ClientFactory, DevicePermission, LaunchPermissions, MobileOptions, MobilePlatform, PermissionState } from './options.ts';
import { assertPermission, assertPermissions } from './permissions.ts';
import { maskPng, type PointScale } from './png.ts';
import { above, clipTo, dragToEdge, EDGE_DIRECTION, regionSignature } from './scroll-to.ts';
import { deviceKey, deviceLabel, deviceSelection, pinnedApp, type DeviceSelection, type MobileResource, type SlotBinding } from './bindings.ts';
import { assertAppId, linkLabel } from './links.ts';
import { previousLocale, requireLocale } from './locale.ts';
import { ambientDaemonIsLocal, type DevicePool } from './pool.ts';
import { bootRequest, untilAborted } from './warm.ts';
import { recordLease, travelledLease, type DeviceLease, type RecordingDeviceProvider } from './provider.ts';
import { createLeaseStorageBackend, isValidAppId, MobileStateLifecycle, receiptDirectory } from './state/lifecycle.ts';
import { clearIosAppGroups } from './state/ios.ts';
import { createLocalStorageBackend, type StateCommandRunner } from './state/index.ts';
import {
  cancelled,
  contains,
  installedIdentity,
  invalidState,
  notActionable,
  logicalScreenSize,
  screenLocation,
  type RawScreenshotResult,
  centringDrags,
  dragWithin,
  swipeDrags,
  unsupported,
  type Drag,
  type Rect,
  InputBudget,
  type InstallIdentity,
} from './support.ts';

/** Hinge poses `context.fold` accepts: `closed` lights the outer display, `half-open` and `open` the inner one. */
export type FoldPose = 'closed' | 'half-open' | 'open';

/** How `installApp` puts a build on the device. */
export interface InstallAppOptions {
  /**
   * Bundle id or package of the build. `reinstall` needs one: agent-device
   * removes that app before installing. Defaults to the pinned app.
   */
  readonly app?: string;
  /** Remove the installed app first so the build starts with no data. */
  readonly reinstall?: boolean;
}

/** What an install put on the device, as agent-device identified it. */
export interface InstalledApp {
  /** The bundle id or package to open the app by. */
  readonly app: string;
  readonly bundleId?: string;
}

const UNINSTALLED_BUILD = "the build the engine's `app.appPath` names installed first with `app.install()`";

export interface AppLaunchOptions {
  readonly app?: string;
  readonly restart?: boolean | undefined;
  readonly launchArguments?: LaunchArguments | undefined;
  readonly permissions?: LaunchPermissions | undefined;
}

type StartAppOptions = Pick<AppLaunchOptions, 'launchArguments' | 'permissions'> & { readonly relaunch?: boolean };

type RawSnapshot = Partial<Pick<CaptureSnapshotResult, 'nodes' | 'viewport' | 'truncated' | 'appName' | 'appBundleId' | 'snapshotQuality' | 'keyboard' | 'refsGeneration' | 'warnings' | 'coordinates'>> & {
  readonly focusRead?: 'transition' | 'settled';
};
type SnapshotMode = 'point' | 'settle';
type DismissalInput = (run: (client: AgentDeviceClient) => Promise<unknown>) => Promise<void>;
type KeyboardReading = { readonly raw: RawSnapshot; readonly shown: boolean | KeyboardUnknown };

type Capture = RawSnapshot & { readonly startedAt: number; readonly durationMs: number; readonly action: number };

const KEYBOARD_DRAG_RATIO = 0.03;
const KEYBOARD_PAN_MS = 300;

const KEYBOARD_ALTERNATIVES = 'Tap the app\'s own Done or close control, or press Enter on the field when submitting is what you want.';

function listsApp(entry: string, app: string): boolean {
  if (entry === app) return true;
  const named = /^(.*) \(([^()]+)\)$/.exec(entry);
  return named !== null && (named[2] === app || named[1] === app);
}

function keyboardTop(raw: RawSnapshot, viewport: ViewportSize): number | undefined {
  const elements = keyboardElementsTop(raw.nodes ?? [], raw.viewport ?? viewport);
  const frame = raw.keyboard?.kind === 'visible' || raw.keyboard?.kind === 'derived' ? raw.keyboard.frame.y : undefined;
  const tops = [frame, elements].filter((top) => top !== undefined);
  return tops.length === 0 ? undefined : Math.min(viewport.height, ...tops);
}

function aboveKeyboard(rect: Rect, raw: RawSnapshot, viewport: ViewportSize | undefined): Rect | undefined {
  const keyboard = viewport === undefined ? undefined : keyboardTop(raw, viewport);
  if (keyboard === undefined && keyboardShowing(raw)) return undefined;
  return above(rect, keyboard);
}

interface ScreenRead {
  readonly startedAt: number;
  readonly durationMs: number;
  readonly action: number;
  readonly complete: boolean;
  readonly layout: string;
  readonly keyboardVisible: boolean | undefined;
  readonly keyboardSettling: boolean;
  readonly keyboardBlock: CaptureBlock | undefined;
  readonly keyboardTop: number | undefined;
}

type ProjectedScreen = ProjectedSnapshot & {
  readonly originUnknown: boolean;
  readonly screen: ViewportSize | undefined;
  readonly screenReported: boolean;
  readonly density: number | undefined;
  readonly read: ScreenRead;
};

function layoutOf(index: readonly ProjectedNode[]): string {
  const rects = index
    .flatMap(({ onKeyboard, node: { role, testId, rect } }) => {
      if (onKeyboard) return [];

      if (role === 'text') {
        if (testId === undefined) return [];

        return rect === undefined ? [`text ${testId}`] : [`text ${testId} ${Math.round(rect.x)},${Math.round(rect.y)}`];
      }

      return rect === undefined
        ? []
        : [`${role ?? ''} ${testId ?? ''} ${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`];
    })
    .toSorted()
    .join('\n');
  return createHash('sha1').update(rects).digest('base64');
}

const PROVIDER_TEXT_BACKENDS: ReadonlySet<string> = new Set(['browserstack', 'testmu', 'revyl']);

function keyboardShowing(raw: RawSnapshot): boolean {
  return keyboardShownIn(raw, isTruncated(raw)) === true;
}

function isTruncated(raw: RawSnapshot): boolean {
  return raw.truncated === true || raw.snapshotQuality?.state === 'sparse';
}

type CaptureBlock = { readonly message: string; readonly allowPress?: boolean };

function tapCaptureBlock(raw: RawSnapshot, shown: boolean | KeyboardUnknown): CaptureBlock | undefined {
  if (shown === false) return undefined;
  if (raw.snapshotQuality?.state === 'sparse') {
    return { message: 'The iOS screen capture was incomplete. Wait for the screen to settle and check the tap point again.' };
  }
  if (raw.truncated && raw.keyboard?.kind !== 'visible') {
    return {
      message: 'iOS could not determine whether the soft keyboard covers this point. Call screen.keyboard.dismiss() or wait for a complete capture and check the point again.',
      allowPress: shown !== true,
    };
  }
  if (shown === true && raw.keyboard?.kind !== 'visible' && raw.keyboard?.kind !== 'derived' && !keyboardOnScreen(raw.nodes ?? [], raw.viewport, 'body')) {
    return { message: 'The soft keyboard is up but its bounds are unknown. Wait for a complete capture or call screen.keyboard.dismiss() before tapping.' };
  }
  return undefined;
}

const KEYBOARD_COVER = "The soft keyboard covers the tap point. Use screen.keyboard.dismiss(), the app's Done button, or scroll the target above the keyboard";

class KeyboardCoverError extends EngineError {}

type TapBlock = 'covered' | CaptureBlock;
type TapMethod = 'press' | 'longPress' | 'fill';

function captureRefusal(block: CaptureBlock | undefined, method: TapMethod | ViewportPoint): string | undefined {
  return method === 'press' && block?.allowPress ? undefined : block?.message;
}

function tapBlock(entry: ProjectedNode, snapshot: ProjectedScreen): TapBlock | undefined {
  if (entry.keyboardCovered) return 'covered';
  const rect = entry.node.rect;
  const measured = rect !== undefined && rect.width > 0 && rect.height > 0;
  if (entry.onKeyboard && entry.ref !== '' && measured) return undefined;
  return snapshot.read.keyboardBlock;
}

interface NodeBinding {
  readonly id: string;
  readonly ref: string;
  readonly node: SemanticNode;
  readonly controlRef: string;
  readonly tapBlock: TapBlock | undefined;
  readonly controlTapBlock: TapBlock | undefined;
  readonly refsGeneration: number | undefined;
  readonly originUnknown: boolean;
  readonly captureViewport: ViewportSize | undefined;
  readonly takesText: boolean;
  readonly ordinal: number;
  readonly lookalikes: number;
  readonly read: ScreenRead;
  readonly locatedBy: LocatorExpression | undefined;
}

interface Lookalikes {
  readonly groups: ReadonlyMap<string, readonly ProjectedNode[]>;
  readonly places: ReadonlyMap<ProjectedNode, { readonly ordinal: number; readonly group: readonly ProjectedNode[] }>;
}

const DEFAULT_TRANSITION_MS = 500;

const IOS_DIGIT_DELAY_MS = 80;

const SAME_SCREEN_READ_MS = 100;

const STEADY_MS = 2_000;

const STEADY_POLL_MS = 100;

const COVER_POLL_MS = 100;

const CHECKED_POLL_MS = 100;
const CHECKED_MARGIN_MS = 50;

const CAPTURE_REUSE_MS = 500;

interface ScreenshotCapture {
  readonly normalizeStatusBar?: boolean;
}

function sameInputPolicy(before: SemanticNode, after: SemanticNode): boolean {
  return before.inputPurpose === after.inputPurpose &&
    before.states?.disabled === after.states?.disabled &&
    before.states?.secure === after.states?.secure &&
    before.states?.hidden === after.states?.hidden;
}

function sameScreen(a: ViewportSize, b: ViewportSize): boolean {
  const near = (x: number, y: number): boolean => Math.abs(x - y) < 1;
  return (near(a.width, b.width) && near(a.height, b.height)) || (near(a.width, b.height) && near(a.height, b.width));
}

function turnedScreen(a: ViewportSize, b: ViewportSize): boolean {
  const near = (x: number, y: number): boolean => Math.abs(x - y) < 1;
  return near(a.width, b.height) && near(a.height, b.width) && !(near(a.width, b.width) && near(a.height, b.height));
}

function centreOf(rect: Rect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
}

function lookalikeKey({ role, testId, name, text }: SemanticNode): string {
  return JSON.stringify([role, testId, name, text]);
}

const lookalikesByIndex = new WeakMap<readonly ProjectedNode[], Lookalikes>();

function lookalikesIn(index: readonly ProjectedNode[]): Lookalikes {
  const known = lookalikesByIndex.get(index);
  if (known !== undefined) return known;

  const groups = new Map<string, ProjectedNode[]>();
  const places = new Map<ProjectedNode, { ordinal: number; group: readonly ProjectedNode[] }>();
  for (const entry of index) {
    const key = lookalikeKey(entry.node);
    const group = groups.get(key) ?? [];
    places.set(entry, { ordinal: group.length, group });
    group.push(entry);
    groups.set(key, group);
  }

  const grouped = { groups, places };
  lookalikesByIndex.set(index, grouped);
  return grouped;
}

function lookalikes(entry: { readonly node: SemanticNode }): {
  named: (nodes: readonly ProjectedNode[]) => ProjectedNode[];
  alike: (nodes: readonly ProjectedNode[]) => readonly ProjectedNode[];
} {
  const { role, testId } = entry.node;
  const named = (nodes: readonly ProjectedNode[]): ProjectedNode[] =>
    nodes.filter((candidate) => candidate.node.role === role && candidate.node.testId === testId);
  const alike = (nodes: readonly ProjectedNode[]): readonly ProjectedNode[] => lookalikesIn(nodes).groups.get(lookalikeKey(entry.node)) ?? [];
  return { named, alike };
}

function standsAlone(entry: NodeBinding, before: readonly ProjectedNode[]): boolean {
  const { named, alike } = lookalikes(entry);
  return (entry.node.testId !== undefined && named(before).length === 1) || alike(before).length === 1;
}

function findTapped(entry: NodeBinding, index: readonly ProjectedNode[], before: readonly ProjectedNode[]): ProjectedNode | undefined {
  const { testId, rect } = entry.node;
  const { named, alike } = lookalikes(entry);
  if (testId !== undefined && named(before).length === 1) {
    const now = named(index);
    return now.length === 1 ? now[0] : undefined;
  }
  const here = alike(index);
  if (alike(before).length !== 1 || here.length !== 1) return undefined;
  return sameRect(here[0]?.node.rect, rect) ? here[0] : undefined;
}

const MAX_LOCATED_REFS = 2048;

interface OpenHandle {
  readonly id: string;
  readonly traced: boolean;
  readonly onEvent: ((event: EngineEvent) => void) | undefined;
  readonly onTiming: EngineLaunchOptions['onTiming'];
  videoDir: string | undefined;
  readonly recordings: Recording[];
  readonly launched: Map<string, string>;
  pinnedId: string | undefined;
  session: { readonly id: string | undefined } | undefined;
  appClosed: boolean;
  closingApp: boolean;
}

type Recording = ScreenRecording | LeaseRecording;

async function discardVideos(directory: string | undefined, recordings: readonly Recording[]): Promise<void> {
  if (directory === undefined) return;
  await Promise.allSettled(recordings.flatMap(({ stopping }) => stopping === undefined ? [] : [stopping]));
  for (const recording of recordings) if (recording.kind === 'lease') recording.discarded = true;
  removeDirectory(directory);
}

function removeDirectory(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
  }
}

interface ScreenRecording {
  readonly kind: 'screen';
  readonly absolute: string;
  startedAt: string;
  written?: string;
  recordOnlySession?: boolean;
  startFailed?: boolean;
  confirmed?: boolean;
  starting?: Promise<void> | undefined;
  stopping?: Promise<void> | undefined;
}

interface LeaseRecording {
  readonly kind: 'lease';
  readonly dir: string;
  readonly recorder: LeaseRecorder;
  readonly started: Promise<ProviderRecording>;
  stopping?: Promise<VideoSegment> | undefined;
  discarded?: boolean;
}

interface LeaseRecorder {
  readonly provider: RecordingDeviceProvider;
  readonly lease: DeviceLease;
  readonly runId: string;
  readonly targetName: string;
}

const LAUNCH_READ_RETRY_MS = 200;

const LAUNCH_READ_RETRY_CAP_MS = 10_000;

function isTransientLaunchRead(error: unknown): error is Error {
  return error instanceof Error && (
    isAppNotRunning(error) || isUnreadableCapture(error) || isIncompleteAndroidCapture(error) || isSnapshotPresentationFailure(error)
  );
}

const SPARSE_RETRY_BACKOFF_MS = [0, 1_200, 3_000] as const;

const KEYBOARD_SETTLE_BACKOFF_MS = [0, 250, 500, 1_000] as const;

function depthBelow(entry: ProjectedNode, ancestor: ProjectedNode): number {
  let hops = 0;
  for (let current = entry.parent; current !== undefined; current = current.parent) {
    hops += 1;
    if (current === ancestor) return hops;
  }
  return hops;
}

function coverMoved(entry: NodeBinding): EngineError {
  return new EngineError('NODE_STALE', `node ${entry.id} changed while the action waited for its cover to go; re-resolve`, { retryable: true });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

type SettleOptions = { readonly settle: true; readonly settleQuietMs: number } | { readonly settle?: never; readonly settleQuietMs?: never };

type GestureStabilizationOptions = { readonly postGestureStabilization?: false };

const DEFAULT_SETTLE_QUIET_MS = 150;

const MOBILE_OPTION_KEYS: readonly string[] = Object.keys({
  platform: true,
  app: true,
  device: true,
  session: true,
  snapshot: true,
  coordinates: true,
  settle: true,
  transition: true,
  videoTouches: true,
} satisfies Record<keyof MobileOptions, true>);

const SNAPSHOT_MODES: readonly string[] = Object.keys({ full: true, interactive: true } satisfies Record<NonNullable<MobileOptions['snapshot']>, true>);

const COORDINATE_UNITS: readonly string[] = Object.keys({ dp: true, px: true } satisfies Record<NonNullable<MobileOptions['coordinates']>, true>);

function transitionMs(transition: MobileOptions['transition']): number {
  const budget = transition ?? DEFAULT_TRANSITION_MS;
  if (!Number.isInteger(budget) || budget < 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `transition` must be a non-negative integer of milliseconds');
  }
  return budget;
}

function gestureStabilization(operation: EngineCall): GestureStabilizationOptions {
  return operation.origin === 'test' ? { postGestureStabilization: false } : {};
}

function settleOptions(settle: MobileOptions['settle']): SettleOptions {
  if (settle === false) return {};
  const quietMs = settle ?? DEFAULT_SETTLE_QUIET_MS;
  if (!Number.isInteger(quietMs) || quietMs < 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `settle` must be a non-negative integer of milliseconds, or false');
  }
  return { settle: true, settleQuietMs: quietMs };
}

function interactiveSnapshots(snapshot: MobileOptions['snapshot']): boolean {
  if (snapshot !== undefined && !SNAPSHOT_MODES.includes(snapshot)) {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: \`snapshot\` must be ${SNAPSHOT_MODES.map((mode) => `'${mode}'`).join(' or ')}, got ${JSON.stringify(snapshot)}`);
  }
  return snapshot === 'interactive';
}

function checkCoordinates({ coordinates, platform }: MobileOptions): void {
  if (coordinates === undefined) return;
  if (platform !== 'android') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `coordinates` is Android only; iOS always uses points, so leave it out');
  }
  if (!COORDINATE_UNITS.includes(coordinates)) {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: \`coordinates\` must be ${COORDINATE_UNITS.map((unit) => `'${unit}'`).join(' or ')}, got ${JSON.stringify(coordinates)}`);
  }
}

function hideTouches(videoTouches: MobileOptions['videoTouches']): boolean {
  if (videoTouches !== undefined && typeof videoTouches !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: \`videoTouches\` must be true or false, got ${JSON.stringify(videoTouches)}`);
  }
  return videoTouches !== true;
}

export interface BoundDevice {
  readonly session: string;
  readonly deviceId: string;
  readonly deviceName: string;
}

export interface SurfaceSettings {
  readonly settleOptions: SettleOptions;
  readonly transitionMs: number;
  readonly interactiveSnapshots: boolean;
  readonly hideTouches: boolean;
}

export function surfaceSettings(options: MobileOptions): SurfaceSettings {
  rejectUnknownKeys('mobile()', options, MOBILE_OPTION_KEYS);
  checkCoordinates(options);
  return {
    settleOptions: settleOptions(options.settle),
    transitionMs: transitionMs(options.transition),
    interactiveSnapshots: interactiveSnapshots(options.snapshot),
    hideTouches: hideTouches(options.videoTouches),
  };
}

export interface SurfaceStart {
  readonly app: MobileAppDeclaration;
  readonly projectRoot: string;
  readonly resource: MobileResource;
  readonly signal: AbortSignal;
}

export class AgentDeviceSurface<Platform extends MobilePlatform = MobilePlatform> {
  private client: AgentDeviceClient | undefined;
  private handle: OpenHandle | undefined;
  private readonly appOperations = new OperationQueue();
  private recording: Recording | undefined;
  private device: SlotBinding | undefined;
  private generation = new Map<string, NodeBinding>();
  private readonly located = new Map<string, NodeBinding>();
  private idCounter = 0;
  private appIdentity: string | undefined;
  private launching = false;
  private launchRestUntil: number | undefined;
  private installedApp: string | undefined;
  private app: MobileAppDeclaration = {};
  private projectRoot = process.cwd();
  private where: string | undefined;
  private bound: BoundDevice | undefined;
  private driving: { readonly session: string; readonly devices: string[] } | undefined;
  private leaseRecorder: LeaseRecorder | undefined;
  private localeToRestore: { readonly locale: string | null } | undefined;
  private readonly localeChanges = new Set<Promise<unknown>>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly stateLifecycle = new MobileStateLifecycle(
    (pending) => this.track(pending),
    (signal) => this.settleInflight(signal),
    (signal, label, run) => this.lifecycle(signal, () => run(this.requireStateAppId(label))),
    (closedApp) => {
      if (closedApp !== undefined) return this.forgetRemovedApp(closedApp, closedApp, true);
      this.launching = false;
      this.screenReplaced();
    },
  );
  private openingDeviceSession: Promise<void> | undefined;
  private deviceOnlySession = false;

  readonly settleOptions: SettleOptions;
  private lastActionAt = 0;
  private actions = 0;
  private skippedStabilizationAt = 0;
  private screenBeforeAction: ProjectedScreen | undefined;
  private latestScreen: ProjectedScreen | undefined;
  private screenReadAction: number | undefined;
  private unchangedCapture: { readonly raw: RawSnapshot; readonly projected: ProjectedScreen; readonly at: number } | undefined;
  private readonly transitionMs: number;
  private readonly interactiveSnapshots: boolean;
  private readonly hideTouches: boolean;
  private knownViewport: ViewportSize | undefined;

  private knownViewportReported = false;

  constructor(
    readonly options: MobileOptions<Platform>,
    private readonly createClient: ClientFactory,
    readonly pool: DevicePool,
    settings: SurfaceSettings = surfaceSettings(options),
    private readonly stateRunner?: StateCommandRunner,
  ) {
    this.settleOptions = settings.settleOptions;
    this.transitionMs = settings.transitionMs;
    this.interactiveSnapshots = settings.interactiveSnapshots;
    this.hideTouches = settings.hideTouches;
  }

  private get managesApp(): boolean {
    return this.app.bundleId !== undefined || this.app.appPath !== undefined;
  }

  get supportsStorage(): boolean {
    return this.stateLifecycle.hasBackend;
  }

  get pinnedApp(): string | undefined {
    return pinnedApp(this.app, this.installedApp);
  }

  get appPath(): string | undefined {
    return this.app.appPath;
  }

  get linkBase(): string | undefined {
    return this.app.linkBase;
  }

  get boundDevice(): BoundDevice {
    if (this.bound === undefined) throw invalidState('the agent-device engine is not started');
    return this.bound;
  }

  get drives(): { readonly session: string; readonly devices: readonly string[] } | undefined {
    return this.driving;
  }

  requireClient(): AgentDeviceClient {
    if (this.client === undefined) throw invalidState('the agent-device engine is not started');
    return this.client;
  }

  async command<T>(label: string, run: (client: AgentDeviceClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const client = this.requireClient();
    return runCommand(label, () => this.track(run(client)), signal ?? new AbortController().signal, this.where);
  }

  async foregroundApp(signal: AbortSignal): Promise<Awaited<ReturnType<AgentDeviceClient['command']['appState']>>> {
    if (this.deviceOnlySession && this.handle?.session === undefined) {
      throw invalidState('context.foregroundApp failed: no app is open in this session; call app.open() first');
    }
    return this.command('context.foregroundApp', (client) => client.command.appState({}), signal);
  }

  async deviceCommand<T>(label: string, run: (client: AgentDeviceClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const client = this.requireClient();
    const active = signal ?? new AbortController().signal;
    const handle = this.handle;
    let missingSession: unknown;
    try {
      return await raceAbort(() => this.track(run(client)), active, label);
    } catch (cause) {
      if (!this.canRecoverDeviceSession(handle, active, cause)) {
        throw translateError(cause, label, this.where);
      }
      missingSession = cause;
    }
    try {
      await this.ensureDeviceSession(active);
      if (handle !== undefined && this.handle !== handle) throw invalidState('the handle has closed');
      if (this.handle?.appClosed === true || this.handle?.closingApp === true) throw missingSession;
      return await raceAbort(() => this.track(run(client)), active, label);
    } catch (cause) {
      throw translateError(cause, label, this.where);
    }
  }

  private canRecoverDeviceSession(handle: OpenHandle | undefined, signal: AbortSignal, cause: unknown): boolean {
    if (signal.aborted || !isNoSession(cause)) return false;
    if (handle !== undefined && this.handle !== handle) return false;
    if (handle?.session !== undefined) return false;
    return handle?.appClosed !== true && handle?.closingApp !== true;
  }

  private async ensureDeviceSession(signal: AbortSignal): Promise<void> {
    await raceAbort(
      () => {
        let pending = this.openingDeviceSession;
        if (pending === undefined) {
          const client = this.requireClient();
          const opening = client.apps.open({ ...this.selection(), snapshot: false }).then(
            () => {
              if (this.client === client && this.handle?.session === undefined) {
                this.deviceOnlySession = true;
              }
            },
            (cause: unknown) => {
              if (isSessionAlreadyActive(cause)) return;
              throw cause;
            },
          );
          const tracked = this.track(
            opening.finally(() => {
              if (this.openingDeviceSession === tracked) this.openingDeviceSession = undefined;
            }),
          );
          this.openingDeviceSession = tracked;
          pending = tracked;
        }
        return pending;
      },
      signal,
      'open device session',
    );
  }

  async deviceScreenCommand<T>(label: string, run: (client: AgentDeviceClient) => Promise<T>, signal: AbortSignal): Promise<T> {
    const before = this.latestScreen;
    this.unchangedCapture = undefined;
    const result = await this.deviceCommand(label, run, signal);
    this.markAction(before);
    return result;
  }

  inputBudget(label: string, operation: Pick<EngineCall, 'timeoutMs' | 'signal'>): InputBudget {
    return new InputBudget(label, operation.timeoutMs, (pending, kind) => {
      if (kind !== 'read') {
        void this.timed(kind, pending);
        this.unchangedCapture = undefined;
      }
      return this.track(pending);
    }, operation.signal);
  }

  private timed<T>(
    phase: 'launch' | 'snapshot' | 'wait.transition' | 'wait.stability' | 'relocate' | 'input' | 'swipe',
    pending: Promise<T>,
  ): Promise<T> {
    const report = this.handle?.onTiming;
    if (report === undefined) return pending;
    const start = Date.now();
    const finish = () => {
      try {
        report(`mobile.${phase}`, Date.now() - start);
      } catch {
      }
    };
    void pending.then(finish, finish);
    return pending;
  }

  private track<T>(pending: Promise<T>): Promise<T> {
    this.inflight.add(pending);
    pending.then(
      () => this.inflight.delete(pending),
      () => this.inflight.delete(pending),
    );
    return pending;
  }

  private async settleInflight(signal: AbortSignal): Promise<void> {
    while (this.inflight.size > 0) {
      await raceAbort(Promise.allSettled(this.inflight), signal, 'settling in-flight device commands');
    }
  }

  whenSettled(done: () => void): void {
    if (this.inflight.size === 0) {
      done();
      return;
    }
    void Promise.allSettled(this.inflight).then(() => this.whenSettled(done));
  }

  selection(): DeviceSelection {
    return deviceSelection(this.options.platform, this.device);
  }

  async start({ app, projectRoot, resource, signal }: SurfaceStart): Promise<void> {
    this.projectRoot = projectRoot;
    this.app = app;
    const { binding, session } = resource;
    const key = deviceKey(binding);
    this.driving = { session, devices: key === undefined ? [] : [key] };
    this.device = binding;
    const label = deviceLabel(binding);
    this.where = `session ${session}${label === undefined ? '' : ` on ${label}`}`;
    this.client ??= this.createClient(session, binding);
    const provider = this.pool.recorder;
    const storageProvider = this.pool.storageProvider;
    const lease = travelledLease(binding);
    this.leaseRecorder = provider === undefined || lease === undefined ? undefined : { provider, lease, runId: resource.runId, targetName: resource.targetName };
    if (binding.attached === true) {
      this.bound = { session, deviceId: binding.deviceId ?? '', deviceName: binding.device ?? binding.deviceId ?? '' };
      return;
    }
    let boot: Promise<unknown> | undefined;
    let booted: Awaited<ReturnType<AgentDeviceClient['devices']['boot']>>;
    try {
      booted = await this.command('boot', (client) => (boot = client.devices.boot(bootRequest(this.selection()))), signal);
    } catch (cause) {
      const client = this.client;
      if (signal.aborted && boot !== undefined && client !== undefined) {
        const close = (): Promise<unknown> => client.sessions.close().catch(() => undefined);
        void boot.then(close, close);
      }
      throw cause;
    }
    const slot = {
      directory: resource.receiptDir ?? receiptDirectory(),
      session: binding.leaseId === undefined ? `${this.options.platform}:${booted.id}` : session,
      leaseId: binding.leaseId,
    };
    const deviceKind = typeof booted.kind === 'string' ? booted.kind : undefined;
    const isRemoteDaemon = binding.client?.stateDir === undefined && !ambientDaemonIsLocal();
    const hostPlatform = this.stateRunner?.hostPlatform ?? process.platform;
    const unsupportedLocalIos = this.options.platform === 'ios' && (hostPlatform !== 'darwin' || deviceKind === 'device');
    if (storageProvider !== undefined && lease !== undefined) {
      this.stateLifecycle.attach(
        createLeaseStorageBackend({
          provider: storageProvider,
          lease,
          platform: this.options.platform,
          runId: resource.runId,
          targetName: resource.targetName,
          env: process.env,
        }),
        { slot },
      );
    } else if (binding.daemon !== undefined || binding.leaseId !== undefined || isRemoteDaemon || unsupportedLocalIos) {
      this.stateLifecycle.attach(undefined, { slot });
    } else {
      this.stateLifecycle.attach(
        createLocalStorageBackend({
          platform: this.options.platform,
          deviceId: booted.id,
          deviceKind,
          hasAppPath: app.appPath !== undefined,
          onAppStopped: (appId) => this.forgetRemovedApp(appId, appId, true),
          env: process.env,
          runner: this.stateRunner,
        }),
        { slot },
      );
    }
    await this.stateLifecycle.drainAndScrub({ signal });
    this.bound = { session, deviceId: booted.id, deviceName: booted.device };
    if (typeof booted.id === 'string' && booted.id !== '') this.driving.devices.push(booted.id);
    this.installedApp = binding.installedApp;
  }

  async open(options: EngineLaunchOptions): Promise<void> {
    if (this.handle !== undefined) throw invalidState('a handle is already open on this agent-device session');
    await this.settleInflight(options.signal);
    await this.restoreLocale(options.signal);
    const recording = this.recording;
    if (recording?.kind === 'screen') {
      if (this.device?.attached === true) {
        if (recording.confirmed === true) {
          try {
            await this.stopScreenRecording(recording, options.signal);
          } catch (cause) {
            throw new EngineError(
              'ENGINE_FAILURE',
              `the last handle's video recording in agent-device session "${this.driving?.session ?? ''}" did not stop (${cause instanceof Error ? cause.message : String(cause)}), and this run does not reset a session it attached to; stop the recording in that session, then run again`,
              { retryable: false, cause },
            );
          }
        }
      } else {
        await this.command('reset video recording', (client) => client.sessions.close(), options.signal);
      }
      if (this.recording === recording) this.recording = undefined;
      this.deviceOnlySession = false;
      this.screenReplaced();
    } else if (recording?.kind === 'lease') {
      await this.stopLeaseRecording(recording, options.signal);
    }
    await this.stateLifecycle.drainAndScrub(options);
    this.handle = {
      id: options.id ?? randomUUID(),
      traced: options.traced === true,
      onEvent: options.onEvent,
      onTiming: options.onTiming,
      videoDir: undefined,
      recordings: [],
      launched: new Map(),
      pinnedId: undefined,
      session: undefined,
      appClosed: false,
      closingApp: false,
    };
    this.generation = new Map();
    this.located.clear();
    this.unchangedCapture = undefined;
  }

  async close(options: Pick<EngineDisposeOptions, 'signal' | 'timeoutMs'>): Promise<void> {
    const { signal } = options;
    const dangling = this.recording;
    const videoDir = this.handle?.videoDir;
    const recordings = this.handle?.recordings ?? [];
    this.handle = undefined;
    this.generation = new Map();
    this.located.clear();
    this.unchangedCapture = undefined;
    if (dangling?.kind === 'lease') {
      await this.stopLeaseRecording(dangling, signal).catch(() => undefined);
    } else if (dangling !== undefined) {
      await this.settleInflight(signal).catch(() => undefined);
      if (this.recording === dangling && (this.device?.attached !== true || dangling.confirmed === true)) {
        await this.stopScreenRecording(dangling, signal).catch(() => undefined);
      }
    }
    await untilAborted(discardVideos(videoDir, recordings), signal);
    let localeError: unknown;
    try {
      await this.restoreLocale(signal);
    } catch (cause) {
      localeError = cause;
    }
    await this.stateLifecycle.drainAndScrub(options);
    // oxlint-disable-next-line typescript/only-throw-error -- rethrow the original locale restore error after scrubbing
    if (localeError !== undefined) throw localeError;
  }

  async setLocale(locale: unknown, signal: AbortSignal): Promise<void> {
    const tag = requireLocale(locale);
    await this.deviceScreenCommand(
      'context.setLocale',
      (client) => {
        const change = client.settings.update({ ...this.selection(), setting: 'locale', state: tag }).then((result) => {
          this.localeToRestore ??= { locale: previousLocale(result) };
          return result;
        });
        this.localeChanges.add(change);
        const settled = (): void => {
          this.localeChanges.delete(change);
        };
        change.then(settled, settled);
        return change;
      },
      signal,
    );
  }

  private async restoreLocale(signal: AbortSignal): Promise<void> {
    if (this.localeChanges.size > 0) {
      await raceAbort(Promise.allSettled(this.localeChanges), signal, 'settling a device locale change');
    }
    const restore = this.localeToRestore;
    if (restore === undefined || this.client === undefined) return;
    await this.command(
      'restore the device locale',
      (client) => client.settings.update({ ...this.selection(), setting: 'locale', state: restore.locale ?? 'reset' }),
      signal,
    );
    if (this.localeToRestore === restore) this.localeToRestore = undefined;
  }

  info(): Readonly<Record<string, string>> {
    const device = this.bound?.deviceName ?? deviceLabel(this.device);
    return { platform: this.options.platform, ...(device === undefined ? {} : { device }) };
  }

  private requireApp(): void {
    if (this.handle?.session === undefined) throw invalidState('the app is not open; call app.open() or screen.navigate() first');
  }

  private openHandle(what: string): OpenHandle {
    if (this.handle === undefined) throw invalidState(`${what} outside an open handle`);
    return this.handle;
  }

  private videoDir(handle: OpenHandle): string {
    handle.videoDir ??= mkdtempSync(path.join(tmpdir(), 'e2e-agent-device-video-'));
    return handle.videoDir;
  }

  async startVideo(operation: EngineCall): Promise<void> {
    const handle = this.openHandle('startVideo');
    if (this.recording !== undefined) throw invalidState('a video is already recording');
    if (this.leaseRecorder !== undefined) {
      await this.startLeaseRecording(handle, this.leaseRecorder, operation.signal);
      return;
    }
    const absolute = path.join(this.videoDir(handle), `video-${randomUUID().slice(0, 8)}.mp4`);
    const recording: ScreenRecording = { kind: 'screen', absolute, startedAt: new Date().toISOString() };
    this.recording = recording;
    handle.recordings.push(recording);
    const attached = this.device?.attached === true;
    let dispatched = false;
    try {
      await this.command(
        'start video recording',
        (client) => {
          dispatched = true;
          const started = client.recording.record({
            ...(attached ? {} : this.selection()),
            action: 'start',
            path: absolute,
            quality: 'medium',
            recordingScope: 'device',
            ...(this.hideTouches ? { hideTouches: true } : {}),
          }).then(
            (result) => {
              recording.confirmed = true;
              recording.startedAt = new Date().toISOString();
              recording.recordOnlySession = 'recordOnlySession' in result && result.recordOnlySession === true;
              return result;
            },
            (cause: unknown) => {
              if (attached && this.recording === recording) this.recording = undefined;
              throw cause;
            },
          );
          if (attached) recording.starting = started.then(() => undefined, () => undefined);
          return started;
        },
        operation.signal,
      );
    } catch (cause) {
      const sent = daemonRequestSent(cause);
      if (!dispatched || sent === false) {
        if (this.recording === recording) this.recording = undefined;
        const index = handle.recordings.indexOf(recording);
        if (index !== -1) handle.recordings.splice(index, 1);
      } else if (!operation.signal.aborted && sent === undefined) {
        recording.startFailed = true;
      }
      throw cause;
    }
  }

  async stopVideo(operation: EngineCall): Promise<readonly VideoSegment[]> {
    this.openHandle('stopVideo');
    const video = this.recording;
    if (video === undefined) return [];
    if (video.kind === 'lease') return [await this.stopLeaseRecording(video, operation.signal)];
    if (this.device?.attached === true && video.confirmed !== true) return [];
    await this.stopScreenRecording(video, operation.signal);
    if (video.written !== undefined && video.written !== video.absolute && existsSync(video.written)) renameSync(video.written, video.absolute);
    if (!existsSync(video.absolute)) return [];
    return [{ data: await openAsBlob(video.absolute, { type: 'video/mp4' }), startedAt: video.startedAt }];
  }

  private async stopScreenRecording(video: ScreenRecording, signal: AbortSignal): Promise<void> {
    const attached = this.device?.attached === true;
    return raceAbort(() => {
      video.stopping ??= this.track(this.command('stop video recording', (client) => client.recording.record({ ...(attached ? {} : this.selection()), action: 'stop' })).then((result) => {
        const exported = 'outPath' in result ? result : undefined;
        video.written = exported?.outPath ?? video.absolute;
        if (this.recording === video) this.recording = undefined;
        if (video.recordOnlySession === true || exported?.recordOnlySession === true) this.screenReplaced();
      }, (cause: unknown) => {
        if (video.startFailed === true && isNoActiveRecording(cause)) {
          if (this.recording === video) this.recording = undefined;
          return;
        }
        video.stopping = undefined;
        throw cause;
      }));
      return video.stopping;
    }, signal, 'stop video recording');
  }

  private async startLeaseRecording(handle: OpenHandle, recorder: LeaseRecorder, signal: AbortSignal): Promise<void> {
    const { provider, lease, runId, targetName } = recorder;
    const started = recordLease(provider, lease, { runId, targetName, attemptId: handle.id, env: process.env, signal });
    const video: LeaseRecording = { kind: 'lease', recorder, started, dir: path.join(this.videoDir(handle), randomUUID().slice(0, 8)) };
    this.recording = video;
    handle.recordings.push(video);
    void started.catch(() => {
      if (this.recording === video) this.recording = undefined;
    });
    await raceAbort(started, signal, 'start video recording');
  }

  private async stopLeaseRecording(video: LeaseRecording, signal: AbortSignal): Promise<VideoSegment> {
    const { provider, lease } = video.recorder;
    video.stopping ??= (async () => {
      const recording = await video.started;
      try {
        return await stopProviderRecording({
          startedAt: recording.startedAt,
          stop: async (context) => {
            const result = await recording.stop(context);
            if (this.recording === video) this.recording = undefined;
            return result;
          },
        }, { dir: video.dir, provider: `device provider "${provider.name}"`, leaseId: lease.id, signal });
      } finally {
        if (video.discarded === true) removeDirectory(path.dirname(video.dir));
      }
    })().finally(() => {
      video.stopping = undefined;
    });
    return raceAbort(video.stopping, signal, 'stop video recording');
  }

  async dispose({ signal, timeoutMs, reuseSignal }: EngineDisposeOptions): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    const halfBudget = (): AbortSignal => (timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.floor(timeoutMs / 2)))]));
    let restoreFailure: { readonly cause: unknown } | undefined;
    if (this.localeToRestore !== undefined || this.localeChanges.size > 0) {
      await this.restoreLocale(halfBudget()).catch((cause: unknown) => {
        restoreFailure = { cause };
      });
    }
    let scrubError: unknown;
    if (this.bound !== undefined && this.stateLifecycle.needsCleanup) {
      try {
        await this.stateLifecycle.drainAndScrub({ signal, timeoutMs });
      } catch (cause) {
        scrubError = cause;
      }
    }
    const attached = this.device?.attached === true;
    const recording = this.recording;
    let stopFailure: { readonly cause: unknown } | undefined;
    if (attached && this.client !== undefined) {
      await this.settleInflight(halfBudget()).catch(() => undefined);
      if (recording?.kind === 'screen' && this.recording === recording) {
        const session = this.driving?.session ?? this.device?.session ?? '';
        if (recording.confirmed === true) {
          await this.stopScreenRecording(recording, signal).catch((cause: unknown) => {
            stopFailure = {
              cause: new EngineError(
                'ENGINE_FAILURE',
                `could not stop video recording on attached session "${session}" before worker dispose: ${cause instanceof Error ? cause.message : String(cause)}`,
                { retryable: false, cause },
              ),
            };
          });
        } else if (recording.starting !== undefined) {
          const lateClient = this.client;
          const lateStop = recording.starting.then(() => {
            if (recording.confirmed !== true) return;
            return lateClient.recording.record({ action: 'stop' }).then(
              () => {
                if (this.recording === recording) this.recording = undefined;
              },
              (cause: unknown) => {
                const detail = cause instanceof Error ? cause.message : String(cause);
                process.stderr.write(`warning: late video recording stop failed on attached session "${session}": ${detail}; stop it with \`npx agent-device record stop --session ${session}\`\n`);
              },
            );
          });
          void this.track(lateStop);
        }
      }
    }
    const client = this.client;
    const pendingDeviceOpen = this.openingDeviceSession;
    const keepSession =
      !this.deviceOnlySession &&
      pendingDeviceOpen === undefined &&
      restoreFailure === undefined &&
      scrubError === undefined &&
      reuseSignal !== undefined &&
      !reuseSignal.aborted &&
      this.device?.leaseId !== undefined &&
      recording?.kind !== 'screen';
    this.client = undefined;
    this.openingDeviceSession = undefined;
    this.deviceOnlySession = false;
    this.bound = undefined;
    this.driving = undefined;
    this.stateLifecycle.detach();
    this.generation = new Map();
    this.located.clear();
    this.unchangedCapture = undefined;
    this.appIdentity = undefined;
    this.installedApp = undefined;
    this.knownViewport = undefined;
    this.knownViewportReported = false;
    this.localeToRestore = undefined;
    let closing: Promise<void> | undefined;
    const close = (): void => {
      if (client === undefined || attached) return;
      closing ??= (async () => {
        let late = false;
        if (pendingDeviceOpen !== undefined) {
          await pendingDeviceOpen.catch(() => undefined);
          late = signal.aborted;
        }
        if (late && reuseSignal !== undefined && !reuseSignal.aborted) return;
        await client.sessions.close().then(() => {
          if (recording?.kind === 'screen' && this.recording === recording) this.recording = undefined;
        }).catch(() => undefined);
      })();
    };
    if (keepSession) reuseSignal.addEventListener('abort', close, { once: true });
    else close();
    try {
      const stopping = recording?.kind === 'lease' ? this.stopLeaseRecording(recording, signal).catch(() => undefined) : undefined;
      const videos = discardVideos(handle?.videoDir, handle?.recordings ?? []);
      await untilAborted(Promise.all([stopping, videos]), signal);
      if (closing !== undefined) await untilAborted(closing, signal);
    } finally {
      reuseSignal?.removeEventListener('abort', close);
    }
    if (restoreFailure !== undefined) throw restoreFailure.cause;
    if (stopFailure !== undefined) throw stopFailure.cause;
    // oxlint-disable-next-line typescript/only-throw-error -- rethrow the original scrub error once cleanup has finished
    if (scrubError !== undefined) throw scrubError;
  }

  openApp(app: string, options: StartAppOptions, signal: AbortSignal): Promise<void> {
    return this.lifecycle(signal, () => this.openReadable(app, options, signal));
  }

  private async openReadable(app: string, options: StartAppOptions, signal: AbortSignal, budget?: InputBudget): Promise<void> {
    const resumes = options.relaunch !== true;
    const android = this.options.platform === 'android';
    const before = resumes && android ? await this.frontPackage(signal) : undefined;
    await this.startApp(app, options, signal);
    let opened = await this.ensureReadable(app, signal, budget);
    if (!android || !showsCrashDialog(opened.nodes ?? [])) return;
    const id = this.handle?.launched.get(app) ?? app;
    if (resumes) {
      if (before === undefined || before === id) return;
      await this.startApp(app, { ...options, relaunch: true }, signal);
      opened = await this.ensureReadable(app, signal, budget);
    }
    const front = await this.frontPackage(signal);
    const crashed = showsCrashDialog(opened.nodes ?? []) ? front !== undefined || resumes : front !== undefined && front === before;
    if (front !== id && crashed) {
      throw new EngineError('ENGINE_FAILURE', `open ${app} failed: the app crashed as it started`, { retryable: false });
    }
  }

  private async frontPackage(signal: AbortSignal): Promise<string | undefined> {
    const front = await this.command('foreground app', (client) => client.command.appState({}), signal).catch((cause: unknown) => {
      if (signal.aborted) throw cause;
      return undefined;
    });
    return front !== undefined && 'package' in front ? front.package : undefined;
  }

  private async lifecycle<T>(signal: AbortSignal, work: () => Promise<T>, beforeOpen = false): Promise<T> {
    const handle = beforeOpen ? this.handle : this.openHandle('app operation');
    return this.appOperations.run(async () => {
      if (handle !== undefined && this.handle !== handle) throw invalidState('the handle has closed');
      return work();
    }, signal);
  }

  private async appCommand<T>(label: string, run: (client: AgentDeviceClient) => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const handle = this.handle;
    const result = await this.command(label, run);
    if (this.handle !== handle) throw invalidState('the handle has closed');
    return result;
  }

  private async startApp(app: string, options: StartAppOptions, signal: AbortSignal): Promise<void> {
    assertAppId(app);
    if (options.permissions !== undefined) assertPermissions('app.open({ permissions })', options.permissions, 'INVALID_ARGUMENT');
    const relaunch = options.relaunch === true;
    const configured = relaunch && app === this.pinnedApp;
    const launchArguments = launchArgumentsForOpen(this.options.platform, options.launchArguments) ?? (configured ? this.app.launchArguments : undefined);
    const permissions = options.permissions ?? (configured ? this.app.permissions : undefined);
    if (permissions !== undefined) await this.presetPermissions(app, permissions, signal);
    await this.timed('launch', this.launchApp(app, relaunch, launchArguments, signal));
  }

  private async launchApp(app: string, relaunch: boolean, launchArguments: ResolvedLaunchArguments | undefined, signal: AbortSignal): Promise<void> {
    const launchArgs = launchArgumentList(this.options.platform, launchArguments);
    const result = await this.appCommand(
      `open ${app}`,
      (client) =>
        client.apps.open({
          app,
          ...this.selection(),
          snapshot: false,
          ...(relaunch ? { relaunch: true } : {}),
          ...(launchArgs === undefined ? {} : { launchArgs: [...launchArgs] }),
        }),
      signal,
    ).catch((error: unknown) => {
      throw appNotInstalled(error, app, this.where);
    });
    this.rememberApp(app, result.appBundleId, result.appName);
    this.launched(result.appBundleId ?? result.appName ?? app);
  }

  private async ensureReadable(app: string, signal: AbortSignal, budget?: InputBudget): Promise<Capture> {
    const label = `open ${app}`;
    const handle = this.handle;
    const deadline = budget === undefined ? new Deadline(LAUNCH_READ_RETRY_CAP_MS) : waitDeadline(budget.remainingMs());
    let until = deadline;
    let last: Error | undefined;
    while (!until.expired()) {
      if (this.handle !== handle) throw invalidState('the handle has closed');
      if (signal.aborted) throw cancelled(`${label} cancelled`);
      const reads = this.inputBudget(label, { signal, timeoutMs: until.remaining() });
      try {
        return await this.snapshot(signal, true, reads);
      } catch (cause) {
        if (signal.aborted) throw cause;
        if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') break;
        if (!isTransientLaunchRead(cause)) throw cause;
        last = cause;
        if (isAppNotRunning(cause)) until = Deadline.min(until, new Deadline(LAUNCH_READ_RETRY_CAP_MS));
        if (until.remaining() <= LAUNCH_READ_RETRY_MS) break;
        await sleep(LAUNCH_READ_RETRY_MS, signal);
      }
    }
    if (this.handle !== handle) throw invalidState('the handle has closed');
    if (signal.aborted) throw cancelled(`${label} cancelled`);
    const detail = last === undefined ? 'could not be read before the timeout' : `stayed unreadable: ${last.message}`;
    throw new EngineError('ENGINE_FAILURE', `${label} launched the app, but its screen ${detail}`, {
      retryable: false,
      ...(last === undefined ? {} : { cause: last }),
    });
  }

  private async presetPermissions(app: string, permissions: LaunchPermissions, signal: AbortSignal): Promise<void> {
    if (permissions === 'all') {
      await this.permission('all', 'grant', app, signal);
      return;
    }
    const entries = Object.entries(permissions).filter(
      (entry): entry is [DevicePermission, PermissionState] => entry[1] !== undefined,
    );
    for (const [permission, state] of entries) await this.permission(permission, state, app, signal);
  }

  async setPermission(permission: DevicePermission, state: PermissionState, signal: AbortSignal): Promise<void> {
    assertPermission('context.setPermission', permission, state, 'INVALID_ARGUMENT');
    await this.permission(permission, state, this.pinnedApp, signal);
  }

  private async permission(permission: DevicePermission | 'all', state: PermissionState, app: string | undefined, signal: AbortSignal): Promise<void> {
    await this.deviceCommand(
      `permission ${permission} ${state}`,
      (client) => client.settings.update({ setting: 'permission', permission, state, ...this.selection(), ...(app === undefined ? {} : { app }) }),
      signal,
    ).catch((error: unknown) => {
      throw app === undefined ? error : appNotInstalled(error, app, this.where, `permission ${permission} ${state} for`);
    });
  }

  private async deliverLink(url: URL, app: string | undefined, signal: AbortSignal): Promise<void> {
    const target = app ?? this.pinnedApp;
    if (target === undefined && this.options.platform === 'ios') {
      throw new TestError(
        'INVALID_ARGUMENT',
        "screen.navigate() needs an app on iOS: pass { app }, or pin one with the engine's app.bundleId or app.appPath; the session observes the app a link is opened into",
      );
    }
    const result = await this.appCommand(
      'screen.navigate',
      (client) => client.apps.open({
        ...this.selection(),
        snapshot: false,
        ...(target === undefined ? { app: url.href } : { app: target, url: url.href }),
      }),
      signal,
    ).catch((cause: unknown) => {
      if (target !== undefined) {
        const failure = appNotInstalled(cause, target, this.where);
        if (failure !== cause && failure instanceof ConfigurationError) throw new ConfigurationError('TEST_SETUP_FAILED', failure.message);
      }
      if (!(cause instanceof EngineError)) throw new EngineError('ENGINE_FAILURE', 'screen.navigate failed to open the link', { retryable: false });
      const label = linkLabel(url.href);
      let message = cause.message.replaceAll(url.href, () => label);
      if (url.username || url.password) message = message.replaceAll(url.href.slice(url.protocol.length + 1), () => label);
      if (url.search) message = message.replaceAll(url.search, '');
      if (url.hash) message = message.replaceAll(url.hash, '');
      throw new EngineError(cause.code, message, { retryable: cause.retryable });
    });
    this.rememberApp(target, result.appBundleId, result.appName);
    this.launched(result.appBundleId ?? (target === undefined ? undefined : (result.appName ?? target)));
  }

  private rememberApp(target: string | undefined, bundle: string | undefined, name: string | undefined): void {
    const handle = this.openHandle('launch');
    const { launched } = handle;
    const id = bundle ?? (target === undefined ? undefined : launched.get(target) ?? target);
    handle.session = { id };
    handle.appClosed = false;
    this.deviceOnlySession = false;
    if (id === undefined || target === undefined) return;
    if (target === this.pinnedApp) handle.pinnedId = id;
    launched.set(id, id);
    launched.set(target, id);
    if (name !== undefined) launched.set(name, id);
  }

  private launched(identity: string | undefined): void {
    if (identity !== undefined) this.appIdentity = identity;
    this.launching = true;
    this.screenReplaced();
    this.launchRestUntil = this.options.platform === 'android' ? Number.POSITIVE_INFINITY : undefined;
  }

  private screenReplaced(): void {
    this.markAction(undefined);
    this.generation = new Map();
    this.located.clear();
  }

  closeApp(signal: AbortSignal): Promise<void> {
    if (this.device?.attached === true) {
      return Promise.reject(unsupported(`app.close() would end agent-device session "${this.driving?.session ?? this.device.session ?? ''}", which this run attached to and does not own; relaunch with app.open({ restart: true }) instead`));
    }
    return this.lifecycle(signal, async () => {
      const handle = this.handle;
      if (handle !== undefined) handle.closingApp = true;
      try {
        while (this.openingDeviceSession !== undefined) {
          await raceAbort(this.openingDeviceSession.catch(() => undefined), signal, 'app.close');
        }
        const app = this.pinnedApp;
        if (app === undefined || !this.handle?.launched.has(app)) {
          if (this.handle?.session === undefined && !this.deviceOnlySession) {
            if (this.handle !== undefined) this.handle.appClosed = true;
            return;
          }
          await this.appCommand('app.close', (client) => client.sessions.close(), signal);
          this.forgetRemovedApp(undefined, undefined, true);
          this.deviceOnlySession = false;
          if (this.handle !== undefined) this.handle.appClosed = true;
          return;
        }
        await this.appCommand('app.close', (client) => client.apps.close({ ...this.selection(), app }), signal);
        this.forgetRemovedApp(app, app, true);
        this.deviceOnlySession = false;
        if (this.handle !== undefined) this.handle.appClosed = true;
      } finally {
        if (handle !== undefined) handle.closingApp = false;
      }
    });
  }

  openRequestedApp(options: AppLaunchOptions, signal: AbortSignal, budget?: InputBudget): Promise<void> {
    return this.lifecycle(signal, async () => {
      const app = options.app ?? this.pinnedApp;
      if (app === undefined) throw unsupported(`app.open() needs the target's \`app.bundleId\`, or ${UNINSTALLED_BUILD}`);
      const running = this.handle?.launched.has(app) === true;
      if (running && options.restart !== true && (options.launchArguments !== undefined || options.permissions !== undefined)) {
        const hint = app === this.pinnedApp && this.device?.attached !== true ? ' or call app.close() first' : '';
        throw new TestError('INVALID_ARGUMENT', `the app is already running; pass { restart: true }${hint}`);
      }
      await this.openReadable(app, obj({ relaunch: !running || options.restart === true, launchArguments: options.launchArguments, permissions: options.permissions }), signal, budget);
    });
  }

  navigate(url: URL, app: string | undefined, signal: AbortSignal, input?: InputBudget): Promise<void> {
    const timeout = new AbortController();
    return this.lifecycle(AbortSignal.any([signal, timeout.signal]), async () => {
      const target = app ?? this.pinnedApp;
      if (target !== undefined && target === this.pinnedApp && this.handle?.launched.has(target) !== true) {
        await this.startApp(target, { relaunch: true }, signal);
      }
      const deliver = () => this.deliverLink(url, app, signal);
      if (input === undefined) return deliver();

      let pending: Promise<void> | undefined;
      try {
        await input.send(() => (pending = deliver()));
      } catch (cause) {
        if (pending === undefined || !(cause instanceof EngineError) || cause.code !== 'ACTION_MAY_HAVE_COMMITTED') throw cause;
        timeout.abort(cause);
        await pending;
      }
    });
  }

  installApp(appPath: string | undefined, options: InstallAppOptions, signal: AbortSignal): Promise<InstalledApp> {
    return this.lifecycle(signal, () => this.install(appPath, options, signal), true);
  }

  private async install(appPath: string | undefined, options: InstallAppOptions, signal: AbortSignal): Promise<InstalledApp> {
    const build = appPath ?? this.app.appPath;
    if (build === undefined) throw invalidState("installApp needs a build: pass a path, or name one with the engine's app.appPath");
    const resolved = path.resolve(this.projectRoot, build);
    const daemonCanResolve = this.device?.daemon !== undefined && path.isAbsolute(build);
    if (appPath !== undefined && (appPath.trim() === '' || (!daemonCanResolve && !existsSync(resolved)))) {
      throw new TestError('INVALID_ARGUMENT', `app.install(${JSON.stringify(appPath)}): no build at ${resolved}; the path resolves against the project root`);
    }
    const selection = this.selection();
    const engineBuild = appPath === undefined || (this.app.appPath !== undefined && resolved === path.resolve(this.projectRoot, this.app.appPath));
    const app = options.app ?? (engineBuild ? this.app.bundleId : undefined) ?? (options.reinstall === true ? this.pinnedApp : undefined);
    if (options.reinstall === true && app === undefined) {
      throw invalidState("reinstall needs an app: pass `app`, or pin one with the engine's app.bundleId or app.appPath");
    }
    const result: InstallIdentity = await this.appCommand(
      `install ${resolved}`,
      (client) =>
        options.reinstall === true && app !== undefined
          ? client.apps.reinstall({ ...selection, app, appPath: resolved })
          : client.apps.install({ ...selection, ...(app === undefined ? {} : { app }), appPath: resolved }),
      signal,
    );
    const installed: InstalledApp = installedIdentity(result, app, resolved, "the engine's `app.bundleId` or installApp's `app` option");
    if (options.reinstall === true && app !== undefined) this.forgetRemovedApp(app, installed.app);
    if (engineBuild) {
      const pinned = this.pinnedApp;
      this.installedApp = installed.app;
      if (this.handle !== undefined && this.pinnedApp !== pinned) this.handle.pinnedId = undefined;
    }
    return installed;
  }

  private forgetRemovedApp(target: string | undefined, removed: string | undefined, closed = false): void {
    const handle = this.handle;
    if (handle === undefined) return;
    const { launched } = handle;
    const canonical = (name: string | undefined) => name === undefined ? undefined : launched.get(name) ?? name;
    const ids = new Set([canonical(target), canonical(removed)]);
    if (closed || ids.has(handle.session?.id)) handle.session = undefined;
    if (ids.has(handle.pinnedId)) handle.pinnedId = undefined;
    this.appIdentity = undefined;
    this.launching = false;
    this.screenReplaced();
    for (const [alias, id] of launched) {
      if (ids.has(id)) launched.delete(alias);
    }
  }

  uninstallApp(app: string | undefined, signal: AbortSignal): Promise<boolean> {
    return this.lifecycle(signal, () => this.uninstall(app, signal));
  }

  private async uninstall(app: string | undefined, signal: AbortSignal): Promise<boolean> {
    const target = this.appArgument('uninstallApp', app);
    const result = await this.appCommand(`uninstall ${target}`, (client) => client.apps.uninstall({ ...this.selection(), app: target }), signal);
    const removed = typeof result['appId'] === 'string' ? result['appId'] : target;
    this.forgetRemovedApp(target, removed);
    if (target === this.installedApp || removed === this.installedApp) this.installedApp = undefined;
    return result['wasInstalled'] === true;
  }

  async isAppInstalled(app: string | undefined, signal: AbortSignal): Promise<boolean> {
    const target = this.appArgument('isAppInstalled', app);
    const apps = await this.command('list apps', (client) => client.apps.list({ ...this.selection(), appsFilter: 'all' }), signal);
    return apps.some((entry) => listsApp(entry, target));
  }

  private appArgument(method: string, app: string | undefined): string {
    const target = app ?? this.pinnedApp;
    if (target === undefined) {
      throw invalidState(`${method} needs an app: pass a bundle id or package, pin one with the engine's app.bundleId, or ${UNINSTALLED_BUILD}`);
    }
    return target;
  }

  private async snapshot(signal: AbortSignal, interactiveOnly: boolean, budget: InputBudget, mode: SnapshotMode = 'settle'): Promise<Capture> {
    const handle = this.handle;
    let last: Capture = { startedAt: Date.now(), durationMs: 0, action: this.actions };
    for (const backoffMs of SPARSE_RETRY_BACKOFF_MS) {
      if (backoffMs > 0) {
        if (budget.remainingMs() <= backoffMs + last.durationMs) return last;
        await sleep(backoffMs, signal);
      }
      if (this.handle !== handle) throw invalidState('the handle has closed');
      if (signal.aborted) throw new EngineError('CANCELLED', 'snapshot cancelled', { retryable: false });
      const startedAt = Date.now();
      const action = this.actions;
      try {
        last = { ...(await this.capture(signal, interactiveOnly, budget, mode)), startedAt, durationMs: Date.now() - startedAt, action };
      } catch (cause) {
        if (backoffMs > 0 && !signal.aborted && cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') {
          if (this.handle !== handle) throw invalidState('the handle has closed');
          return last;
        }
        throw cause;
      }
      if (this.handle !== handle) throw invalidState('the handle has closed');
      this.launching = false;
      if (last.appBundleId !== undefined || last.appName !== undefined) {
        this.appIdentity = last.appBundleId ?? last.appName;
      }
      if (last.snapshotQuality?.state !== 'sparse') {
        if (this.options.platform !== 'ios' || interactiveOnly) return last;
        return { ...last, focusRead: startedAt - this.lastActionAt < this.transitionMs ? 'transition' : 'settled' };
      }
      if (mode === 'point') return last;
    }
    return last;
  }

  private async capture(signal: AbortSignal, interactiveOnly: boolean, budget: InputBudget, mode: SnapshotMode): Promise<RawSnapshot> {
    const take = (): Promise<RawSnapshot> =>
      budget.read((requestSignal) =>
        this.timed('snapshot', this.command('snapshot', async (client) => {
          const raw = await client.capture.snapshot({ interactiveOnly, signal: requestSignal });
          if (this.inDp() && raw.coordinates?.unit === 'px') throw densityUnknown('snapshot');
          return raw;
        }, requestSignal)),
      );
    try {
      return await take();
    } catch (cause) {
      if (mode === 'point' || signal.aborted || !isSnapshotPresentationFailure(cause)) throw cause;
      return take();
    }
  }

  private shownViewport(viewport: ViewportSize): ViewportSize {
    if (this.options.platform !== 'android') return viewport;
    return { width: Math.round(viewport.width), height: Math.round(viewport.height) };
  }

  private async snapshotOrEmpty(operation: EngineCall, interactiveOnly: boolean, budget: InputBudget): Promise<Capture> {
    try {
      return await this.snapshot(operation.signal, interactiveOnly, budget);
    } catch (cause) {
      if (!this.managesApp && cause instanceof EngineError && cause.code === 'INVALID_STATE') return { nodes: [], startedAt: Date.now(), durationMs: 0, action: this.actions };
      throw cause;
    }
  }

  private async locateSnapshot(operation: EngineCall, budget: InputBudget): Promise<Capture | undefined> {
    const startedMs = Date.now();
    try {
      return await this.snapshotOrEmpty(operation, false, budget);
    } catch (cause) {
      const arriving = isUnreadableCapture(cause) || (this.launching && isAppNotRunning(cause));
      if (operation.signal.aborted || !arriving || budget.remainingMs() < Date.now() - startedMs) throw cause;
      return undefined;
    }
  }

  private learnScreen(read: ViewportSize | undefined, reported: boolean): { screen: ViewportSize | undefined; reported: boolean } {
    const before = this.knownViewport;
    if (this.options.platform === 'ios') {
      if (read !== undefined && (before === undefined || sameScreen(read, before))) this.knownViewport = read;
      return { screen: read, reported };
    }
    if (read !== undefined && (reported || before === undefined || (this.knownViewportReported ? turnedScreen(read, before) : sameScreen(read, before)))) {
      this.knownViewport = read;
      this.knownViewportReported = reported;
    }
    return { screen: this.knownViewport, reported: this.knownViewportReported };
  }

  private project(raw: Capture, keyboardCheck = false): ProjectedScreen {
    const projection = projectSnapshot(raw.nodes ?? [], {
      mintId: () => {
        this.idCounter += 1;
        return `n${this.idCounter}`;
      },
      viewport: raw.viewport,
      refsGeneration: raw.refsGeneration,
      keyboard: keyboardBand(raw.nodes ?? [], raw.keyboard, raw.viewport),
    });
    const { screen, reported } = this.learnScreen(projection.viewport, raw.viewport !== undefined);
    const shown = keyboardShownIn(raw, isTruncated(raw));
    const keyboardOn = this.knownViewport ?? screen;
    const projected = {
      ...projection,
      originUnknown: raw.warnings?.includes(ORIGIN_WARNING) === true,
      screen,
      screenReported: reported,
      density: raw.coordinates?.unit === 'dp' ? raw.coordinates.pixelDensity : undefined,
      read: {
        startedAt: raw.startedAt,
        durationMs: raw.durationMs,
        action: raw.action,
        complete: !isTruncated(raw),
        layout: layoutOf(projection.index),
        keyboardVisible: typeof shown === 'boolean' ? shown : undefined,
        keyboardBlock: this.options.platform === 'ios' ? tapCaptureBlock(raw, shown) : undefined,
        keyboardSettling: this.options.platform === 'ios' && typeof shown !== 'boolean' && shown.settling === true,
        keyboardTop: keyboardOn === undefined ? undefined : keyboardTop(raw, keyboardOn),
      },
    };
    this.latestScreen = projected;
    if (!keyboardCheck) this.screenReadAction = raw.action;
    this.unchangedCapture = { raw, projected, at: Date.now() };
    return projected;
  }

  private async viewportFor(read: ViewportSize | undefined, signal: AbortSignal, budget: InputBudget): Promise<ViewportSize> {
    if (read !== undefined && this.options.platform === 'android') return read;
    const known = this.knownViewport;
    if (known !== undefined) {
      if (read === undefined) return known;
      if (!sameScreen(read, known)) {
        const probed = await this.probeViewport(signal, budget);
        if (probed !== undefined && !sameScreen(read, probed)) return known;
      }
      this.knownViewport = read;
      return read;
    }
    const probed = await this.probeViewport(signal, budget);
    if (probed === undefined) {
      throw new EngineError(
        'ENGINE_FAILURE',
        'the device reported no screen geometry: the snapshot has no bounds and the screenshot no logical size, so the viewport is unknown',
        { retryable: false },
      );
    }
    this.knownViewport = probed;
    return probed;
  }

  private inDp(): boolean {
    return this.options.platform === 'android' && this.options.coordinates !== 'px';
  }

  private async probeViewport(signal: AbortSignal, budget: InputBudget): Promise<ViewportSize | undefined> {
    const result = await this.captureScreenshot(signal, async (shot) => shot, {}, budget);
    return logicalScreenSize(result);
  }

  private locationFor(raw: RawSnapshot, projected: ProjectedScreen, viewport: ViewportSize): string | undefined {
    const title = screenTitle({ ...projected, viewport: projected.originUnknown ? undefined : viewport }, this.options.platform);
    return screenLocation(this.locationApp(raw), title);
  }

  async viewport(operation: EngineCall, budget: InputBudget): Promise<ViewportSize> {
    const raw = await this.snapshotOrEmpty(operation, this.interactiveSnapshots, budget);
    const projected = this.project(raw);
    const { width, height } = this.shownViewport(await this.viewportFor(projected.screen, operation.signal, budget));
    return { width, height };
  }

  async observe(operation: EngineCall, options: EngineObserveOptions | undefined, budget: InputBudget): Promise<EngineSnapshot> {
    this.requireApp();
    if (options?.pixels === true && options.fullPage === true) throw unsupported('a device observation captures the screen; there is no page beyond it to capture');
    const raw = await this.snapshotOrEmpty(operation, this.interactiveSnapshots, budget);
    const projected = this.project(raw);
    this.generation = new Map(projected.index.map((entry) => [entry.id, this.bind(entry, projected)]));
    const viewport = await this.viewportFor(projected.screen, operation.signal, budget);
    const location = this.locationFor(raw, projected, viewport);
    const capture = options?.pixels === true ? await this.capturePixels(operation, projected, viewport, { normalizeStatusBar: options.comparable === true }, budget) : undefined;
    const { keyboardVisible } = projected.read;
    const shown = this.shownViewport(viewport);
    return {
      root: screenRoot(projected.roots, shown),
      viewport: shown,
      ...(isTruncated(raw) ? { truncated: true } : {}),
      ...(keyboardVisible === undefined ? {} : { keyboardVisible }),
      ...(location === undefined ? {} : { location }),
      ...(capture?.pixels === undefined ? {} : { pixels: capture.pixels }),
      ...(capture === undefined ? {} : { maskedRegionCount: capture.masked }),
    };
  }

  async locate(expression: LocatorExpression, operation: EngineCall, budget: InputBudget): Promise<readonly SemanticNode[]> {
    this.requireApp();
    const raw = await this.locateSnapshot(operation, budget);
    if (raw === undefined) return [];
    const projected = this.project(raw);
    this.traceScreen(raw, projected);
    const matches = resolveExpression(expression, projected.index, this.options.platform);
    for (const entry of matches) this.located.set(entry.id, { ...this.bind(entry, projected), locatedBy: expression });
    for (const oldest of this.located.keys()) {
      if (this.located.size <= MAX_LOCATED_REFS) break;
      this.located.delete(oldest);
    }
    return matches.map((entry) => {
      const node = withEmptyState(entry.node);
      if (!projected.read.keyboardSettling) return node;
      const { rect: _rect, ...withoutBox } = node;
      return withoutBox;
    });
  }

  private locationApp(raw: RawSnapshot): string | undefined {
    const foreground = raw.appBundleId ?? raw.appName ?? this.appIdentity;
    const pinned = this.pinnedApp;
    if (foreground === undefined || pinned === undefined) return foreground;
    const launched = this.handle?.launched;
    const canonical = (app: string): string => launched?.get(app) ?? app;
    const pinnedId = this.handle?.pinnedId ?? canonical(pinned);
    const isPinned = raw.appBundleId === undefined ? canonical(foreground) === pinnedId : raw.appBundleId === pinnedId;
    return isPinned ? 'app' : foreground;
  }

  private traceScreen(raw: RawSnapshot, projected: ProjectedScreen): void {
    const handle = this.handle;
    const known = this.knownViewport;
    const onEvent = handle?.onEvent;
    if (handle?.traced !== true || onEvent === undefined || known === undefined) return;
    const viewport = this.shownViewport(known);
    const location = this.locationFor(raw, projected, viewport);
    const snapshot: EngineSnapshot = {
      root: screenRoot(projected.roots, viewport),
      viewport,
      ...(isTruncated(raw) ? { truncated: true } : {}),
      ...(location === undefined ? {} : { location }),
    };
    try {
      onEvent({ type: 'snapshot', snapshot });
    } catch {
    }
  }

  async viewportIntersection(ref: NodeRef, operation: EngineCall, budget: InputBudget): Promise<ViewportIntersection> {
    this.requireApp();
    const entry = this.resolveRef(ref);
    const rect = entry.node.rect;
    if (entry.originUnknown) {
      throw new EngineError('UNSUPPORTED_CAPABILITY', `whether node ${ref.id} is in the viewport is unknown: the ${ORIGIN_UNKNOWN_BOUNDS}`, {
        retryable: false,
      });
    }
    if (rect === undefined) {
      throw new EngineError('UNSUPPORTED_CAPABILITY', `node ${ref.id} has no bounds on the screen, so whether it is in the viewport is unknown`, {
        retryable: false,
      });
    }
    const screen = await this.viewportFor(entry.captureViewport, operation.signal, budget);
    const width = Math.min(rect.x + rect.width, screen.width) - Math.max(rect.x, 0);
    const height = Math.min(rect.y + rect.height, screen.height) - Math.max(rect.y, 0);
    return { intersects: width > 0 && height > 0 };
  }

  private resolveRef(ref: NodeRef): NodeBinding {
    const entry = this.located.get(ref.id) ?? this.generation.get(ref.id);
    if (entry === undefined) {
      throw new EngineError('NODE_STALE', `node ${ref.id} is not part of the newest observation`, { retryable: true });
    }
    return entry;
  }

  private actionTarget(entry: NodeBinding, control = false): { ref: string } {
    const ref = control ? entry.controlRef : entry.ref;
    if (ref === '') throw notActionable(`node ${entry.id} has no agent-device ref to act on`);
    return { ref: entry.refsGeneration === undefined ? `@${ref}` : formatPinnedRef(ref, entry.refsGeneration) };
  }

  private controlOf(entry: ProjectedNode, snapshot: readonly ProjectedNode[]): ProjectedNode {
    const role = entry.node.role;
    if (role !== 'switch' && role !== 'checkbox') return menuTriggerOf(entry, snapshot) ?? entry;
    let control = entry;
    let depth = 0;
    for (const candidate of snapshot) {
      if (candidate.ref === '' || candidate.node.role !== role || !isWithin(candidate, entry)) continue;
      const candidateDepth = depthBelow(candidate, entry);
      if (candidateDepth > depth) {
        control = candidate;
        depth = candidateDepth;
      }
    }
    return control;
  }

  private bind(entry: ProjectedNode, snapshot: ProjectedScreen): NodeBinding {
    const { children: _children, ...node } = entry.node;
    const control = this.controlOf(entry, snapshot.index);
    const place = lookalikesIn(snapshot.index).places.get(entry);
    return {
      id: entry.id,
      ref: entry.ref,
      node,
      controlRef: control.ref,
      tapBlock: tapBlock(entry, snapshot),
      controlTapBlock: tapBlock(control, snapshot),
      originUnknown: snapshot.originUnknown,
      captureViewport: snapshot.screen,
      takesText: mayTakeText(entry.node),
      ordinal: place?.ordinal ?? -1,
      lookalikes: place?.group.length ?? 0,
      refsGeneration: snapshot.refsGeneration,
      read: snapshot.read,
      locatedBy: undefined,
    };
  }

  private current(entry: NodeBinding): NodeBinding {
    const latest = this.latestScreen;
    if (latest === undefined || entry.refsGeneration === latest.refsGeneration) return entry;
    const found = this.samePlace(entry, latest.index);
    if (found === undefined) {
      throw new EngineError('NODE_STALE', `node ${entry.id} changed since it was located; re-resolve`, { retryable: true });
    }
    return this.bind(found, latest);
  }

  private samePlace(entry: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode | undefined {
    const found = this.refind(entry, index);
    return found !== undefined && sameRect(found.node.rect, entry.node.rect) ? found : undefined;
  }

  private refind(entry: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode | undefined {
    const candidates = lookalikes(entry).alike(index);
    if (candidates.length <= 1 || entry.node.rect === undefined) return candidates[0];
    const was = centreOf(entry.node.rect);
    let best = candidates[0];
    let bestDistance = Number.POSITIVE_INFINITY;
    const ordered = candidates.length === entry.lookalikes;
    for (const [position, candidate] of candidates.entries()) {
      if (candidate.node.rect === undefined) continue;
      const at = centreOf(candidate.node.rect);
      const distance = Math.hypot(at.x - was.x, at.y - was.y);
      if (distance < bestDistance || (distance === bestDistance && ordered && position === entry.ordinal)) {
        best = candidate;
        bestDistance = distance;
      }
    }
    return best;
  }

  private onlyMatch(locatedBy: LocatorExpression, original: NodeBinding, index: readonly ProjectedNode[], keyed: boolean): ProjectedNode {
    const matches = resolveExpression(locatedBy, index, this.options.platform);
    const [found] = matches;
    if (matches.length !== 1 || found === undefined) throw coverMoved(original);
    if (keyed && !typesIntoNode({ node: found.node, takesText: mayTakeText(found.node) })) {
      throw notActionable(`node ${original.id} stopped taking keys while it waited for its cover to go, so the key would reach whichever field has focus; nothing was sent`);
    }
    if (found.node.role !== original.node.role) throw coverMoved(original);
    return found;
  }

  private dropTarget(ref: NodeRef, retrying: boolean): NodeBinding {
    const entry = this.resolveRef(ref);
    if (!retrying) return this.current(entry);
    const latest = this.latestScreen;
    if (latest === undefined || entry.locatedBy === undefined) throw coverMoved(entry);
    return this.bind(this.onlyMatch(entry.locatedBy, entry, latest.index, false), latest);
  }

  private retriesCover(cause: unknown, operation: EngineCall, input: InputBudget, nextTryMs: number): boolean {
    if (operation.origin !== 'test' || input.hasSent) return false;
    if (!(cause instanceof KeyboardCoverError) && !isCoveredRefusal(cause)) return false;
    return input.remainingMs() > COVER_POLL_MS + nextTryMs;
  }

  private async waitOutTransition(operation: EngineCall, budget: InputBudget, interval = this.transitionMs): Promise<void> {
    await raceAbort(async () => {
      const remaining = interval - (Date.now() - this.lastActionAt);
      if (remaining <= 0) return;
      this.unchangedCapture = undefined;
      const available = budget.remainingMs();
      if (available > 0) await this.timed('wait.transition', sleep(Math.min(remaining, available), operation.signal));
      if (available < remaining) {
        throw new EngineError('OPERATION_TIMEOUT', 'transition could not finish within the action budget', { retryable: false });
      }
    }, operation.signal, 'transition wait');
  }

  private readsLastAction(read: ScreenRead): boolean {
    return read.action === this.actions && read.startedAt - this.lastActionAt >= SAME_SCREEN_READ_MS;
  }

  private transitionWait(entry: NodeBinding): number {
    if (Date.now() - this.lastActionAt >= this.transitionMs) return 0;
    const before = this.screenBeforeAction;
    if (before === undefined) return this.transitionMs;
    if (!this.readsLastAction(entry.read)) return Math.min(SAME_SCREEN_READ_MS, this.transitionMs);
    const unchanged =
      before.read.complete &&
      entry.read.complete &&
      before.read.keyboardVisible === entry.read.keyboardVisible &&
      before.read.layout === entry.read.layout &&
      this.samePlace(entry, before.index) !== undefined;
    return unchanged ? 0 : this.transitionMs;
  }

  private async pan(client: AgentDeviceClient, drags: readonly Drag[], durationMs: number, settle: SettleOptions, input: InputBudget, signal: AbortSignal): Promise<void> {
    const needed = drags.length * durationMs;
    const remaining = input.remainingMs();
    if (needed >= remaining) {
      const short = new EngineError('OPERATION_TIMEOUT', `the swipe's drags take ${needed} ms, but only ${Math.max(0, Math.floor(remaining))} ms of its timeout remain`, { retryable: false });
      throw new EngineError('OPERATION_TIMEOUT', `${short.message}. Nothing was sent.`, { retryable: false, cause: short });
    }
    for (const [index, drag] of drags.entries()) {
      if (signal.aborted) throw new EngineError('CANCELLED', 'swipe cancelled', { retryable: false });
      const last = index === drags.length - 1;
      await input.swipe(() => client.interactions.pan({ ...drag, durationMs, ...(last ? settle : {}) }), durationMs);
    }
  }

  private noteGesture(operation: EngineCall): void {
    if (operation.origin === 'test') this.skippedStabilizationAt = Date.now();
  }

  private async settled(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input: boolean,
    read: boolean,
    pick?: (index: readonly ProjectedNode[]) => ProjectedNode | undefined,
  ): Promise<NodeBinding> {
    let current = entry;
    let fresh = !read;
    for (;;) {
      const wait = this.transitionWait(current);
      if (wait === 0 && fresh) return current;
      await this.waitOutTransition(operation, budget, wait);
      current = await this.relocated(current, operation, budget, input, pick);
      fresh = true;
    }
  }

  private async steadied(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input: boolean,
    deadline: number,
    pick?: (index: readonly ProjectedNode[]) => ProjectedNode | undefined,
  ): Promise<NodeBinding> {
    let current = entry;
    for (;;) {
      const startsAt = Date.now() + STEADY_POLL_MS;
      if (startsAt >= deadline) return current;
      if (startsAt + current.read.durationMs >= Date.now() + budget.remainingMs()) {
        throw new EngineError('OPERATION_TIMEOUT', 'the action budget cannot fit the check that the screen stopped moving', { retryable: false });
      }
      await this.timed('wait.stability', sleep(STEADY_POLL_MS, operation.signal));
      if (operation.signal.aborted) throw new EngineError('CANCELLED', 'stability wait cancelled', { retryable: false });
      const next = await this.relocated(current, operation, budget, input, pick);
      const steady =
        current.read.complete &&
        next.read.complete &&
        next.read.layout === current.read.layout &&
        sameRect(current.node.rect, next.node.rect);
      current = next;
      if (steady) return current;
    }
  }

  private relocated(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input = false,
    pick: (index: readonly ProjectedNode[]) => ProjectedNode | undefined = (index) => this.refind(entry, index),
  ): Promise<NodeBinding> {
    return this.timed('relocate', this.refreshBinding(entry, operation, budget, input, pick));
  }

  private async refreshBinding(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input: boolean,
    pick: (index: readonly ProjectedNode[]) => ProjectedNode | undefined,
  ): Promise<NodeBinding> {
    const raw = await this.snapshotOrEmpty(operation, false, budget);
    const projected = this.project(raw);
    if (entry.read.keyboardSettling && !projected.read.keyboardSettling) {
      throw new EngineError('NODE_STALE', `keyboard settled after locating node ${entry.id}; re-resolve`, { retryable: true });
    }
    const found = pick(projected.index);
    if (input && (isTruncated(raw) || found === undefined || !sameInputPolicy(entry.node, found.node))) {
      throw new EngineError('NODE_STALE', `input node ${entry.id} changed before mutation; observe and authorize it again`, { retryable: true });
    }
    if (found === undefined) {
      throw new EngineError('NODE_STALE', `node ${entry.id} changed during transition; re-resolve`, { retryable: true });
    }
    return this.bind(found, projected);
  }

  private markAction(before: ProjectedScreen | undefined): void {
    this.screenBeforeAction = before !== undefined && this.readsLastAction(before.read) ? before : undefined;
    this.actions += 1;
    this.lastActionAt = Date.now();
    this.unchangedCapture = undefined;
    this.launchRestUntil = undefined;
  }

  private fieldFocus(field: NodeBinding): 'pending' | 'confirmed' | undefined {
    const capture = this.unchangedCapture;
    const states = field.node.states;
    if (!capture?.raw.focusRead || isTruncated(capture.raw) || !field.ref) return undefined;
    if (field.node.role !== 'textbox') return undefined;
    if (states?.disabled || states?.hidden || states?.secure || states?.readonly) return undefined;
    const { index } = capture.projected;
    if (!index.some(entry => entry.id === field.id)) return undefined;
    if (index.some(entry => entry.id !== field.id && entry.node.states?.focused)) return undefined;
    if (capture.raw.focusRead === 'transition') return 'pending';
    return states?.focused ? 'confirmed' : undefined;
  }

  private async focusField(client: AgentDeviceClient, field: NodeBinding, operation: EngineCall, input: InputBudget): Promise<void> {
    if (field.node.role !== 'textbox') {
      throw unsupported(`agent-device can only focus editable fields; node ${field.id} is ${field.node.role ?? 'unknown'}`);
    }
    const deterministic = operation.origin === 'test';
    if (deterministic && this.fieldFocus(field) === 'confirmed') return;
    await input.press(client, { ...await this.tapTarget(field, operation, input, 'press'), ...(deterministic ? {} : this.settleOptions) });
  }

  private async aimed(
    entry: NodeBinding,
    kind: LocatorAction['kind'],
    operation: EngineCall,
    input: InputBudget,
    refuseFill: (binding: NodeBinding) => EngineError,
  ): Promise<{ readonly target: NodeBinding; readonly steadyUntil: number }> {
    const deterministic = operation.origin === 'test';
    const filling = kind === 'fill' || kind === 'clear';
    const reads = filling || kind === 'swipe';
    let target = kind === 'dragTo' ? this.current(entry) : entry;
    if (deterministic && kind === 'focus' && this.fieldFocus(target) === 'pending') {
      await this.waitOutTransition(operation, input);
      throw new EngineError('NODE_STALE', `recheck focus on node ${target.id} after the transition`, { retryable: true });
    }
    if (deterministic) target = await this.settled(target, operation, input, filling, reads);
    else if (reads) target = await this.relocated(target, operation, input, filling);
    if (filling && !target.takesText) throw refuseFill(target);
    if (!deterministic) return { target, steadyUntil: 0 };
    if (this.launchRestUntil !== undefined && !filling) this.launchRestUntil = Math.min(this.launchRestUntil, Date.now() + STEADY_MS);
    const afterGesture = this.skippedStabilizationAt === 0 ? 0 : this.skippedStabilizationAt + STEADY_MS;
    const deadline = Math.max(afterGesture, filling ? 0 : this.launchRestUntil ?? 0);
    if (deadline > Date.now()) {
      target = await this.settled(await this.steadied(target, operation, input, filling, deadline), operation, input, filling, false);
      if (filling && !target.takesText) throw refuseFill(target);
    }
    this.skippedStabilizationAt = 0;
    return { target, steadyUntil: deadline };
  }

  async perform(ref: NodeRef, action: LocatorAction, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    const deterministic = operation.origin === 'test';
    const settle = deterministic ? {} : this.settleOptions;
    if (ref.id === ROOT_ID) {
      if (action.kind !== 'swipe' && action.kind !== 'scrollTo') {
        throw notActionable(`the screen root takes swipe and scrollTo only, not ${action.kind}; act on a node`);
      }
      if (deterministic) {
        const interval = action.kind === 'swipe' && action.continuation
          ? Math.min(this.transitionMs, DEFAULT_TRANSITION_MS)
          : this.transitionMs;
        await this.waitOutTransition(operation, input, interval);
      }
      if (action.kind === 'scrollTo') {
        const before = this.latestScreen;
        try {
          await raceAbort(() => this.track(this.scrollToEdge(undefined, action.edge, operation, input)), operation.signal, 'perform scrollTo');
        } catch (cause) {
          throw staleOr(cause, 'perform scrollTo', this.where);
        }
        this.markAction(before);
        return;
      }
      const { projected } = await this.fullCapture(operation, input);
      const viewport = this.knownViewport ?? projected.screen;
      const screen = viewport === undefined ? undefined : { x: 0, y: 0, width: viewport.width, height: viewport.height };
      const container = screen === undefined || projected.originUnknown ? undefined : scrollBoxAt(projected.index, { x: screen.width / 2, y: screen.height / 2 }, action.direction);
      const region = this.scrollRegion(container ?? screen, viewport, projected.read, 'the screen');
      try {
        await this.command('swipe', (client) => this.pan(client, swipeDrags(region, action.direction, action.distance), action.durationMs, settle, input, operation.signal), operation.signal);
      } finally {
        if (input.hasSent) {
          this.noteGesture(operation);
          this.markAction(projected);
        }
      }
      return;
    }
    const entry = this.resolveRef(ref);
    const filling = action.kind === 'fill' || action.kind === 'clear';
    const refuseFill = (binding: NodeBinding): EngineError =>
      unsupported(`agent-device can only ${action.kind} editable fields; node ${binding.id} is ${binding.node.role ?? 'unknown'}`);
    if (filling && !entry.takesText) throw refuseFill(entry);
    if (action.kind === 'multiTap' && action.count > MAX_TAP_COUNT) {
      throw unsupported(`agent-device presses at most ${MAX_TAP_COUNT} times in a row; got a count of ${action.count}`);
    }
    const label = `perform ${action.kind}`;
    const client = this.requireClient();
    const toggle = action.kind === 'check' || action.kind === 'uncheck';
    if (toggle && entry.node.states?.checked === (action.kind === 'check')) return;
    let before = this.latestScreen;
    let covered: { readonly cause: unknown; readonly locatedBy: LocatorExpression } | undefined;
    let tryStartedAt = 0;
    let sendingFrom = 0;
    let steadyUntil = 0;
    const refuseUnknownOrigin = (): never => {
      throw notActionable(
        `${label} failed: the ${ORIGIN_UNKNOWN_BOUNDS} Nothing was sent. Swipe the screen with screen.swipe({ direction }), or between screen points with screen.swipe({ from, to }) not taken from those bounds.`,
      );
    };
    if (action.kind === 'swipe' && entry.originUnknown) refuseUnknownOrigin();
    const run = async (): Promise<unknown> => {
      let target: NodeBinding;
      if (covered === undefined) {
        ({ target, steadyUntil } = await this.aimed(entry, action.kind, operation, input, refuseFill));
        tryStartedAt = Date.now() - target.read.durationMs;
      } else {
        const { locatedBy } = covered;
        const pick = (index: readonly ProjectedNode[]): ProjectedNode => this.onlyMatch(locatedBy, entry, index, action.kind === 'press');
        target = await this.relocated(entry, operation, input, filling, pick);
        const waitingFrom = Date.now();
        try {
          target = await this.settled(target, operation, input, filling, false, pick);
          if (steadyUntil > Date.now()) {
            target = await this.settled(await this.steadied(target, operation, input, filling, steadyUntil, pick), operation, input, filling, false, pick);
          }
        } finally {
          tryStartedAt += Date.now() - waitingFrom;
        }
        if (filling && !target.takesText) throw refuseFill(target);
      }
      before = this.latestScreen;
      sendingFrom = Date.now();
      if (toggle && target.node.states?.checked === (action.kind === 'check')) return;
      switch (action.kind) {
        case 'tap':
          return input.press(client, { ...await this.tapTarget(target, operation, input, 'press', true), ...settle });
        case 'focus':
          return this.focusField(client, target, operation, input);
        case 'doubleTap':
          return input.press(client, { ...await this.tapTarget(target, operation, input, 'press'), count: 2, ...settle });
        case 'multiTap':
          return input.press(client, { ...await this.tapTarget(target, operation, input, 'press'), count: action.count, ...settle });
        case 'longPress': {
          const receiver = await this.tapTarget(target, operation, input, 'longPress');
          return input.send(
            () => client.interactions.longPress({ ...receiver, ...settle, durationMs: action.durationMs ?? DEFAULT_LONG_PRESS_MS }),
            action.durationMs ?? DEFAULT_LONG_PRESS_MS,
          );
        }
        case 'hover':
          return input.send(() => client.interactions.hover(this.actionTarget(target)));
        case 'fill':
        case 'clear': {
          const text = action.kind === 'fill' ? action.value : '';
          const provider = this.device?.client?.leaseProvider;
          const paced = this.options.platform === 'ios' && (provider === undefined || !PROVIDER_TEXT_BACKENDS.has(provider))
            && action.kind === 'fill' && !action.sensitive && !target.node.states?.secure && /^\d{2,}$/.test(text);
          const options = obj({ ...await this.tapTarget(target, operation, input, 'fill'), text, delayMs: paced ? IOS_DIGIT_DELAY_MS : undefined, ...settle });
          return input.send(() => client.interactions.fill(options), paced ? (text.length - 1) * IOS_DIGIT_DELAY_MS : 0);
        }
        case 'check':
        case 'uncheck': {
          const checked = target.node.states?.checked;
          if (checked === undefined) {
            throw unsupported(`agent-device cannot read whether node ${target.id} is checked; tap it instead`);
          }
          const wanted = action.kind === 'check';
          if (!wanted && target.node.role === 'radio') {
            throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
          }
          const pressed = this.latestScreen;
          await input.press(client, { ...await this.tapTarget(target, operation, input, 'press', true), ...settle });
          this.markAction(before);
          return this.confirmChecked(target, wanted, pressed, operation, input);
        }
        case 'press':
          return this.pressKey(client, target, action.key, settle, operation, input);
        case 'swipe': {
          const rect = target.node.rect;
          if (rect === undefined) throw notActionable(`node ${target.id} has no bounds to swipe within`);
          if (target.originUnknown) refuseUnknownOrigin();
          const region = this.scrollRegion(rect, this.knownViewport ?? target.captureViewport, target.read, `node ${target.id}`);
          await this.pan(client, swipeDrags(region, action.direction, action.distance), action.durationMs, settle, input, operation.signal);
          this.noteGesture(operation);
          return undefined;
        }
        case 'scrollIntoView':
          return this.scrollIntoView(target, operation, input);
        case 'scrollTo':
          return this.scrollToEdge(target, action.edge, operation, input, deterministic && Date.now() - this.lastActionAt < this.transitionMs);
        case 'dragTo': {
          const source = this.current(target);
          const destination = this.dropTarget(action.target, covered !== undefined);
          return input.send(() =>
            client.interactions.drag({
              source: this.actionTarget(source).ref,
              destination: this.actionTarget(destination).ref,
            }),
          );
        }
        case 'selectOption':
        case 'setInputFiles':
        case 'setInputFilePayloads':
        case 'secondaryTap':
        case 'blur':
          throw unsupported(`agent-device cannot perform "${action.kind}" on a device surface`);
      }
    };
    const tries = async (): Promise<void> => {
      for (;;) {
        tryStartedAt = Date.now();
        try {
          await raceAbort(() => this.track(run()), operation.signal, label);
          return;
        } catch (cause) {
          if (covered !== undefined && !input.hasSent && isTimeoutReason(cause)) {
            throw staleOr(covered.cause, label, this.where);
          }
          const refusal = covered !== undefined && !input.hasSent && (isUnreadableCapture(cause) || isIncompleteAndroidCapture(cause)) ? covered.cause : cause;
          const { locatedBy } = entry;
          if (locatedBy === undefined || !this.retriesCover(refusal, operation, input, Date.now() - tryStartedAt)) {
            if ((action.kind === 'swipe' || action.kind === 'scrollIntoView') && input.hasSent) {
              this.noteGesture(operation);
              this.markAction(before);
            }
            if (covered === undefined || !input.hasSent) throw staleOr(refusal, label, this.where);
            throw afterCover(staleOr(input.settle(refusal), label, this.where), staleOr(covered.cause, label, this.where));
          }
          covered = { cause: refusal, locatedBy };
          if (refusal === cause) input.reserveFirstSend(Date.now() - sendingFrom, () => staleOr(refusal, label, this.where));
        }
        await sleep(COVER_POLL_MS, operation.signal);
      }
    };
    await this.track(tries());
    if (toggle) return;
    if (input.hasSent || (action.kind !== 'focus' && action.kind !== 'scrollIntoView')) this.markAction(before);
  }

  private async confirmChecked(
    entry: NodeBinding,
    wanted: boolean,
    pressed: ProjectedScreen | undefined,
    operation: EngineCall,
    budget: InputBudget,
  ): Promise<void> {
    const verb = wanted ? 'check' : 'uncheck';
    const unchanged = (detail = '', cause?: unknown): EngineError => {
      const error = notActionable(`${verb} tapped node ${entry.id} but its checked state did not change${detail}`);
      return cause === undefined ? error : new EngineError(error.code, error.message, { retryable: false, cause });
    };
    const unconfirmed = (cause?: unknown): EngineError =>
      new EngineError('ACTION_MAY_HAVE_COMMITTED', `${verb} tapped node ${entry.id} but no read after the tap showed its checked state; the tap may have changed it`, {
        retryable: false,
        cause,
      });
    if (!standsAlone(entry, pressed?.index ?? [])) return;
    let seenUnchanged = false;
    for (;;) {
      let found: ProjectedNode | undefined;
      let truncated = false;
      let unreadable: unknown;
      try {
        const raw = await this.snapshot(operation.signal, false, budget);
        const index = this.project(raw).index;
        truncated = isTruncated(raw);
        found = findTapped(entry, index, pressed?.index ?? []);
      } catch (cause) {
        if (operation.signal.aborted || (cause instanceof EngineError && cause.code === 'CANCELLED')) throw cause;
        if (!isUnreadableCapture(cause)) {
          if (!seenUnchanged) throw unconfirmed(cause);
          if (cause instanceof EngineError && (cause.code === 'ACTION_MAY_HAVE_COMMITTED' || cause.code === 'OPERATION_TIMEOUT')) {
            throw unchanged(' before the device answered the last read', cause);
          }
          throw cause;
        }
        unreadable = cause;
        truncated = true;
      }
      const remainingMs = budget.remainingMs();
      if (found === undefined && !truncated) return;
      const checked = found?.node.states?.checked;
      if (checked === wanted) return;
      if (checked !== undefined) seenUnchanged = true;
      if (remainingMs <= CHECKED_MARGIN_MS) throw seenUnchanged ? unchanged('', unreadable) : unconfirmed(unreadable);
      const sleepMs = Math.min(CHECKED_POLL_MS, remainingMs - CHECKED_MARGIN_MS);
      await sleep(sleepMs, operation.signal);
      if (operation.signal.aborted) throw new EngineError('CANCELLED', `${verb} cancelled`, { retryable: false });
    }
  }

  private async scrollIntoView(target: NodeBinding, operation: EngineCall, input: InputBudget): Promise<void> {
    if (target.originUnknown) return;
    const { raw, projected } = await this.fullCapture(operation, input);
    const found = this.refind(target, projected.index);
    if (found === undefined) throw new EngineError('NODE_STALE', `node ${target.id} is gone from the screen; re-resolve`, { retryable: true });
    const container = scrollBoxOf(found.parent);
    const rect = found.node.rect;
    if (this.options.platform === 'ios' && container === undefined && found.keyboardCovered && found.node.states?.hidden === true) throw notActionable(KEYBOARD_COVER);
    if (container === undefined || rect === undefined || projected.originUnknown) return;
    const viewport = this.knownViewport ?? projected.screen;
    const region = aboveKeyboard(viewport === undefined ? container : clipTo(container, viewport), raw, viewport);
    if (region === undefined || region.width < 1 || region.height < 1) return;
    const visible = {
      ...region,
      hiddenAbove: container.hiddenAbove || region.y > container.y + 1,
      hiddenBelow: container.hiddenBelow || region.y + region.height < container.y + container.height - 1,
    };
    const androidUnit = this.inDp() ? 'dp' : 'px';
    const drags = centringDrags(rect, visible, this.options.platform === 'ios' ? 'points' : androidUnit);
    if (drags.length === 0) return;
    await this.pan(this.requireClient(), drags, SCROLL_STEP.durationMs, this.settleOptions, input, operation.signal);
    this.noteGesture(operation);
  }

  private async scrollToEdge(entry: NodeBinding | undefined, edge: ScrollEdge, operation: EngineCall, input: InputBudget, recheck = false): Promise<void> {
    const client = this.requireClient();
    const capture = async (): Promise<{ raw: RawSnapshot; projected: ProjectedScreen }> => {
      const raw = await this.snapshotOrEmpty(operation, false, input);
      return { raw, projected: this.project(raw) };
    };
    const first = await capture();
    const viewport = this.knownViewport ?? first.projected.screen;
    let rect: Rect | undefined;
    if (entry === undefined) {
      rect = viewport === undefined ? undefined : { x: 0, y: 0, width: viewport.width, height: viewport.height };
    } else {
      const found = this.refind(entry, first.projected.index);
      if (found === undefined) throw new EngineError('NODE_STALE', `node ${entry.id} is gone from the screen; re-resolve`, { retryable: true });
      const { read } = first.projected;
      const unchanged = read.complete && read.layout === entry.read.layout && read.keyboardVisible === entry.read.keyboardVisible && sameRect(found.node.rect, entry.node.rect);
      if (recheck && !unchanged) {
        throw new EngineError('NODE_STALE', 'the screen changed after the transition check; re-resolve', { retryable: true });
      }
      if (first.projected.originUnknown) {
        throw notActionable(`perform scrollTo failed: the ${ORIGIN_UNKNOWN_BOUNDS} Nothing was sent. Scroll the screen with screen.scrollTo(edge).`);
      }
      rect = found.node.rect;
    }
    const region = this.scrollRegion(rect, viewport, first.projected.read, entry === undefined ? 'the screen' : `node ${entry.id}`);
    const signature = ({ raw, projected }: { raw: RawSnapshot; projected: ProjectedScreen }): string | undefined =>
      isTruncated(raw) ? undefined : regionSignature(projected.index, region);
    const drag = dragWithin(region, EDGE_DIRECTION[edge], 0.5);
    const gesture = { from: { x: drag.x, y: drag.y }, to: { x: drag.x + drag.dx, y: drag.y + drag.dy } };
    await dragToEdge({
      drag: async (count) => {
        if (operation.signal.aborted) throw new EngineError('CANCELLED', 'scrollTo cancelled', { retryable: false });
        await input.swipe(() => client.interactions.swipe({ ...gesture, count, pauseMs: 0 }));
      },
      read: async () => signature(await capture()),
      remainingMs: () => input.remainingMs(),
    }, signature(first));
  }

  private async fullCapture(operation: EngineCall, input: InputBudget): Promise<{ raw: RawSnapshot; projected: ProjectedScreen }> {
    const latest = this.interactiveSnapshots ? undefined : this.unchangedCapture;
    if (latest !== undefined && Date.now() - latest.at <= CAPTURE_REUSE_MS) return latest;
    const raw = await this.snapshotOrEmpty(operation, false, input);
    return { raw, projected: this.project(raw) };
  }

  private scrollRegion(bounds: Rect | undefined, viewport: ViewportSize | undefined, read: ScreenRead, target: string): Rect {
    const rect = bounds !== undefined && viewport !== undefined ? clipTo(bounds, viewport) : bounds;
    if (rect === undefined || rect.width < 1 || rect.height < 1) throw notActionable(`${target} has no bounds on screen to scroll within`);
    const keyboard = read.keyboardTop;
    if (keyboard === undefined && read.keyboardVisible) {
      throw notActionable('the soft keyboard is up and its bounds are unknown, so a drag could land on it; dismiss it first');
    }
    const region = above(rect, keyboard);
    if (region.height < 1) throw notActionable(`the soft keyboard covers ${target}; dismiss it first`);
    return region;
  }

  private localIos(): boolean {
    return this.options.platform === 'ios' && this.device?.leaseId === undefined;
  }

  private async softKeyboardVisibleForEnter(client: AgentDeviceClient, input: InputBudget, signal: AbortSignal, read?: ScreenRead): Promise<boolean> {
    if (!this.localIos()) return false;
    if (read !== undefined && read.action === this.actions && read.keyboardVisible !== undefined) return read.keyboardVisible;
    try {
      const status = await input.read((readSignal) => client.command.keyboard({ action: 'status', signal: readSignal }));
      return status.visible === true;
    } catch (error) {
      if (!signal.aborted && isKeyboardStatusUnavailable(error)) return false;
      throw error;
    }
  }

  private softKey(key: string): SoftKey {
    const sent = softKey(key);
    const provider = this.device?.client?.leaseProvider;
    if (sent.kind === 'delete' && this.options.platform === 'android' && provider !== undefined && PROVIDER_TEXT_BACKENDS.has(provider)) {
      throw unsupported(
        `agent-device cannot press Backspace on an Android device leased from ${provider}: only its own adb backend types \\b as the delete key; clear the field with locator.clear() or fill() instead`,
      );
    }
    return sent;
  }

  private async pressKey(client: AgentDeviceClient, entry: NodeBinding, key: string, settle: SettleOptions, operation: EngineCall, input: InputBudget): Promise<unknown> {
    const sent = this.softKey(key);
    const field = typesIntoNode(entry);
    if (sent.kind === 'delete' && (!deletesFromNode(entry.node) || entry.node.states?.disabled === true || entry.node.states?.readonly === true)) {
      const instead = field && entry.node.role === 'other' ? '; an unclassified element may hold text without being a field, so use fill() or clear() on it' : '';
      throw unsupported(`agent-device can only press Backspace on an enabled, editable field; node ${entry.id} is ${describeField(entry.node)}${instead}`);
    }
    let tapped = false;
    if (field && entry.node.states?.focused !== true) {
      if (entry.node.states?.disabled === true) {
        throw notActionable(`node ${entry.id} is ${describeField(entry.node)}, which a tap does not focus, so the key would not reach it; nothing was sent. Wait until it is enabled (expect(locator).toBeEnabled()) before pressing`);
      }
      await input.press(client, { ...await this.tapTarget(entry, operation, input, 'press'), ...settle });
      tapped = true;
    }
    const newlineEnter = sent.kind === 'enter'
      && await this.softKeyboardVisibleForEnter(client, input, operation.signal, tapped ? undefined : entry.read);
    return input.send((signal) => sendSoftKey(client, sent, newlineEnter, signal));
  }

  private async tapTarget(target: NodeBinding, operation: EngineCall, input: InputBudget, method: TapMethod, control = false): Promise<{ ref: string }> {
    if (this.options.platform !== 'ios') return this.actionTarget(target, control);
    if (operation.origin === 'agent' && target.read.action !== this.actions &&
        (target.read.keyboardVisible !== undefined || this.latestScreen?.read.keyboardVisible === true)) {
      throw new EngineError('NODE_STALE', `an action followed the keyboard check for node ${target.id}; re-resolve`, { retryable: true });
    }
    const blocked = control ? target.controlTapBlock : target.tapBlock;
    if (target.read.keyboardSettling || (blocked !== 'covered' && captureRefusal(blocked, method))) {
      await this.tapSnapshot(operation, input, method);
      throw new EngineError('NODE_STALE', `keyboard refreshed after locating node ${target.id}; re-resolve`, { retryable: true });
    }
    if (blocked === 'covered') throw new KeyboardCoverError('NOT_ACTIONABLE', KEYBOARD_COVER, { retryable: false });
    return this.actionTarget(target, control);
  }

  private async tapSnapshot(operation: EngineCall, input: InputBudget, target: TapMethod | ViewportPoint): Promise<void> {
    const point = typeof target === 'string' ? undefined : target;
    const mode = point === undefined ? 'settle' : 'point';
    const { raw, shown } = await this.keyboardReading(operation.signal, input, mode);
    if (typeof shown !== 'boolean' && shown.settling) {
      throw notActionable('The soft keyboard is moving. Wait for it to settle or call screen.keyboard.dismiss(), then read the target again before tapping.');
    }
    const keyboard = point && keyboardBand(raw.nodes ?? [], raw.keyboard, raw.viewport);
    if (keyboard && raw.warnings?.includes(ORIGIN_WARNING)) {
      throw notActionable(`Cannot place the keyboard on screen. The ${ORIGIN_UNKNOWN_BOUNDS} Wait for a new capture and check the point again.`);
    }
    const blocked = captureRefusal(tapCaptureBlock(raw, shown), target);
    if (blocked !== undefined) throw notActionable(blocked);
    if (!point || !keyboard) return;
    if (keyboard.body && contains(keyboard.body, point)) throw notActionable(KEYBOARD_COVER);
    if (keyboard.accessories.some(region => contains(region, point))) throw notActionable(KEYBOARD_COVER);
  }

  async performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    const deterministic = operation.origin === 'test';
    const settle = deterministic ? {} : this.settleOptions;
    if (deterministic && this.screenReadAction !== this.actions) await this.waitOutTransition(operation, input);
    const before = this.latestScreen;
    const label = `${action.kind} at point`;
    if (this.options.platform === 'ios' && (action.kind === 'tap' || action.kind === 'doubleTap' || action.kind === 'longPress')) {
      await this.tapSnapshot(operation, input, point);
    }
    await this.command(label, (client) => pointerInteraction(client, point, action, settle, gestureStabilization(operation), input).catch(async (cause: unknown) => {
      if (action.kind !== 'swipeTo') throw staleOr(cause, label, this.where);
      throw await refusedSwipePath(cause, label, { timed: action.durationMs !== undefined, origin: operation.origin }, () => this.viewport(operation, input));
    }), operation.signal);
    if (action.kind === 'swipeTo') this.noteGesture(operation);
    this.markAction(before);
  }

  async typeText(text: string, options: { readonly replace: boolean }, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    if (options.replace) {
      throw unsupported('agent-device cannot clear the focused field without a node; type into a listed field by id to replace its value');
    }
    const before = this.latestScreen;
    await this.command('keyboard.type', (client) => input.send(() => client.interactions.type({ text })), operation.signal);
    this.markAction(before);
  }

  async pressFocusedKey(key: string, operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    const sent = this.softKey(key);
    const before = this.latestScreen;
    await this.command('keyboard.press', async (client) => {
      const newlineEnter = sent.kind === 'enter' && await this.softKeyboardVisibleForEnter(client, input, operation.signal);
      return input.send((signal) => sendSoftKey(client, sent, newlineEnter, signal));
    }, operation.signal);
    this.markAction(before);
  }

  async keyboardShown(signal: AbortSignal, input: InputBudget): Promise<boolean> {
    this.requireApp();
    const { shown } = await this.keyboardReading(signal, input);
    if (typeof shown === 'boolean') return shown;
    throw new EngineError(shown.code, shown.message, { retryable: false });
  }

  private async keyboardReading(signal: AbortSignal, input: InputBudget, mode: SnapshotMode = 'settle'): Promise<KeyboardReading> {
    let reading: KeyboardReading | undefined;
    let captureMs = 0;
    for (const backoffMs of KEYBOARD_SETTLE_BACKOFF_MS) {
      if (reading !== undefined) {
        if (input.remainingMs() <= backoffMs + captureMs) return reading;
        await sleep(backoffMs, signal);
      }
      const startedAt = Date.now();
      const raw = await this.snapshot(signal, false, input, mode);
      this.project(raw, true);
      this.unchangedCapture = undefined;
      captureMs = Date.now() - startedAt;
      reading = { raw, shown: keyboardShownIn(raw, isTruncated(raw)) };
      if (mode === 'point' || typeof reading.shown === 'boolean' || reading.shown.settling !== true) return reading;
    }
    return reading!;
  }

  async dismissKeyboard(signal: AbortSignal, input: InputBudget): Promise<void> {
    this.requireApp();
    const before = this.latestScreen;
    const dispatch: DismissalInput = (run) => input.attempt(
      () => this.command('keyboard.dismiss', run, signal),
      (error) => dismissalRefused(error, signal),
    );
    try {
      try {
        await dispatch((client) => input.send(() => client.command.keyboard({ action: 'dismiss' })));
      } catch (error) {
        if (!(error instanceof EngineError && error.code === 'UNSUPPORTED_CAPABILITY')) throw error;
        if (input.hasSent && this.options.platform !== 'android') throw error;
        await this.dismissKeyboardByGesture(signal, input, dispatch);
      }
    } catch (error) {
      if (input.hasSent) this.markAction(before);
      if (!input.hasSent || !(error instanceof EngineError) || error.code === 'ACTION_MAY_HAVE_COMMITTED') throw error;
      const cause = new EngineError('ACTION_MAY_HAVE_COMMITTED', 'Check the screen before repeating the dismissal gesture.', { retryable: false, cause: error });
      throw new EngineError(error.code, error.message, { retryable: false, cause });
    }
    this.markAction(before);
  }

  private async dismissalCapture(signal: AbortSignal, input: InputBudget): Promise<KeyboardReading> {
    const { raw, shown } = await this.keyboardReading(signal, input);
    if (this.options.platform === 'ios') {
      if (typeof shown !== 'boolean' && shown.code === 'ENGINE_FAILURE') throw new EngineError(shown.code, shown.message, { retryable: false });
      if (shown === true && raw.warnings?.includes(ORIGIN_WARNING)) throw unsupported(`Cannot drag to dismiss the keyboard. The ${ORIGIN_UNKNOWN_BOUNDS}`);
    }
    return { raw, shown };
  }

  private async dismissKeyboardByGesture(signal: AbortSignal, input: InputBudget, dispatch: DismissalInput): Promise<void> {
    let reading = await this.dismissalCapture(signal, input);
    if (reading.shown !== false && await this.dismissKeyboardTip(reading, input, dispatch)) reading = await this.dismissalCapture(signal, input);
    for (const gesture of ['horizontal', 'vertical', 'interactive'] as const) {
      if (reading.shown !== true) return;
      const drag = await this.dragKeyboard(reading.raw, gesture, signal, input, dispatch);
      if (drag === undefined) break;
      if (drag === 'pan') {
        if (await this.keyboardShown(signal, input)) break;
        return;
      }
      reading = await this.dismissalCapture(signal, input);
    }
    throw unsupported(`keyboard dismissal failed: the keyboard stayed up after dragging. ${KEYBOARD_ALTERNATIVES}`);
  }

  private async dragKeyboard(
    raw: RawSnapshot, gesture: 'horizontal' | 'vertical' | 'interactive', signal: AbortSignal, input: InputBudget, dispatch: DismissalInput,
  ): Promise<'swipe' | 'pan' | undefined> {
    const projected = projectSnapshot(raw.nodes ?? [], { mintId: () => 'keyboard', viewport: raw.viewport });
    const viewport = await this.viewportFor(this.learnScreen(projected.viewport, raw.viewport !== undefined).screen, signal, input);
    const top = keyboardTop(raw, viewport);
    if (top === undefined) {
      throw unsupported(`keyboard dismissal failed: the top of the keyboard is unknown, so a drag could start on a key. ${KEYBOARD_ALTERNATIVES}`);
    }
    const from = keyboardDragStart(projected, viewport, top, this.options.platform);
    if (from === undefined) {
      throw unsupported(`keyboard dismissal failed: every point above the keyboard (in a scroll view, when the screen has one) is on a control, so a drag would press one. ${KEYBOARD_ALTERNATIVES}`);
    }
    const { point } = from;
    if (gesture === 'interactive' || from.onRow) {
      if (this.options.platform !== 'ios' || !from.inScrollView) return undefined;
      const dy = (top + viewport.height) / 2 - point.y;
      await dispatch((client) =>
        input.swipe(() => client.interactions.pan({ ...point, dx: 0, dy, durationMs: KEYBOARD_PAN_MS }), KEYBOARD_PAN_MS));
      return 'pan';
    }
    const to = gesture === 'horizontal'
      ? { x: point.x - viewport.width * KEYBOARD_DRAG_RATIO, y: point.y }
      : { x: point.x, y: point.y - viewport.height * KEYBOARD_DRAG_RATIO };
    await dispatch((client) => input.swipe(() => client.interactions.swipe({ from: point, to })));
    return 'swipe';
  }

  private async dismissKeyboardTip({ raw, shown }: KeyboardReading, input: InputBudget, dispatch: DismissalInput): Promise<boolean> {
    if (this.options.platform !== 'ios') return false;
    const nodes = raw.nodes ?? [];
    const prompt = shown === true ? 'Speed up your typing' : 'Speed up your typing by sliding your finger across the letters to compose a word';
    const tip = nodes.find((node) => (node.label ?? node.value ?? '').startsWith(prompt));
    if (tip?.rect === undefined) return false;
    const tipTop = tip.rect.y;
    const buttons = nodes.filter((node) => node.label === 'Continue' && node.rect !== undefined && node.rect.y > tipTop);
    if (buttons.length > 1) throw unsupported('Cannot identify the typing tip button. More than one Continue control appears below the tip.');
    const [button] = buttons;
    if (button?.rect === undefined) return false;
    if (raw.warnings?.includes(ORIGIN_WARNING)) throw unsupported(`Cannot press Continue on the typing tip. The ${ORIGIN_UNKNOWN_BOUNDS}`);
    await dispatch((client) => input.press(client, centreOf(button.rect!)));
    return true;
  }

  async back(operation: EngineCall, input: InputBudget): Promise<void> {
    this.requireApp();
    const settle = operation.origin === 'test' ? {} : this.settleOptions;
    const before = this.latestScreen;
    await this.command('back', (client) => input.send(() => client.command.back({ ...settle })), operation.signal);
    this.markAction(before);
  }

  reset(operation: EngineCall): Promise<void> {
    return this.lifecycle(operation.signal, async () => {
      const app = this.pinnedApp;
      if (app === undefined) throw unsupported(`context.storage.clear() needs the target's \`app.bundleId\`, or ${UNINSTALLED_BUILD}`);
      const cleared = await this.appCommand(
        'clear app state',
        (client) => client.settings.update({ ...this.selection(), setting: 'clear-app-state', state: 'clear', app }),
        operation.signal,
      ).catch((error: unknown) => {
        throw appNotInstalled(error, app, this.where, 'clear app state of');
      });
      this.forgetRemovedApp(app, app, true);
      if (this.options.platform !== 'ios') return;
      try {
        await this.permission('all', 'reset', app, operation.signal);
      } catch (cause) {
        const unsupportedReset = cause instanceof EngineError && cause.code === 'UNSUPPORTED_CAPABILITY';
        if (!unsupportedReset && !isProviderRefusal(cause)) throw cause;
      }
      await this.track(clearIosAppGroups(cleared, { env: process.env, signal: operation.signal }, this.stateRunner));
    });
  }

  async captureState(operation: EngineCall): Promise<EngineStorageData> {
    return this.stateLifecycle.capture(operation);
  }

  async restoreState(state: EngineStorageData, operation: EngineCall): Promise<void> {
    await this.stateLifecycle.restore(state, operation);
  }

  private requireStateAppId(label: string): string {
    if (this.bound === undefined) throw invalidState('the agent-device engine is not started');
    const app = this.pinnedApp;
    if (app === undefined) {
      throw unsupported(
        `${label} needs \`app.bundleId\` or a build installed with \`app.install()\` on this worker`,
      );
    }
    if (!isValidAppId(app)) {
      throw unsupported(
        `${label} needs a bundle id or Android package name in \`app.bundleId\` (for example, "com.example.app"), not ${JSON.stringify(app)}`,
      );
    }
    return app;
  }

  async fold(pose: FoldPose, signal: AbortSignal): Promise<void> {
    await this.deviceScreenCommand('context.fold', (client) => client.command.fold({ ...this.selection(), pose }), signal);
  }

  async clearKeychain(signal: AbortSignal): Promise<void> {
    if (this.options.platform !== 'ios') {
      throw unsupported('context.clearKeychain resets an iOS simulator keychain; Android has none to reset');
    }
    await this.deviceCommand(
      'context.clearKeychain',
      (client) => client.settings.update({ ...this.selection(), setting: 'reset-keychain', state: 'clear' }),
      signal,
    );
  }

  async screenshot(options: EngineScreenshotOptions, operation: EngineCall, budget: InputBudget): Promise<Blob> {
    this.requireApp();
    if (options.fullPage === true) throw unsupported('a device screenshot captures the screen; there is no page beyond it to capture');
    if (options.clip !== undefined) throw unsupported('a device screenshot captures the whole screen; it takes no clip');
    const masked = await this.maskedScreenshot(operation, budget);
    if (operation.signal.aborted) throw new EngineError('CANCELLED', 'screenshot cancelled', { retryable: false });
    return new Blob([masked.data.slice()], { type: 'image/png' });
  }

  private rawScreenshot(signal: AbortSignal, capture: ScreenshotCapture, budget: InputBudget): Promise<{ data: Uint8Array; density: number | undefined }> {
    return this.captureScreenshot(
      signal,
      async (shot, file) => ({
        data: new Uint8Array(readFileSync(shot.path ?? file)),
        density: shot.coordinates?.unit === 'dp' ? shot.coordinates.pixelDensity : undefined,
      }),
      capture,
      budget,
    );
  }

  private captureScreenshot<T>(
    signal: AbortSignal,
    read: (shot: RawScreenshotResult, file: string) => Promise<T>,
    capture: ScreenshotCapture,
    budget: InputBudget,
  ): Promise<T> {
    return budget.read(() =>
      this.command('screenshot', async (client) => {
        const directory = mkdtempSync(path.join(tmpdir(), 'e2e-agent-device-'));
        const file = path.join(directory, 'screenshot.png');
        try {
          const shot = await client.capture.screenshot({ path: file, ...(capture.normalizeStatusBar === true ? { normalizeStatusBar: true } : {}) });
          if (this.inDp() && shot.coordinates?.unit === 'px') throw densityUnknown('screenshot');
          return await read(shot, file);
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }, signal),
    );
  }

  private async maskedScreenshot(operation: EngineCall, budget: InputBudget): Promise<{ data: Uint8Array; masked: number }> {
    const projected = this.project(await this.snapshotOrEmpty(operation, false, budget));
    const secure = secureBounds(projected);
    if (secure === undefined) {
      throw new ConfigurationError('POLICY_DENIED', 'a secure field on screen has no bounds to mask, so the screenshot is withheld');
    }
    const shot = await this.rawScreenshot(operation.signal, {}, budget);
    if (secure.length > 0 && densityChanged(projected, shot.density)) {
      throw new EngineError('ENGINE_FAILURE', 'the display density changed between the screen capture and the screenshot, so the secure fields on it can\'t be placed to mask them; screenshot withheld', {
        retryable: false,
      });
    }
    const masked = await redactSecure(shot.data, secure, this.maskScale(projected, this.knownViewport));
    if (masked === undefined) {
      throw new EngineError('ENGINE_FAILURE', 'the screenshot could not be read to mask the secure fields on screen; screenshot withheld', {
        retryable: false,
      });
    }
    if (masked === 'size-mismatch') {
      const remedy = this.inDp() ? '. If the app window sits beside a side navigation bar, mobile({ platform: \'android\', coordinates: \'px\' }) masks it' : '';
      throw new EngineError('ENGINE_FAILURE', `the screenshot's size doesn't match the screen, so the secure fields on it can't be placed to mask them; screenshot withheld${remedy}`, {
        retryable: false,
      });
    }
    return masked;
  }

  private async capturePixels(
    operation: EngineCall,
    projected: ProjectedScreen,
    viewport: ViewportSize,
    capture: ScreenshotCapture,
    budget: InputBudget,
  ): Promise<{ pixels?: ObservationPixels; masked: number } | undefined> {
    const secure = secureBounds(projected);
    if (secure === undefined) return { masked: 0 };
    let shot: { data: Uint8Array; density: number | undefined };
    try {
      shot = await this.rawScreenshot(operation.signal, capture, budget);
    } catch (cause) {
      if ((cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') || isDensityUnknown(cause)) throw cause;
      return undefined;
    }
    if (secure.length > 0 && densityChanged(projected, shot.density)) return { masked: 0 };
    const redacted = await redactSecure(shot.data, secure, this.maskScale(projected, viewport));
    if (operation.signal.aborted) throw new EngineError('CANCELLED', 'screenshot cancelled', { retryable: false });
    if (redacted === undefined) return undefined;
    if (redacted === 'size-mismatch') return { masked: 0 };
    const scale = this.options.coordinates === 'px' ? 1 : projected.density;
    return {
      pixels: { data: redacted.data, mediaType: 'image/png', ...(scale === undefined ? {} : { scale }) },
      masked: redacted.masked,
    };
  }

  private maskScale(projected: ProjectedScreen, viewport: ViewportSize | undefined): PointScale {
    if (this.options.coordinates === 'px') return { physical: projected.screen };
    const screen = projected.screenReported ? projected.screen : undefined;
    if (projected.density === undefined) return { pointWidth: viewport?.width, pointHeight: viewport?.height };
    return { density: projected.density, screen };
  }
}

function secureBounds(projected: ProjectedSnapshot): readonly Rect[] | undefined {
  const bounds: Rect[] = [];
  for (const entry of projected.index) {
    if (entry.node.states?.secure !== true) continue;
    if (entry.node.rect === undefined) return undefined;
    bounds.push(entry.node.rect);
  }
  return bounds;
}

function densityChanged(projected: ProjectedScreen, density: number | undefined): boolean {
  return density !== undefined && density !== projected.density;
}

async function redactSecure(
  data: Uint8Array,
  secure: readonly Rect[],
  scale: PointScale,
): Promise<{ data: Uint8Array; masked: number } | 'size-mismatch' | undefined> {
  if (secure.length === 0) return { data, masked: 0 };
  try {
    const masked = await maskPng(data, secure, scale);
    return masked === 'size-mismatch' ? masked : { data: masked, masked: secure.length };
  } catch {
    return undefined;
  }
}
