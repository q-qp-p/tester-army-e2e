import type { engineServiceType, engineSurfaceTypes } from '../internal/brands.ts';
export { ConfigurationError, InfrastructureError, isE2EError, TestError } from '../internal/errors.ts';
export { rejectUnknownKeys, rejectUnknownOptions, timeoutOption } from '../internal/options.ts';
export { validateJsonValue, type JsonValueRules } from '../internal/json-value.ts';
export { describePattern, matchesText, toTextPattern } from '../internal/text.ts';
export { resolveExpression, type ResolveExpressionOptions } from './resolve.ts';
import type { ContextBase, WindowScreens } from '../types/context.ts';
export type { ContextBase, WindowScreens } from '../types/context.ts';
export type { TextMatch } from '../types.ts';
export { callAborted, CallBudget, raceAbort, translateCallFailure, waitDeadline, type CallFailureTranslation } from './timing.ts';
export { Deadline, pollCondition, sleep, withTimeout, withinCleanupBudget, type PollConditionOptions } from '../internal/time.ts';
export { navigationLabel, normalizeBaseUrl, resolveNavigationUrl, sameSite, siteOf, urlMatches, type NormalizedBaseUrl } from '../internal/urls.ts';
export { portableAppPath } from '../internal/paths.ts';
export { customLocator, scopeScreen, type CustomLocatorOptions } from './extend.ts';
import type { ActionOptions, AgentTool, App, Keyboard, LogLevel, LogLocation, Screen, ScreenScope, ScreenshotScale, WindowScreen } from '../types.ts';
import type {
  EngineCall,
  KeyModifier,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  NodeRef,
  ObservationPixels,
  PointerAction,
  PointerActionKind,
  SemanticNode,
  ViewportIntersection,
  ViewportPoint,
  ViewportSize,
} from './contract.ts';

export type {
  CustomLocatorExpression,
  EngineCall,
  EngineErrorCode,
  Key,
  KeyModifier,
  KeyName,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  NodeRef,
  ObservationPixels,
  ParsedKey,
  PointerAction,
  PointerActionKind,
  QueryKind,
  ScrollDirection,
  ScrollEdge,
  SelectOption,
  SemanticNode,
  SemanticQuery,
  SwipeAction,
  TextPattern,
  ViewportIntersection,
  ViewportPoint,
  ViewportSize,
} from './contract.ts';
export {
  FIRST_SCREEN,
  EngineError,
  KEY_NAMES,
  LOCATOR_ACTION_KINDS,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  POINTER_ACTION_KINDS,
  SCROLL_STEP,
  isTimeoutReason,
  parseKey,
} from './contract.ts';
export type { AppPermissionState, JsonValue, Locator, LogLevel, LogLocation, Screen, ScreenQueries, ScreenScope, ScreenshotScale, Secret, WebResponse } from '../types.ts';
export { validateRedactionValue } from '../config/secrets.ts';
export { isSecret } from '../secrets.ts';
export { guardKeyboard, keyLabel } from '../internal/keys.ts';

/**
 * The body of one target: static facts, run setup, and an optional `start`. What a
 * target can do is graded from the handle `runtime.launch()` returns, so one
 * engine may launch handles that differ (a second device without a camera).
 * `Extension` describes the members its handles return from `extend`.
 */
export type Engine<
  Resource = unknown, Platform extends string = string, Extension extends EngineExtension = EngineExtension,
  Options extends object = object,
> = Definition<Resource, Platform, Options, EngineRuntime<Extension, Options>>;

/** A service required at startup and the shape of the resolved value accepted by standalone launches. */
export interface EngineService<Name extends string, Value = unknown> {
  readonly service: Name;
  readonly [engineServiceType]?: Value;
}

type Definition<R, P extends string, O extends object, Started extends EngineRuntime> =
  EngineDefinition<R, P, O, Started>
  & (EngineDisposable extends Awaited<ReturnType<Started['launch']>> ? {} : Required<Pick<EngineDefinition<R, P, O, Started>, 'start'>>);

export interface EngineDefinition<Resource, Platform extends string, Options extends object, Started> {

  /** Engine name, for diagnostics. */
  readonly name: string;
  /**
   * Implementation version, recorded as provenance in reports and traces. It
   * stays out of the replay cache key, so upgrading an engine keeps its
   * recordings. An unversioned engine is not accepted.
   */
  readonly version: string;
  /**
   * Platform label this engine drives (`web`, `ios`, `android`, or a label of
   * the engine's own). Tests filter on it through `platforms` and tool packs
   * are scoped by it; the harness attaches no meaning to any value.
   */
  readonly platform: Platform;
  /**
   * Names the app when the target or `launch()` sets no `appIdentity`: a
   * stable, non-empty name without credentials, a query, or a fragment.
   * Replay recordings, saved sessions, storage, and shard merges key on it.
   * Return the same value in every process and checkout, such as a bundle
   * ID or `portableAppPath(appPath, projectRoot)`.
   */
  appIdentity(options: { readonly projectRoot: string }): string;
  /** Runner service whose value this engine needs at start. */
  readonly service?: string;
  /** Returns credential spellings to redact from output, read when the config loads or `launch()` starts. These never become fillable secrets. */
  redactions?(): readonly { readonly name: string; readonly values: readonly string[] }[];
  /** Check per-client overrides before provisioning resources. */
  validateOverrides?(overrides: Options): void;
  /** Effective non-secret settings that distinguish replays, including factory defaults. Omit for the default profile. */
  replayProfile?(overrides?: Options): object | undefined;
  /**
   * Read-only checks of this machine for `e2e doctor`: never install,
   * launch, lease, or start anything a check could instead look up. A check
   * that cannot tell reports nothing rather than guess. A throw is reported
   * as one failed check of the target.
   */
  doctor?(options: EngineDoctorOptions): Promise<readonly EngineDoctorCheck[]>;

  /** Optional installation, resource reservation, or runtime limit outside the startup budget. */
  provision?(options: EngineProvisionOptions): Promise<EngineProvisionResult<Resource>>;
  /** Prepare one runtime. Its owner closes it after the last launched handle closes. */
  start?(options: EngineStartOptions<Resource>): Promise<Started>;
}

/**
 * One isolated handle `runtime.launch()` returns, and every operation on it.
 * What it declares is what the target can do while it is open: a member it
 * leaves out fails with `UNSUPPORTED_CAPABILITY` when a test reaches for it.
 * Every operation takes its `EngineCall` last.
 */
export type EngineSessionHandle<Extension extends EngineExtension = EngineExtension> = HandleOperations<Extension>
  & WindowOperations<Extension>
  & ({} extends Extension ? {} : Required<Pick<HandleOperations<Extension>, 'extend'>>);

type ScreenMethods<C> =
  | (C extends { newScreen: unknown } ? 'open' : never)
  | (C extends { screen: { url(): Promise<string> } } ? 'url' : never);

type WindowOperations<X> = X extends { readonly [engineSurfaceTypes]?: { context: infer C } }
  ? C extends { newScreen: unknown } | WindowScreens<WindowScreen> | { screen: WindowScreen }
    ? Required<Pick<HandleOperations<EngineExtension>, 'observe'>>
      & { screens: EngineScreens & Required<Pick<EngineScreens, ScreenMethods<C>>> }
    : {}
  : {};

interface HandleOperations<Extension extends EngineExtension> extends EngineDisposable {
  /**
   * Navigation and route base.
   * Use HTTPS, HTTP on loopback, or a local file URL naming one file.
   * A bare host implies HTTPS (HTTP on loopback). No userinfo, query,
   * fragment or port zero. Core always disables automated pixels for files.
   */
  readonly baseUrl?: string;
  /**
   * One fresh semantic snapshot of the surface. For a screen the engine must
   * not show, throw `ConfigurationError` with `POLICY_DENIED` here, from
   * `artifacts.screenshot`, and from `locate` at least when `call.origin` is
   * 'agent', and emit no `snapshot` event. A test's own locators may read it.
   */
  observe?(options: EngineObserveOptions, call: EngineCall): Promise<EngineSnapshot>;
  /**
   * Requires `observe`. Resolves one expression to the nodes it currently
   * matches, once, immediately: the harness owns polling, strictness, and
   * staleness.
   */
  locate?(expression: LocatorExpression, call: EngineCall): Promise<readonly SemanticNode[]>;
  /**
   * Requires `observe`. One action on a ref this engine minted, from the
   * newest observation or from `locate`, with the platform's actionability
   * checks. A `swipe` on the observation root is the viewport swipe. Throw a
   * retryable `NODE_STALE` when the ref no longer binds and
   * `ACTION_MAY_HAVE_COMMITTED` when input may have reached the app: the
   * harness never blindly repeats an uncertain mutation.
   */
  perform?(ref: NodeRef, action: LocatorAction, call: EngineCall): Promise<void>;
  /** What `perform` honors. Required with it. */
  readonly actions?: EngineActions;
  /**
   * Requires `observe`. One pointer action at a viewport point, in the CSS
   * pixels of `SemanticNode.rect`, with no node behind it. Throw
   * `UNSUPPORTED_CAPABILITY` for a declared kind the surface cannot deliver
   * at this particular point.
   */
  performAt?(point: ViewportPoint, action: PointerAction, call: EngineCall): Promise<void>;
  /** What `performAt` honors. Required with it. */
  readonly pointerActions?: EnginePointerActions;
  /**
   * Requires `locate`. How much of a node `locate` returned is inside the
   * viewport, for `toBeInViewport`, without scrolling. Throw `NODE_STALE` if
   * the node no longer binds, and `UNSUPPORTED_CAPABILITY` for a node whose
   * geometry the platform does not report.
   */
  measureViewportIntersection?(ref: NodeRef, call: EngineCall): Promise<ViewportIntersection>;
  /**
   * Facts about what the handle runs on, for the trace page:
   * `{ browser: 'chromium 141' }`, `{ device: 'iPhone 16' }`. Read once
   * the handle opens and again as each attempt settles, a later value
   * replacing an earlier one; each read has 5 seconds. The harness redacts
   * and clips them and keeps a handful.
   */
  info?(call: EngineCall): Promise<Readonly<Record<string, string>>>;

  /**
   * Opens `url` as the test or the agent wrote it: a path, an absolute URL,
   * or a link into the app under test. The engine resolves it against the
   * app it drives and enforces its own scheme policy: a browser engine
   * through `resolveNavigationUrl`, a device engine against its link base.
   * A path with nothing to resolve against is `APP_URL_REQUIRED`, a refused
   * scheme `POLICY_DENIED`.
   */
  navigate?(options: EngineNavigateOptions, call: EngineCall): Promise<void>;
  /** Navigates back once in the surface's history. */
  back?(call: EngineCall): Promise<void>;
  /** Sets the viewport in CSS pixels, for this screen and every one opened after it. */
  resize?(size: ViewportSize, call: EngineCall): Promise<void>;
  /** Launches or foregrounds the app. Check engine-specific options and relaunch on `{ restart: true }`, keeping storage. */
  openApp?(options: unknown, call: EngineCall): Promise<void>;
  /** Closes the app and keeps storage and the handle. Screen operations without an app throw `INVALID_STATE`. */
  closeApp?(call: EngineCall): Promise<void>;
  /** Clears persisted storage and leaves the app closed. Refuse an unsupported reset before closing the app. */
  reset?(call: EngineCall): Promise<void>;
  /**
   * Waits for in-flight background handlers (a route or dialog callback)
   * before the harness captures failure evidence and fixes the verdict.
   * Failures go to `onEvent` as `error` events, never out of this call.
   * Not called while a reported failure waits: it is the verdict already.
   */
  flush?(call: EngineCall): Promise<void>;


  /** Requires `observe`. Input to whatever holds focus. */
  readonly keyboard?: EngineKeyboard;
  /** Requires `observe`. The handle's tabs or windows, each addressable. */
  readonly screens?: EngineScreens;
  /** Reads and replaces persisted app or browser storage. */
  readonly storage?: EngineStorage;
  /**
   * Located nodes are DOM elements. `toHaveClass()` reads their class
   * attribute, including the distinction between absent and empty, and
   * `toHaveScreenshot()` masks them as Playwright's in-page overlays cover
   * elements.
   */
  readonly domClasses?: boolean;

  /** Screenshots and videos. */
  readonly artifacts?: EngineArtifacts;

  /**
   * The handle reports what the app writes to its console as `console`
   * events, each with its `screenId` (and `firstScreen`) where the handle
   * has screens, for `app.logs` and `screen.logs`. Without it those fail
   * with `UNSUPPORTED_CAPABILITY`.
   */
  readonly logs?: boolean;
  /**
   * The handle reports each error the app did not catch as a `pageError`
   * event with its `error` parts, for `app.errors` and `screen.errors`.
   * Without it those fail with `UNSUPPORTED_CAPABILITY`.
   */
  readonly errors?: boolean;

  /**
   * Platform APIs and agent tools built for a client. Core can call this
   * more than once. Keep persistent state on the handle. `step` is bound to that call's
   * step recorder and budgets. `screen` is the focused screen, whichever it
   * is when a call runs, as the context's members act on: build a locator
   * over it with `customLocator`.
   */
  extend?(step: EngineStepFactory, screen: ScreenScope): Extension;
}

/** Handed to `doctor`, once per target in the process `e2e doctor` runs in. */
export interface EngineDoctorOptions {
  /** Directory relative paths in options resolve against. */
  readonly projectRoot: string;
  /** Whether `--headed` was passed. */
  readonly headed: boolean;
  /** Aborts 30 seconds in or on interrupt; return within 5 seconds of it. */
  readonly signal: AbortSignal;
  /** One `notice`: a line of progress, streamed to the CLI. */
  readonly onEvent: (event: EngineNoticeEvent) => void;
}

/** One finding of `doctor`. */
export interface EngineDoctorCheck {
  /** What was checked, in kebab case: `browser`, `toolchain`. */
  readonly id: string;
  /**
   * `pass`; `warn` for something a run handles on its own, slower (a
   * first-run download); `fail` for something that stops a run; `skip` for
   * a check that does not apply to this target.
   */
  readonly status: 'pass' | 'warn' | 'fail' | 'skip';
  /** One line: what was found and, unless it passed, what to do. */
  readonly message?: string;
}


/** Handed to every `dispose`. */
export interface EngineDisposeOptions {
  /** Aborts on cleanup timeout or a second Ctrl+C. */
  readonly signal: AbortSignal;
  /**
   * The cleanup budget left when disposal starts, in milliseconds: when
   * `signal` aborts at the latest, short of a second Ctrl+C. Core always
   * gives it; a caller with no budget of its own may leave it out.
   */
  readonly timeoutMs?: number;
  /**
   * Supplied when a replacement runtime can resume the same resource.
   * While this signal is live, close local
   * connections and keep what the replacement resumes; missing or aborted,
   * clean up for good. It aborts when the permission is revoked (the run
   * ends, a second Ctrl+C, the parent process disconnects), so watch it
   * until disposal settles. It never cancels the cleanup itself, which
   * `signal` bounds.
   */
  readonly reuseSignal?: AbortSignal;
}

/** Teardown of a `provision` result, a runtime, or a launched handle. */
export interface EngineDisposable {
  /** Releases what it holds. `options.signal` aborts on cleanup timeout or a second Ctrl+C. */
  dispose(options: EngineDisposeOptions): Promise<void>;
}

/** Handed to `provision` for a scheduled target or a dedicated runtime. */
export interface EngineProvisionOptions {
  /** Resource IDs reserved for this engine across the run. */
  readonly reservedResources?: readonly string[] | undefined;
  /** Client overrides when provisioning for a dedicated launch. */
  readonly overrides?: object | undefined;
  /** Opaque run id, for a cloud provider's build names and sweep ledgers. */
  readonly runId: string;
  /** The target being provisioned, for a cloud provider's tags and logs. */
  readonly targetName: string;
  /** Directory relative paths in options resolve against. */
  readonly projectRoot: string;
  /** The run asked for a visible surface (`--headed`). */
  readonly headed: boolean;
  /** Maximum number of runtimes requested. */
  readonly demand: number;
  /** Aborts on interruption or cancellation of a dedicated client. */
  readonly signal: AbortSignal;
  /** One `notice`: a line of progress, streamed to the reporter. */
  readonly onEvent: (event: EngineNoticeEvent) => void;
}

/** Optional resources reserved before any runtime is prepared. */
export interface EngineProvisionResult<Resource> extends Partial<EngineDisposable> {
  /** Resource IDs reserved for this engine across the run. */
  readonly reservedResources?: readonly string[] | undefined;
  /** Omit for unreserved engines. Each entry is passed unchanged to one runtime at a time. */
  readonly resources?: readonly Resource[];
  /** Most runtimes this target can run at once, a non-negative integer. The engine still enforces exclusivity on acquisition. */
  readonly limit?: number;
}

/** Handed to `start` once per runtime. */
export interface EngineStartOptions<Resource> {
  /** Values of the runner services available to this target. */
  readonly services?: Readonly<Record<string, unknown>> | undefined;
  /** Only for a dedicated runtime. Shared runtimes keep the factory defaults. */
  readonly overrides?: object | undefined;
  /** Read current reservations before acquiring an extra resource. Dedicated clients can come and go. */
  readonly getReservedResources?: (signal: AbortSignal) => Promise<readonly string[]>;
  readonly projectRoot: string;
  /** A reservation from `provision`, if this engine needs one. */
  readonly resource?: Resource;
  /** The run asked for a visible surface (`--headed`). */
  readonly headed: boolean;
  /** Aborts on interrupt and when preparing exceeds the launch timeout. */
  readonly signal: AbortSignal;
  /** One `notice`: a line of progress, streamed to the reporter. Keep secrets out of it. */
  readonly onEvent: (event: EngineNoticeEvent) => void;
}

/** Resources shared by the clients of one prepared engine. */
export type EngineRuntime<Extension extends EngineExtension = EngineExtension, Options extends object = object> =
  Runtime<EngineSessionHandle<Extension>, Options>;

interface Runtime<Handle, Options extends object> extends EngineDisposable {
  /**
   * Launches one isolated client handle (a browser context, an app instance)
   * with cookies, storage, and app data of its own, running beside any other
   * this runtime has launched. Throw `UNSUPPORTED_CAPABILITY` when there is no
   * room for another.
   */
  launch(options: EngineLaunchOptions<Options>): Promise<Handle>;
}


/** Handed to `EngineRuntime.launch`. */
export interface EngineLaunchOptions<Options extends object = object> {
  /** Settings for this client alone, as supplied to launch(). */
  readonly overrides?: Options;
  /** Opaque client identifier for external leases and recordings. */
  readonly id?: string;
  /** The handle keeps a trace: the engine may emit `snapshot` events. */
  readonly traced?: boolean;
  /** Present with --debug. Use fixed phase names only, never commands, arguments or app content. */
  readonly onTiming?: (phase: string, durationMs: number) => void;
  /** Unprompted events on this handle: what the app did, where it went, what failed. */
  readonly onEvent?: (event: EngineEvent) => void;
  /** Aborts with the client, and when `launch` exceeds the launch timeout. */
  readonly signal: AbortSignal;
}

/** One line of progress, the one event `doctor`, `provision`, and `start` report. */
export interface EngineNoticeEvent {
  readonly type: 'notice';
  /** One line. Keep secrets out of it. */
  readonly message: string;
}

/** One thing the app or the engine did on its own, reported through `EngineLaunchOptions.onEvent`. */
export type EngineEvent =
  | EngineNoticeEvent
  | ({
      /**
       * A line of the app's console. It is what `app.logs` and `screen.logs`
       * read on a handle that declares `logs`, unless it is `traceOnly`.
       */
      readonly type: 'console';
      /** `debug` reaches `app.logs` only: the trace page leaves it out. */
      readonly level: LogLevel;
      /** The whole line, such as `TypeError: x is undefined`. The trace clips it; `app.logs` cuts it past 65,536 characters. */
      readonly text: string;
      /** Where in the app's code it came from. */
      readonly location?: LogLocation;
    } & EngineLogOrigin)
  | ({
      /**
       * An error nothing in the app caught. It is what `app.errors` and
       * `screen.errors` read on a handle that declares `errors`, unless it
       * is `traceOnly`.
       */
      readonly type: 'pageError';
      /**
       * One line for the trace. With `error`, it may be left out: the trace
       * then shows the error's `name: message` and the top frame of its stack.
       */
      readonly text?: string;
      /** The error's parts, which `app.errors` returns; without them its message is `text`, and its name and stack are empty. */
      readonly error?: { readonly name: string; readonly message: string; readonly stack: string };
    } & EngineLogOrigin)
  | {
      /** A network request observed on the handle: a failure, an error status, or (when `traced`) a completed API/document request. */
      readonly type: 'network';
      readonly method: string;
      readonly url: string;
      readonly status?: number;
      readonly statusText?: string;
      readonly error?: string;
      /** Browser resource classification (`'fetch'`, `'xhr'`, `'document'`, ...), when the engine knows it. */
      readonly resourceType?: string;
      /** Elapsed milliseconds from request start to response or failure, when known. */
      readonly durationMs?: number;
      /** ISO timestamp when the request started, for ordering and step attribution. */
      readonly startedAt?: string;
      /** Response MIME type without parameters (e.g. `application/json`), when known. */
      readonly contentType?: string;
      /** Response payload size in bytes, when known. */
      readonly responseBytes?: number;
      /**
       * Raw response body text of a 4xx/5xx response, only emitted when
       * `traced` is true. Core keeps it only when `status` is 400 or more,
       * and redacts it through the secret ledger before clipping.
       */
      readonly responseBody?: string;
    }
  | {
      /** The system the app runs on: a crash, an OS log. */
      readonly type: 'system';
      readonly level: 'error' | 'warning' | 'info';
      readonly text: string;
    }
  | {
      readonly type: 'navigation';
      /** Where the app went on its own, as one line: `navigated to /login`, `the app opened a new tab at /help`. */
      readonly line: string;
    }
  | {
      readonly type: 'download';
      /**
       * The downloaded file. Core writes it into the attempt's folder, a text
       * file redacted first. A file on disk can be handed over with
       * `openAsBlob` from `node:fs` without reading it into memory; keep such
       * a file until the handle is closed.
       */
      readonly data: Blob;
      /** The name the app suggested; core keeps only its extension, and only a known one. */
      readonly suggestedFilename?: string;
    }
  | {
      readonly type: 'snapshot';
      /**
       * A screen for the trace: what a `locate` matched against, or one read
       * right after an action. Never an observation: its refs are not valid
       * for `perform`. Only emitted when `traced` was set on `launch`.
       */
      readonly snapshot: EngineSnapshot;
    }
  | {
      /**
       * A failure on a path no step awaited (a throwing route or dialog
       * handler, an unhandled native dialog), reported as it happens. The
       * next step that enters the handle fails with it, or the settle when
       * none does; an error already classified keeps its code.
       */
      readonly type: 'error';
      readonly error: unknown;
    };

/** Where a `console` or `pageError` event came from, and who reads it. A malformed event is dropped whole. */
export interface EngineLogOrigin {
  /**
   * The id of the screen it came from (`EngineScreen.id`), for
   * `screen.logs` and `screen.errors`. Without it, only `app.logs` and
   * `app.errors` hold it. An event that uses `FIRST_SCREEN` here is dropped.
   */
  readonly screenId?: string;
  /**
   * It came from the screen `FIRST_SCREEN` names, for the test's own
   * `screen`. Set it beside `screenId` on every event of that screen, from
   * the moment the handle opens and after the screen closes: core matches
   * `FIRST_SCREEN` by this flag alone, never by a listing, so a screen that
   * sends no flag has nothing in its `screen.logs`. Provisional: it may
   * change in a later release. Without `screenId`, the event is dropped.
   */
  readonly firstScreen?: boolean;
  /**
   * It is for the trace page alone, such as a notice of the engine's own
   * or a line of the browser's: `app.logs` and `app.errors` never hold it.
   */
  readonly traceOnly?: boolean;
}

export interface EngineNavigateOptions {
  readonly url: string;
  /** Engine-specific options passed to `screen.navigate(url, options)` after core strips `timeout`. */
  readonly options?: unknown;
}

/** What `perform` honors. */
export interface EngineActions {
  /** The action kinds `perform` honors. Core offers the agent and `screen` exactly these. */
  readonly kinds: readonly LocatorActionKind[];
  /** The tap kinds (`tap`, `doubleTap`, `multiTap`, `secondaryTap`) honor `modifiers`. */
  readonly modifiers?: boolean;
}

/** What `performAt` honors. */
export interface EnginePointerActions {
  /** The pointer action kinds `performAt` honors. */
  readonly kinds: readonly PointerActionKind[];
}

export interface EngineObserveOptions {
  /** Pixels of the viewport, or of the whole page with `fullPage`, for the same revision as the tree. */
  readonly pixels?: boolean;
  /** Pixels may replace a failed semantic capture. */
  readonly pixelFallback?: boolean;
  /**
   * The pixels are compared against a stored screenshot: render what
   * changes on its own outside the app in a fixed state (a status bar's
   * clock, battery, and signal).
   */
  readonly comparable?: boolean;
  /**
   * With `pixels`, the whole scrollable page, with `ObservationPixels.scroll`
   * set. Throw `UNSUPPORTED_CAPABILITY` when the surface cannot capture
   * beyond the viewport.
   */
  readonly fullPage?: boolean;
  /**
   * With `pixels`, the preferred pixel density to capture at: `'css'` (default)
   * for one image pixel per logical pixel, or `'device'` for native device
   * pixels. Engines that always capture at native density (such as mobile or
   * desktop) may ignore this preference and report the actual ratio via
   * `ObservationPixels.scale` or `ObservationPixels.logicalWidth`; the harness
   * still normalizes `toHaveScreenshot` to CSS pixels when `'css'` is requested.
   */
  readonly scale?: ScreenshotScale;
}

/**
 * One fresh semantic snapshot of the surface. The harness owns everything
 * downstream: revision minting, secret redaction, and the observation byte
 * budget apply to every engine equally.
 */
export interface EngineSnapshot {
  /**
   * Where the surface is, as an opaque address the platform understands: a
   * URL, the foreground screen or activity, the front window. Omit when the
   * platform has no notion of a current location.
   */
  readonly location?: string;
  /**
   * The tree under one root whose id is stable across observations, before
   * and after a restart or `reset`: `perform(root, swipe)` is the viewport
   * swipe.
   */
  readonly root: SemanticNode;
  /** The viewport `SemanticNode.rect` and `ViewportPoint` are measured in. */
  readonly viewport: ViewportSize;
  /** `root` leaves out nodes that are on the surface (a node cap, a child document it could not enter). */
  readonly truncated?: boolean;
  /**
   * Whether an on-screen keyboard is showing. Visible keys or dock buttons in
   * the tree can establish `true`. Set `false` only when the platform confirms
   * absence. Omit when unknown.
   */
  readonly keyboardVisible?: boolean;
  /**
   * The open screens when two or more are open: `count`, and `active`, the
   * zero-based place of the screen `root` reads in the order `screens.list`
   * gives them. Omit it with one screen open, and on a single-screen engine.
   */
  readonly screens?: { readonly count: number; readonly active: number };
  /**
   * Semantic capture timed out: only the stable root ref, and fresh pixels.
   * Requires `pixelFallback`.
   */
  readonly treeUnavailable?: true;
  /** The pixels, when requested and producible. */
  readonly pixels?: ObservationPixels;
}


export interface EngineTypeOptions {
  readonly text: string;
  /** Clears the field first. */
  readonly replace?: boolean;
}

export interface EnginePressOptions {
  /** One key of the contract grammar: `Enter`, `Tab`, `a`. */
  readonly key: string;
  /** Modifiers held for the key. */
  readonly modifiers?: readonly KeyModifier[];
}

/**
 * Requires `observe`. Input to whatever holds focus, with no node behind it.
 */
export interface EngineKeyboard {
  /**
   * Types into whatever holds focus (or the key window when no control reports
   * focus, on engines that support it) through the platform's keyboard path, so
   * the app receives the key events a person's typing makes. Throw
   * `NOT_ACTIONABLE` when nothing that accepts the keys has focus (`replace:
   * true` always requires an editable field).
   */
  type(options: EngineTypeOptions, call: EngineCall): Promise<void>;
  /** Sends one key, with optional held modifiers, to whatever holds focus. */
  press(options: EnginePressOptions, call: EngineCall): Promise<void>;
  /** Hides an on-screen keyboard. Platforms without one leave it out. */
  dismiss?(call: EngineCall): Promise<void>;
}

/** One open screen of a handle: a tab, or a window. */
export interface EngineScreen {
  /** Never reused within a handle, and never `FIRST_SCREEN`. */
  readonly id: string;
  /** Its title as a user reads it; empty when it has none. */
  readonly title: string;
  /** Where it is, as `EngineSnapshot.location` would say. */
  readonly location?: string;
}

/** Window roles belong to the listing. Closing the primary can leave other windows open. */
export interface EngineScreenList {
  readonly screens: readonly EngineScreen[];
  readonly primaryId?: string | undefined;
  readonly activeId?: string | undefined;
}

/** Names one screen. */
export interface EngineScreenTarget {
  readonly id: string;
}

/**
 * Requires `observe`. The screens of a handle, each addressable: an engine
 * that declares it honors `EngineCall.screenId` on every call that reads or
 * acts on a screen. Every `id` takes `FIRST_SCREEN` too; an id that names no
 * open screen is `ACTION_FAILED`.
 */
export interface EngineScreens {
  /** The open screens, in the order they opened. */
  list(call: EngineCall): Promise<EngineScreenList>;
  /** Makes a screen the focused one and brings it to the front. */
  focus(options: EngineScreenTarget, call: EngineCall): Promise<void>;
  /** Closes a screen; the engine focuses another when it was focused. */
  close(options: EngineScreenTarget, call: EngineCall): Promise<void>;
  /** Opens a blank screen, neither focused nor first. Absent where only the app opens screens. */
  open?(call: EngineCall): Promise<EngineScreen>;
  /** Current URL of the selected screen. Supplying it adds screen.url(). */
  url?(call: EngineCall): Promise<string>;
  /** Read only the selected screen's title. Defaults to its title in list(). */
  title?(call: EngineCall): Promise<string>;
}

/** Persisted storage, as `storage.get` reads it and `storage.set` replaces it. */
export interface EngineStorageData {
  /**
   * Opaque bytes the harness encrypts. The run's session store binds them to
   * the engine, its version, the platform, and the app. `context.storage.get()`
   * hands them to a program as they are, and `storage.set()` and
   * `launch({ storage })` give them back to the engine.
   */
  readonly data: Blob;
  /** ISO-8601 time from which the storage is known to be invalid; the session store refuses it after. */
  readonly expiresAt?: string;
}

/**
 * Persisted app or browser storage (cookies, local
 * storage, an app container). It is a credential: the harness encrypts it
 * at rest with a per-run key and never logs, reports, digests, or sends it
 * to a model. An engine must not persist, cache, or log it, or echo it in an
 * error.
 */
export interface EngineStorage {
  /** Reads the handle's persisted storage. */
  get(call: EngineCall): Promise<EngineStorageData>;
  /** Replaces the handle's whole persisted storage with what `get` returned and leaves the app closed. */
  set(storage: EngineStorageData, call: EngineCall): Promise<void>;
}

/** Screenshots and videos. */
export interface EngineArtifacts {
  /**
   * A PNG screenshot, as a `Blob` of type `image/png`: the harness names and
   * writes the file. Throw `UNSUPPORTED_CAPABILITY` when the surface cannot
   * capture `options.fullPage`.
   */
  screenshot(options: EngineScreenshotOptions, call: EngineCall): Promise<Blob>;
  /**
   * Starts recording the surface. Declared with `stopVideo`. A handle may
   * start and stop more than once, never overlapping.
   */
  startVideo?(call: EngineCall): Promise<void>;
  /** Stops recording and returns every segment written, in order. */
  stopVideo?(call: EngineCall): Promise<readonly VideoSegment[]>;
}

/** What `artifacts.screenshot` captures when it is not the viewport. */
export interface EngineScreenshotOptions {
  /** The whole scrollable page. */
  readonly fullPage?: boolean;
  /**
   * The part of the page to keep, in CSS pixels from the page's top-left
   * corner, finite and non-empty as the harness checked. Throw
   * `TestError('INVALID_ARGUMENT')` when none of it is on the page.
   */
  readonly clip?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/**
 * One recorded video: the recording itself, which the harness writes into
 * the attempt's folder, or a recording a hosted service keeps, by URL.
 */
export type VideoSegment = VideoFile | VideoLink;

/** A recorded video the harness keeps. */
export interface VideoFile {
  /**
   * The video, typed `video/webm` or `video/mp4`, which names the file's
   * extension. A file on disk can be handed over with
   * `openAsBlob(file, { type: 'video/webm' })` from `node:fs`, which the
   * harness streams to the attempt's folder without reading it into memory;
   * keep such a file until the handle is closed.
   */
  readonly data: Blob;
  /** When the segment started recording, as an ISO timestamp. */
  readonly startedAt: string;
}

/** A recording a hosted service keeps: the report links to it and the runner never downloads it. */
export interface VideoLink {
  /** `http(s)` URL of the recording. */
  readonly url: string;
  /** Media type of what the URL serves: `video/mp4`, or `text/html` for a player page. */
  readonly mediaType: string;
  /** When the recording started, as an ISO timestamp. */
  readonly startedAt: string;
}


type ScreenHook<Members = Record<string, unknown>> = (screen: Screen, step: EngineStepFactory) => Members;
type KeyboardHook<K extends Keyboard = Keyboard> = (
  core: Keyboard & { dismiss?(options?: ActionOptions): Promise<void> },
  step: EngineStepFactory,
) => K;

/** Platform operations bound to one open handle. */
export interface EngineExtension {
  readonly app?: object;
  /**
   * Members copied onto the test's `context`, flat: `context.cookies()`,
   * `context.setLocale()`. A member may not shadow a core one (`INVALID_CONFIG`).
   */
  readonly context?: object;
  /**
   * What `context.metadata` reads: facts about what the context runs on,
   * such as `{ browser: 'chromium', version: '141.0' }`. Getters are read
   * on each access, so a fact the engine learns late is current.
   */
  readonly metadata?: object;
  /**
   * Members copied onto each screen of the handle, built once per screen.
   * `step` there is bound to that screen's `screenId`. Members cannot
   * shadow core ones (`INVALID_CONFIG`). Use the handle's `navigate` and `back`
   * operations for navigation and the `keyboard` hook for custom keys.
   */
  readonly screen?: ScreenHook;
  /**
   * Each screen's `keyboard`, built once per screen from core's (`core`),
   * as `screen` is: core's with keys of the engine's own beside it, or a
   * keyboard of the engine's own, as a browser's takes every key name.
   * Left out, a screen has core's.
   */
  readonly keyboard?: KeyboardHook;
  /**
   * Platform-specific tools offered to the agent beside the built-in grammar,
   * by the name the model calls each one: `defineTool` values, as an agent's
   * `tools` are. A name a configured agent tool holds too is `INVALID_CONFIG`.
   */
  readonly agentTools?: Readonly<Record<string, AgentTool>>;
}

/** Even metadata with only optional fields needs a hook. Only screens build their members per instance. */
type RequiredHooks<T> = {
  readonly [K in keyof T as keyof T[K] extends never ? never : K]:
    K extends 'screen' ? ScreenHook<T[K]> : T[K];
};

/** Derive the handle contract from the context that callers receive. */
export type EngineExtensionOf<C extends ContextBase, MultiContext extends boolean = true> =
  EngineExtension
  & RequiredHooks<{
    app: Omit<C['app'], keyof App>;
    context: Omit<C, keyof ContextBase | keyof WindowScreens<WindowScreen> | 'newScreen'>;
    metadata: C['metadata'];
    screen: Omit<C['screen'], C['screen'] extends WindowScreen ? keyof WindowScreen | Extract<ScreenMethods<C>, 'url'> : keyof Screen>;
  }>
  & (Keyboard extends C['screen']['keyboard'] ? {} : { readonly keyboard: KeyboardHook<C['screen']['keyboard']> })
  & { readonly [engineSurfaceTypes]?: { readonly context: C; readonly multiContext: MultiContext } };

/**
 * The step builder `extend` and `EngineExtension.screen` receive, bound to
 * one handle (and screen). The function it returns records one step per
 * call, resolves its budget, and passes `run` the `EngineCall` first.
 */
export type EngineStepFactory = <Args extends unknown[], Result>(
  options: EngineStepOptions<Args>,
  run: (call: EngineCall, ...args: Args) => Promise<Result>,
) => (...args: Args) => Promise<Result>;

/**
 * A step's budget: the harness's action, assertion, or test timeout, the
 * lifecycle timeout (`launch({ timeout })` or the config's `timeout`), or the
 * navigation timeout (defaults to lifecycle). Both are capped by the test.
 * A number sets milliseconds and `false` lets the step own its deadline.
 */
export type EngineStepBudget = 'action' | 'assertion' | 'lifecycle' | 'navigation' | 'test' | number | false;

/** How one step `EngineStepFactory` builds is recorded and budgeted. */
export interface EngineStepOptions<Args extends unknown[]> {
  /** The step's API name in reports and traces, such as `screen.navigate`. */
  readonly name: string;
  /** Step kind in reports and traces; `resource` by default. */
  readonly kind?: 'resource' | 'assertion';
  /** The step's label in reports and traces. */
  readonly label?: (...args: Args) => string;
  /** Read at invocation. A successful step records positive integer dimensions and a finite positive scale. */
  readonly viewport?: (...args: Args) => { readonly width: number; readonly height: number; readonly scale: number } | undefined;
  /**
   * The step's budget: one of the harness's (`action` by default), a number
   * of milliseconds, `false` when the step owns its deadline, or a function
   * of the arguments returning one of those (undefined: the action timeout),
   * such as `(url, options) => options?.timeout ?? 'navigation'`. A step whose
   * arguments ask for time on top of the action (a paced `keyboard.type`)
   * returns `'test'` for them. `'test'` is the time left in the test, or the
   * action timeout in a session with no deadline, such as one from `launch()`.
   */
  readonly timeout?: EngineStepBudget | ((...args: Args) => EngineStepBudget | undefined);
  /** The step verifies something; assertions do by default. */
  readonly verifies?: boolean;
}

export function defineEngine<
  Resource = undefined, Platform extends string = string, Extension extends EngineExtension = EngineExtension,
  Options extends object = object, Started extends EngineRuntime<Extension, Options> = EngineRuntime<Extension, Options>,
  Service extends string = string,
>(
  engine: Definition<Resource, Platform, Options, Started> & { readonly service: Service },
): Definition<Resource, Platform, Options, Started> & { readonly service: Service };
export function defineEngine<
  Resource = undefined, Platform extends string = string, Extension extends EngineExtension = EngineExtension,
  Options extends object = object, Started extends EngineRuntime<Extension, Options> = EngineRuntime<Extension, Options>,
>(
  engine: Definition<Resource, Platform, Options, Started>,
): Definition<Resource, Platform, Options, Started>;
export function defineEngine(engine: Engine): Engine {
  return engine;
}

export { OperationQueue } from '../internal/operation-queue.ts';
export { revocableHandle, type RevocableHandle } from './revocable.ts';
