import type { Secret, SecretConfig } from './config/secrets.ts';
import type { Unique } from './params.ts';
import type { RecordedAction } from './cache/trace.ts';
import type { PROJECT_TOOL_EVENT_PREFIX } from './agent/action-names.ts';
import type { StepCacheInfo } from './run/steps.ts';
import type { KeyModifier, ScrollDirection, ScrollEdge, SelectOption, ViewportPoint } from './engine/contract.ts';
import type { CacheStore } from './cache/store.ts';
import type { AgentConfig as CoreAgentConfig, AgentsConfig as CoreAgentsConfig } from './types/agent-config.ts';

export type { KeyModifier, ScrollDirection, ScrollEdge, SelectOption } from './engine/contract.ts';
export type { CacheReadResult, CacheStore } from './cache/store.ts';
export type { DerivedReason } from './cache/trace.ts';
export type { StepCacheInfo } from './run/steps.ts';
export type {
  Credential,
  CredentialConfig,
  Credentials,
  Secret,
  SecretConfig,
  SecretProvider,
  SecretPurpose,
  Secrets,
} from './config/secrets.ts';
export type { Unique } from './params.ts';
export type {
  ActionTrace,
  RecordedAction,
  TraceEntry,
  TraceTargetDescriptor,
} from './cache/trace.ts';

/** A JSON scalar. */
export type JsonPrimitive = string | number | boolean | null;
/** Data that survives JSON serialization. */
export type JsonValue =
  | JsonPrimitive
  | { readonly [key: string]: JsonValue }
  | readonly JsonValue[];

/** An in-memory file to attach without writing it to disk. */
export interface FilePayload {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
}

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1.Props<Input, Output>;
}

export namespace StandardSchemaV1 {
  export interface Props<Input = unknown, Output = Input> {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
      // oxlint-disable-next-line typescript/no-duplicate-type-constituents -- Standard Schema v1 spec keeps `| undefined` explicit for exactOptionalPropertyTypes consumers
      options?: Options | undefined,
    ) => Result<Output> | Promise<Result<Output>>;
    readonly types?: Types<Input, Output> | undefined;
  }

  export interface Options {
    readonly libraryOptions?: Record<string, unknown> | undefined;
  }

  export interface Types<Input = unknown, Output = Input> {
    readonly input: Input;
    readonly output: Output;
  }

  export type Result<Output> = SuccessResult<Output> | FailureResult;

  export interface SuccessResult<Output> {
    readonly value: Output;
    readonly issues?: undefined;
  }

  export interface FailureResult {
    readonly issues: readonly Issue[];
  }

  export interface Issue {
    readonly message: string;
    readonly path?: readonly (PropertyKey | PathSegment)[] | undefined;
  }

  export interface PathSegment {
    readonly key: PropertyKey;
  }

  export type InferOutput<Schema extends StandardSchemaV1> = NonNullable<
    Schema['~standard']['types']
  >['output'];
}

/** A JSON-safe value, a `Secret`, or a `Unique` string. */
export type AgentParam =
  | JsonPrimitive
  | Secret
  | Unique
  | readonly AgentParam[]
  | { readonly [key: string]: AgentParam };
/** Values an `act` instruction refers to. */
export type AgentParams = Readonly<Record<string, AgentParam>>;

/**
 * What evidence a judgment (`assert`, `waitFor`, `extract`) is given: the
 * semantic tree, a screenshot of the current observation, or both.
 *
 * - `false`: the tree.
 * - `true`: the tree and a screenshot, on every call.
 * - `'only'`: the screenshot, and not the tree.
 *
 * `'only'` exists because a tree sent alongside pixels is a cheaper path to an
 * answer, and a model will take it: asked whether a form is covered by an
 * overlay, it can read from the tree that the form is present and named and
 * answer yes, while the pixels show the overlay. For a judgment that is about
 * what the screen presents, the tree is a distractor, so the mode that means it
 * removes it. It also costs fewer input tokens than `true`, not more.
 *
 * In every mode that sends pixels but also the tree, pixel evidence degrades
 * away rather than failing the call when the engine captures none. `'only'`
 * has nothing to degrade to, so it fails with `POLICY_DENIED` instead of
 * answering the wrong question from the tree.
 *
 * `act` takes no `vision`: the act model works from the tree and pulls
 * pixels itself with `screenshot` when the tree lacks what it needs, then
 * acts at points in that screenshot where the tree lists nothing.
 */
export type VisionMode = boolean | 'only';

export interface VisionOption {
  /**
   * What the judge is shown; `false` by default. The tree, the tree with a
   * screenshot, or the screenshot alone. A custom `StepExecutor`
   * receives it as `step.vision` only when it declares `vision: true`;
   * otherwise the call fails with `UNSUPPORTED_CAPABILITY`, since the
   * executor decides what its model sees.
   */
  vision?: VisionMode;
}

/** The configured agent (`agents.<name>`) one call runs with, in place of the test's. */
export interface AgentOption {
  agent?: string;
}

/** `assert` options: one judgment, or opt-in bounded viewport exploration. */
export interface AssertOptions extends VisionOption, AgentOption {
  /** Look around by scrolling before judging; defaults to false. */
  explore?: boolean;
  /** Scroll budget; requires explore, defaults to min(10, configured maxSteps). */
  maxSteps?: number;
  /** Model-call budget; requires explore, defaults to min(6, configured maxModelCalls). */
  maxModelCalls?: number;
  /**
   * Values the assertion refers to as `{name}`, with the same rules as `act`
   * params. A `Secret` reaches the judge by name only, never its value.
   */
  params?: AgentParams;
  /** Deadline in milliseconds; defaults to the agent's `judgmentTimeout`, 30000. */
  timeout?: number;
  /** Attach a screenshot to the step; on by default. */
  screenshot?: boolean;
}

/** `waitFor` options: a judgment on each screen change, at most once per `interval` while it keeps changing, until `timeout`. */
export interface WaitForOptions extends VisionOption, AgentOption {
  /**
   * Values the condition refers to as `{name}`, with the same rules as `act`
   * params. A `Secret` reaches the judge by name only, never its value.
   */
  params?: AgentParams;
  /** Deadline in milliseconds; defaults to the agent's `judgmentTimeout`, 30000. */
  timeout?: number;
  /** Least time between two judgments of a screen that keeps changing, in milliseconds; 100 through 60000, default 3000. */
  interval?: number;
  /** Judgment budget; defaults to `agents.<name>.maxModelCalls` and can only lower it. */
  maxModelCalls?: number;
}

/** `extract` options: one extraction plus one repair round, validated against `schema`. */
export interface ExtractOptions<Schema extends StandardSchemaV1> extends VisionOption, AgentOption {
  /** Any Standard Schema v1 validator; the output is validated against it, with one repair round. */
  schema: Schema;
  /** Deadline in milliseconds; defaults to the agent's `judgmentTimeout`, 30000. */
  timeout?: number;
}

/**
 * One `act` call: the values the instruction refers to and the step's
 * budgets. Structured output is a judgment-tier option: `extract` takes
 * `schema`. Pixels are the model's to ask for, not an option.
 */
export interface ActOptions extends AgentOption {
  /**
   * JSON-safe values the instruction refers to, at most 64 KiB and 32 levels
   * deep. A `Secret` reaches the model by name only; the runner fills it. A
   * value wrapped in `unique()` is different on every run, and the replay
   * cache records a slot for it instead of the value.
   */
  params?: AgentParams;
  /** Step deadline in milliseconds; defaults to `config.timeout`. */
  timeout?: number;
  /** Action budget; defaults to `agents.<name>.maxSteps` and can only lower it. */
  maxSteps?: number;
  /** Model-call budget; defaults to `agents.<name>.maxModelCalls` and can only lower it. */
  maxModelCalls?: number;
  /**
   * Tools from `defineTool` offered for this call only, beside the agent's
   * configured `tools`; a tool here replaces a configured one of the same
   * name. An `undefined` entry is the tool left out. A custom `StepExecutor`
   * receives them as `step.tools` only when it declares `tools: true`;
   * otherwise the call fails with `UNSUPPORTED_CAPABILITY`.
   */
  tools?: Readonly<Record<string, AgentTool | undefined>>;
  /**
   * Runs after each action the step completes, once the screen settles, and
   * before the next one. Awaited, and its time counts toward `timeout`.
   * Observe only: drive nothing from it. A throw fails the step.
   */
  onAction?: ActionHook;
  /**
   * Runs before each action, replayed ones included, and the step waits for
   * it. Observe only: drive nothing from it. A throw fails the step before
   * the action runs.
   */
  onBeforeAction?: BeforeActionHook;
}

/** The `onBeforeAction` hook of an `act` call. */
export type BeforeActionHook = (event: BeforeActionEvent) => void | Promise<void>;

/** The `onAction` hook of an `act` call. */
export type ActionHook = (event: ActionEvent) => void | Promise<void>;

/** The name `onAction` reports a committed grammar action under, e.g. `tap`, `navigate`, or `dragAt`. */
export type ActionName = Exclude<RecordedAction['name'], 'tool' | 'callTool'>;

/**
 * The fields `onAction` adds for an action, by action name; other actions add
 * none. Points are in the same space as `screen.tapAt` and `boundingBox()`,
 * rounded and clamped to the viewport.
 */
export interface ActionDetails {
  /** The dispatched point. */
  readonly tapAt: { readonly point: Point };
  /** The dispatched point. Mobile engines have no `hoverAt`. */
  readonly hoverAt: { readonly point: Point };
  /** The dispatched start and end. Mobile engines have no `dragAt`. */
  readonly dragAt: { readonly from: Point; readonly to: Point };
  /** The dispatched start and end. Only engines with the `swipeTo` pointer kind have `swipeAt`. */
  readonly swipeAt: { readonly from: Point; readonly to: Point };
}

/** What every `onAction` event carries. */
interface ActionEventBase {
  /** 1-based position in the step's action budget; a failed attempt uses a number too. */
  readonly index: number;
  /** What the action did, secrets redacted. */
  readonly summary: string;
  /** `model` when the executor chose the action, `replay` when the cache replayed it. */
  readonly source: 'model' | 'replay';
}

/**
 * One completed action of an `act` step, as `onAction` receives it. Narrow on
 * `action` to read its {@link ActionDetails}; a mutating project tool reads
 * `tool:<name>`.
 */
export type ActionEvent =
  | {
      readonly [A in ActionName]: ActionEventBase & { readonly action: A } & (A extends keyof ActionDetails ? ActionDetails[A] : unknown);
    }[ActionName]
  | (ActionEventBase & { readonly action: `${typeof PROJECT_TOOL_EVENT_PREFIX}${string}` });

/** One action of an `act` step about to run, as `onBeforeAction` receives it. */
export interface BeforeActionEvent {
  /** The same `index` the action's `onAction` event carries. */
  readonly index: number;
  /** `model` when the executor chose the action, `replay` when the cache replays it. */
  readonly source: 'model' | 'replay';
}

/** What one passing `act` step did, as the report records it. */
export interface ActResult {
  /** The executor's one-line account of the step, or the replay's when the cache finished it. */
  readonly summary: string;
  /** How the replay cache took part; absent when caching is off for the step. */
  readonly cache?: StepCacheInfo;
  /** Model calls the step spent; 0 when a cached replay finished it. */
  readonly modelCalls: number;
  /** Grammar actions and mutating tool calls the step performed. */
  readonly actions: number;
}

export type AgentErrorCode =
  | 'AUTH_CREDENTIAL_UNAVAILABLE'
  | 'AUTH_CREDENTIAL_INVALID'
  | 'SECRET_UNAVAILABLE'
  | 'AUTHENTICATION_FAILED'
  | 'ENVIRONMENT_UNAVAILABLE'
  | 'SEED_DATA_MISSING'
  | 'TEST_SETUP_FAILED'
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_REFUSED'
  | 'MODEL_PROVIDER_FAILED'
  | 'CONTEXT_OVERFLOW'
  | 'MODEL_OUTPUT_INVALID'
  | 'APP_UNREACHABLE'
  | 'APP_ALREADY_RUNNING'
  | 'APP_NOT_OPEN'
  | 'LOCATOR_NOT_FOUND'
  | 'LOCATOR_AMBIGUOUS'
  | 'ACTION_FAILED'
  | 'AUTOMATION_UNSUPPORTED'
  | 'POLICY_DENIED'
  | 'INVALID_CONFIG'
  | 'STEP_BUDGET_EXHAUSTED'
  | 'STEP_TIMEOUT'
  | 'STEP_NO_CONCLUSION'
  | 'ASSERTION_FAILED'
  | 'ASSERTION_INCONCLUSIVE'
  | 'REPLAY_STALE'
  | 'REPLAY_MISSING'
  | 'CANCELLED';

export interface Agent {
  /** Plans and executes a bounded multi-action flow; resolves with what the step did. */
  act(instruction: string, options?: ActOptions): Promise<ActResult>;
  /** Polls a natural-language condition until true or timed out. */
  waitFor(condition: string, options?: WaitForOptions): Promise<void>;
  /** Extracts and validates structured screen data. */
  extract<Schema extends StandardSchemaV1>(
    instruction: string,
    options: ExtractOptions<Schema>,
  ): Promise<StandardSchemaV1.InferOutput<Schema>>;
  /** Judges a natural-language assertion against a fresh observation. */
  assert(assertion: string, options?: AssertOptions): Promise<void>;
}

/**
 * The closed role vocabulary; an unsupported role is a type error. Every
 * engine maps its platform's element types onto these names, so a role query
 * reads the same against a browser and a device. A role the platform has no
 * widget for matches nothing there; it is never a type error.
 */
export type Role =
  | 'button'
  | 'link'
  | 'textbox'
  | 'searchbox'
  | 'combobox'
  | 'listbox'
  | 'option'
  | 'checkbox'
  | 'radio'
  | 'radiogroup'
  | 'switch'
  | 'slider'
  | 'spinbutton'
  | 'progressbar'
  | 'meter'
  | 'image'
  | 'heading'
  | 'tab'
  | 'tablist'
  | 'tabpanel'
  | 'menu'
  | 'menubar'
  | 'menuitem'
  | 'menuitemcheckbox'
  | 'menuitemradio'
  | 'toolbar'
  | 'tooltip'
  | 'tree'
  | 'treeitem'
  | 'list'
  | 'listitem'
  | 'table'
  | 'grid'
  | 'row'
  | 'rowgroup'
  | 'rowheader'
  | 'cell'
  | 'gridcell'
  | 'columnheader'
  | 'separator'
  | 'group'
  | 'article'
  | 'figure'
  | 'form'
  | 'status'
  | 'alert'
  | 'dialog'
  | 'alertdialog'
  | 'main'
  | 'navigation'
  | 'banner'
  | 'contentinfo'
  | 'complementary'
  | 'region';

/**
 * Spellings `getByRole` accepts beside the vocabulary and rewrites to a `Role`
 * before the query is built: `img` is the ARIA name of `image`. An alias never
 * reaches an engine, the replay cache, or a report; a `Role` is what they see.
 */
export type RoleAlias = 'img';

/** A string matches exactly; a RegExp uses its own source and flags. */
export type TextMatch = string | RegExp;

export interface TextMatchOptions {
  /** Exact match, the default. `false` is case-insensitive substring matching; a RegExp ignores it. */
  exact?: boolean;
  /**
   * When true, nodes the platform reports as hidden are excluded before the
   * exactly-one rule is applied, so a visible node with a hidden twin (a
   * prerendered copy kept after navigation, a closed drawer) still resolves.
   * Omitted or false keeps every match, hidden ones included.
   */
  visible?: boolean;
}

/**
 * Role query options. A role query never matches a node hidden from the
 * accessibility tree, on every engine; `visible` (inherited) is the one knob
 * that narrows the other query kinds, to the nodes `toBeVisible()` accepts.
 */
export interface RoleOptions extends TextMatchOptions {
  /** Accessible name filter. */
  name?: TextMatch;
  /** Requires the checked state. */
  checked?: boolean;
  /** Requires the disabled state. */
  disabled?: boolean;
  /** Requires the selected state. */
  selected?: boolean;
  /** Requires the expanded state. */
  expanded?: boolean;
  /** Requires the pressed state of a toggle button. */
  pressed?: boolean;
  /** Requires a heading level, 1 through 6. */
  level?: number;
}

export interface ActionOptions {
  /** Deadline in milliseconds; defaults to `config.actionTimeout`. */
  timeout?: number;
}

/**
 * A point in CSS pixels. For `tap({ position })` the origin is the node's own
 * top-left corner, inside its border on a document platform. A `Point` is
 * also a `ScreenPoint`, whose origin is the viewport's top-left corner, the
 * space `boundingBox()` reports in.
 */
export type Point = ViewportPoint;

/** CSS pixels, or a percentage of the viewport's width (`x`) or height (`y`), `'0%'` through `'100%'`. */
export type ScreenCoordinate = number | `${number}%`;

/** A viewport point in pixels, percentages, or both: `{ x: '50%', y: 120 }`. */
export interface ScreenPoint {
  readonly x: ScreenCoordinate;
  readonly y: ScreenCoordinate;
}

/** `tap`, `click`, `doubleTap`, `dblclick`, and `secondaryTap` options: the action timeout and the keys held for the click. */
export interface ClickOptions extends ActionOptions {
  /**
   * Keys held while the pointer clicks, as a Shift-click extends a selection:
   * `Shift`, `Control`, `Alt`, `Meta`, or `ControlOrMeta` (Control on Windows
   * and Linux, Meta on macOS). Needs an engine that declares `tapModifiers`,
   * `UNSUPPORTED_CAPABILITY` otherwise.
   */
  modifiers?: readonly KeyModifier[];
}

/** `tap` and `click` options. */
export interface TapOptions extends ClickOptions {
  /**
   * Where to tap, relative to the node's top-left corner, inside its border
   * on a document platform. Without it the platform picks a point of the
   * node, usually its center, behind its own actionability checks; with it
   * the pointer is dispatched at that point once the node is in view and has
   * a box, which needs the engine's `tap` pointer action.
   */
  position?: Point;
  /**
   * How many taps in a row, a positive safe integer, default 1. `2` is the
   * same as `doubleTap()`; 3 or more needs an engine that declares the
   * `multiTap` action, `UNSUPPORTED_CAPABILITY` otherwise. A count above the
   * engine's own limit (200 on the mobile engine) is also
   * `UNSUPPORTED_CAPABILITY`. A count above 1 is not combined with `position`.
   */
  count?: number;
}

/** `longPress` options: the hold time in milliseconds, 100 through 10000, default the engine's own. */
export interface LongPressOptions extends ActionOptions {
  /** Hold time in milliseconds, 100 through 10000; unset, the engine's default. */
  duration?: number;
}

/** `pressSequentially` options: an optional pause between characters. */
export interface PressSequentiallyOptions extends ActionOptions {
  /** Milliseconds to wait between characters; omitted types the whole text in one call. */
  delay?: number;
}

/** Options for a directional swipe. */
export interface SwipeOptions {
  /** Direction the content scrolls. */
  direction: ScrollDirection;
  /**
   * Fraction of the target box to scroll along `direction`, greater than `0`
   * and up to `1`. On a locator, the box is the node itself. On `screen`, web
   * and mobile engines target the scroll container under the screen's center.
   * Default `0.5`.
   */
  distance?: number;
  /**
   * Duration of each touch drag in milliseconds, an integer from `16` to
   * `10000`. Wheel engines ignore this option. Default `400`.
   */
  duration?: number;
  from?: never;
  to?: never;
}

/** Options for `scrollUntilVisible`. */
export interface ScrollUntilVisibleOptions {
  /** Direction the content scrolls. Default `down`. */
  direction?: ScrollDirection;
  /** Fraction of the scroll container to scroll per step, greater than `0` and up to `1`. Default `0.65`. */
  distance?: number;
  /**
   * Duration of each touch drag in milliseconds, an integer from `16` to
   * `10000`. Wheel engines ignore this option. Default `800`.
   */
  duration?: number;
  /** Maximum time in milliseconds for the whole search. Default `30000`. */
  timeout?: number;
}

/** Options for a swipe between two viewport points. Runs as a touch swipe on a device and a pointer drag on a document platform. */
export interface SwipePathOptions {
  /** Starting point of the swipe. */
  from: ScreenPoint;
  /** Ending point of the swipe. */
  to: ScreenPoint;
  /** Gesture duration in milliseconds, an integer from `16` to `10000`. Omit to use the engine's default. */
  duration?: number;
  direction?: never;
  distance?: never;
}

/**
 * The lazy queries a screen, a locator, and a scope inside a screen
 * (`scopeScreen`, a frame) share. Nothing here acts on the whole screen, so
 * a locator or a frame built on it has no member that could.
 */
export interface ScreenQueries {
  /** Creates a lazy role query. An alias such as `img` is rewritten to its role. */
  getByRole(role: Role | RoleAlias, options?: RoleOptions): Locator;
  /** Creates a lazy role query narrowed to an accessible name: `getByRole('button', 'Sign in')`. */
  getByRole(role: Role | RoleAlias, name: TextMatch, options?: Omit<RoleOptions, 'name'>): Locator;
  /** Creates a lazy accessible-label query. */
  getByLabel(text: TextMatch, options?: TextMatchOptions): Locator;
  /** Creates a lazy placeholder query. */
  getByPlaceholder(text: TextMatch, options?: TextMatchOptions): Locator;
  /** Creates a lazy visible-text query. */
  getByText(text: TextMatch, options?: TextMatchOptions): Locator;
  /** Creates a lazy displayed-value query. */
  getByDisplayValue(value: TextMatch, options?: TextMatchOptions): Locator;
  /** Creates a lazy test-id query: a string matches the whole id, case-sensitive; a RegExp tests it. An engine may also match an id without its platform's namespacing. */
  getByTestId(id: TextMatch, options?: { visible?: boolean }): Locator;
}

/**
 * The queries and input of a screen, without what drives the whole screen
 * (`ScreenLifecycleMember`): what an engine's `extend` builds its members over.
 */
export type ScreenScope = Omit<Screen, ScreenLifecycleMember>;

/** The members of a screen that drive the whole screen, which `ScreenScope` leaves out. */
export type ScreenLifecycleMember = 'screenshot' | 'startRecording' | 'stopRecording' | 'navigate' | 'back';

export interface Screen extends ScreenQueries {
  /** Opens a URL or path on this screen, or a deep link on mobile. Rejects with UNSUPPORTED_CAPABILITY on engines without navigation. */
  navigate(url: string, options?: ActionOptions): Promise<void>;
  /** Goes back once, using the action timeout. Rejects with UNSUPPORTED_CAPABILITY where unavailable. */
  back(options?: ActionOptions): Promise<void>;
  /** Taps a viewport point, in pixels or percentages, with no node behind it. */
  tapAt(point: ScreenPoint, options?: ActionOptions): Promise<void>;
  /** Double-taps a viewport point, in pixels or percentages, with no node behind it. */
  doubleTapAt(point: ScreenPoint, options?: ActionOptions): Promise<void>;
  /** Performs a viewport-level swipe: in a direction, or along a path from one point to another. */
  swipe(options: SwipeOptions | SwipePathOptions): Promise<void>;
  /**
   * Scrolls until `target` becomes visible or the search times out. On web
   * and mobile, each step scrolls the container under the screen's center.
   * Once found, the engine brings the node into view if it supports
   * `scrollIntoView`.
   */
  scrollUntilVisible(target: Locator, options?: ScrollUntilVisibleOptions): Promise<void>;
  /**
   * Scrolls the screen's main scrolling content to an edge, as far as it
   * goes, else the content under its center. Resolves at once when it is
   * there already or nothing scrolls. `timeout` bounds the whole scroll.
   */
  scrollTo(edge: ScrollEdge, options?: ActionOptions): Promise<void>;
  /**
   * Reads the whole screen once, without waiting, as the agent reads it: one
   * node per line, `#id role "name" text="…" [states]`, children indented,
   * secrets redacted.
   */
  tree(options?: ActionOptions): Promise<string>;
  /** Prints `tree()` to the test's output. */
  debug(options?: ActionOptions): Promise<void>;
  /**
   * Pauses the test at this line, with the app open, until it is resumed with
   * Enter in the terminal or with `e2e run --step next` from another shell in
   * the same directory. In `e2e run`, the test is paused each time the line
   * runs. Paused time doesn't count toward the test's timeout. Call it with
   * `await` on `screen`, between steps in fixture setup, a `beforeEach` hook,
   * or the test body. Anywhere else, or with `CI` set, the test isn't paused
   * and the call fails.
   */
  pause(): Promise<void>;
  /** Keys sent to this screen, to whatever holds focus on it. */
  readonly keyboard: Keyboard;
  /**
   * Captures an evidence screenshot and returns its absolute path:
   * the viewport, the whole page with `fullPage`, or the part `clip` keeps.
   */
  screenshot(label?: string, options?: ScreenScreenshotOptions): Promise<string>;
  screenshot(options: ScreenScreenshotOptions): Promise<string>;
  /**
   * Records the active tab or window until `stopRecording`. All screens in a
   * context share one recorder. Set `{ video: 'off' }` on the test to use it.
   */
  startRecording(options?: RecordingOptions): Promise<void>;
  /** Returns the videos in play order. On the web, switching tabs or replacing the page starts another video. */
  stopRecording(): Promise<readonly [RecordedVideo, ...RecordedVideo[]]>;
}

/** Keyboard input to one screen. */
export interface Keyboard {
  /** Types plain text into whatever holds focus, as keystrokes. A secret goes through `locator.fill`, which never types it. */
  type(text: string, options?: ActionOptions): Promise<void>;
  /** Sends one key or chord: `Enter`, `Escape`, `Shift+Tab`, a character. */
  press(key: string, options?: ActionOptions): Promise<void>;
}

/**
 * A screen of an engine that has more than one: a tab on the web, a window on
 * Electron and the desktop. Every call goes to this screen, whichever one is
 * active.
 */
export interface WindowScreen extends Screen {
  /** The title as a user reads it: the document's, or the window's title bar. Rejects once the screen has closed. */
  title(): Promise<string>;
  /** Whether the screen has closed. */
  isClosed(): Promise<boolean>;
  /** Whether this is the active screen, the one the agent acts on. `false` once it has closed. */
  isActive(): Promise<boolean>;
  /** Makes this the active screen, the one the agent acts on. Whether it also comes to the front is the engine's: Electron brings it there. */
  activate(): Promise<void>;
  /** Closes the screen. Idempotent: a screen that has closed stays as it is. */
  close(): Promise<void>;
  /**
   * What the app wrote to its console on this screen during the attempt, as
   * `app.logs` keeps it. A screen that has closed keeps its entries. Needs an
   * engine that declares `logs`; any other fails with `UNSUPPORTED_CAPABILITY`.
   */
  readonly logs: LogStream<LogEntry>;
  /**
   * The errors nothing caught on this screen during the attempt, as
   * `app.errors` keeps them. Needs an engine that declares `errors`; any
   * other fails with `UNSUPPORTED_CAPABILITY`.
   */
  readonly errors: LogStream<AppError>;
}

/** How bad a console entry is. */
export type LogLevel = 'error' | 'warning' | 'info' | 'debug';

/** Where in the app's code a console entry came from. */
export interface LogLocation {
  /** A URL, a file path, or a runtime name (`https://...`, `file:///...`, `node:...`). */
  readonly url: string;
  /** 1-based line number, when the engine knows it. */
  readonly line?: number;
  /** 1-based column number, when the engine knows it. */
  readonly column?: number;
}

/** One entry the app wrote to its console, secrets redacted. */
export interface LogEntry {
  /** When the harness received it, as an ISO 8601 timestamp. */
  readonly at: string;
  readonly level: LogLevel;
  /** The text, cut past 65,536 characters with a `…[cut: <n> more characters]` marker. */
  readonly text: string;
  readonly location?: LogLocation;
}

/** One error nothing in the app caught, secrets redacted. */
export interface AppError {
  /** When the harness received it, as an ISO 8601 timestamp. */
  readonly at: string;
  /** The error's name, such as `TypeError`; empty when the engine reports none. */
  readonly name: string;
  readonly message: string;
  /** The stack as the app's runtime printed it; empty when the engine reports none. */
  readonly stack: string;
}

/**
 * What an attempt kept of the app's console or its errors, oldest first. It
 * keeps 500 errors, 500 console errors and warnings, and 500 other console
 * entries, each dropping its oldest past the cap, so chatter never pushes an
 * error out. Each test, retry, and context starts with none.
 */
export interface LogStream<T> {
  /** Every entry this view holds now, as a new array. */
  snapshot(): Promise<readonly T[]>;
  /** A view of the same entries holding only those that arrive after this call. */
  watch(): LogStream<T>;
  /**
   * Calls `listener` with each entry this view holds, oldest first, then
   * with each one that arrives, until the returned function is called,
   * `signal` aborts, or the attempt ends. A listener that throws is ignored.
   */
  subscribe(listener: (entry: T) => void, options?: { readonly signal?: AbortSignal }): () => void;
}

/** Picks screens by what a user sees of them. */
export interface ScreenMatcher {
  /** A string matches the whole title; a RegExp tests it. */
  title?: string | RegExp;
  /** A string matches the whole URL; a RegExp tests it. A screen with no URL, as a desktop window, matches none. */
  url?: string | RegExp;
}

export interface Locator extends ScreenQueries {
  /** Taps exactly one matching actionable node, `count` times in a row; with `position`, taps that point of its box once it is in view, with no other actionability check. */
  tap(options?: TapOptions): Promise<void>;
  /** Clicks exactly one matching actionable node: sends a mouse click even on a touchscreen target; otherwise the same as `tap`. */
  click(options?: TapOptions): Promise<void>;
  /** Double-taps exactly one matching actionable node. */
  doubleTap(options?: ClickOptions): Promise<void>;
  /** Double-clicks exactly one matching actionable node: sends a mouse double-click even on a touchscreen target; otherwise the same as `doubleTap`. */
  dblclick(options?: ClickOptions): Promise<void>;
  /** Secondary-taps exactly one matching actionable node: a right click, a two-finger tap. */
  secondaryTap(options?: ClickOptions): Promise<void>;
  /** Long-presses exactly one matching actionable node. */
  longPress(options?: LongPressOptions): Promise<void>;
  /** Fills exactly one input. Secret values are never logged. */
  fill(value: string | Secret, options?: ActionOptions): Promise<void>;
  /**
   * Focuses exactly one input and types `text` through the keyboard, one
   * character at a time, so the app receives key events. A `Secret` is
   * refused; it goes through `fill`.
   */
  pressSequentially(text: string, options?: PressSequentiallyOptions): Promise<void>;
  /** Clears exactly one input. */
  clear(options?: ActionOptions): Promise<void>;
  /** Sends one key to exactly one node. */
  press(key: string, options?: ActionOptions): Promise<void>;
  /** Checks exactly one node. */
  check(options?: ActionOptions): Promise<void>;
  /** Unchecks exactly one node. */
  uncheck(options?: ActionOptions): Promise<void>;
  /** Selects one option from exactly one control. */
  selectOption(value: SelectOption, options?: ActionOptions): Promise<void>;
  /** Focuses exactly one node. */
  focus(options?: ActionOptions): Promise<void>;
  /** Removes focus from exactly one node if it is focused. */
  blur(options?: ActionOptions): Promise<void>;
  /** Hovers over exactly one matching actionable node. */
  hover(options?: ActionOptions): Promise<void>;
  /** Sets the files of exactly one file input, or of a control that opens a file chooser; paths resolve from the project root, payloads supply bytes in memory, and an empty array clears the input. */
  setInputFiles(files: string | readonly string[] | FilePayload | readonly FilePayload[], options?: ActionOptions): Promise<void>;
  /** Drags exactly one node to exactly one target. */
  dragTo(target: Locator, options?: ActionOptions): Promise<void>;
  /** Scrolls exactly one node into view. */
  scrollIntoView(options?: ActionOptions): Promise<void>;
  /** Performs a swipe scoped to exactly one node. */
  swipe(options: SwipeOptions & ActionOptions): Promise<void>;
  /**
   * Swipes this node until `target` resolves visibly or times out, so a
   * scroll container pages without the pointer hovering it first. Once found,
   * the engine brings the node into view if it supports `scrollIntoView`.
   */
  scrollUntilVisible(target: Locator, options?: ScrollUntilVisibleOptions): Promise<void>;
  /**
   * Scrolls this node to an edge, as far as it goes, or its nearest ancestor
   * that scrolls along that axis (on a device, whatever scrolls under a drag
   * inside the node's box, so locate the list, not a row). Resolves at once
   * when it is there already or nothing scrolls. `timeout` bounds the whole scroll.
   */
  scrollTo(edge: ScrollEdge, options?: ActionOptions): Promise<void>;
  /** Reads normalized text once a match exists, without retrying for a particular value. */
  textContent(): Promise<string | null>;
  /** Reads the current input value; throws `ACTION_FAILED` on a node with no value, such as a heading. */
  inputValue(): Promise<string>;
  /** Reads one attribute. */
  getAttribute(name: string): Promise<string | null>;
  /** Reads current visibility. */
  isVisible(): Promise<boolean>;
  /** Reads current hidden or absent state, the negation of `isVisible`. */
  isHidden(): Promise<boolean>;
  /** Reads current enabled state. */
  isEnabled(): Promise<boolean>;
  /** Reads current disabled state, the negation of `isEnabled`. */
  isDisabled(): Promise<boolean>;
  /** Reads current checked state; throws `ACTION_FAILED` on a node with no checked state, such as a button. */
  isChecked(): Promise<boolean>;
  /** Reads the current viewport-relative rectangle. */
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  /**
   * Captures a screenshot of the one match and returns its absolute
   * path. The match is scrolled into view first; one larger than the viewport
   * keeps the part inside it.
   */
  screenshot(label?: string): Promise<string>;
  /** Counts current matches without auto-waiting. */
  count(): Promise<number>;
  /** One `nth(i)` locator per current match, without auto-waiting; empty when nothing matches. */
  all(): Promise<Locator[]>;
  /** Reads the normalized text of every current match, without auto-waiting; empty when nothing matches. */
  allTextContents(): Promise<string[]>;
  /**
   * Waits for the requested locator state, `visible` by default: `attached`
   * for one match, visible or not; `detached` for none; `hidden` for none or
   * a hidden one.
   */
  waitFor(options?: { state?: 'attached' | 'detached' | 'visible' | 'hidden'; timeout?: number }): Promise<void>;
  /** Adds deterministic locator filters. */
  filter(options: { hasText?: TextMatch; hasNotText?: TextMatch; has?: Locator; hasNot?: Locator }): Locator;
  /** Matches either locator, deduplicated in traversal order; both must belong to this screen. */
  or(other: Locator): Locator;
  /** Selects the first current match. */
  first(): Locator;
  /** Selects the last current match. */
  last(): Locator;
  /** Selects one zero-based current match. */
  nth(index: number): Locator;
}

/** What `app.open()` takes on every engine; an engine may take options of its own beside them. */
export interface AppOpenOptions {
  /**
   * Starts the app fresh. Web replaces all tabs in the same
   * browser context, keeping storage. A device or desktop app quits and launches again
   * with its data kept.
   */
  readonly restart?: boolean;
  /** Deadline of the open in milliseconds; defaults to the lifecycle timeout. */
  readonly timeout?: number;
}

/**
 * The app under test in one context. Nothing launches it on its own: a
 * screen read or action before `open()`, or after `close()`, fails with
 * `APP_NOT_OPEN`.
 */
export interface App<OpenOptions extends AppOpenOptions = AppOpenOptions> {
  /**
   * Opens the app or brings it forward without changing its current page.
   * Use `{ restart: true }` to start fresh with the same storage.
   */
  open(options?: OpenOptions): Promise<void>;
  /**
   * Closes the app and keeps the context: a browser closes its tabs, a
   * device, Electron, or desktop app quits. Storage, cookies, and routes
   * stay, and the next `open()` starts the app fresh.
   */
  close(options?: ActionOptions): Promise<void>;
  /**
   * What the app wrote to its console during the attempt, on every screen.
   * Reads before `open()` and after a screen closes hold what was kept. Needs
   * an engine that declares `logs`; any other fails with
   * `UNSUPPORTED_CAPABILITY`.
   */
  readonly logs: LogStream<LogEntry>;
  /**
   * The errors nothing in the app caught during the attempt, on every
   * screen. Needs an engine that declares `errors`; any other fails with
   * `UNSUPPORTED_CAPABILITY`.
   */
  readonly errors: LogStream<AppError>;
}

/** A rectangle of a screenshot, in CSS pixels from its top-left corner: the part `clip` keeps, or one of `maskRegions`. */
export interface ScreenshotClip {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The part of the screen `screen.screenshot` and `expect(screen).toHaveScreenshot` take. */
export interface ScreenScreenshotOptions {
  /**
   * The whole scrollable page rather than the viewport. Needs an engine that
   * can capture beyond the viewport, as the web and Electron engines
   * can; any other fails with `UNSUPPORTED_CAPABILITY`.
   */
  fullPage?: boolean;
  /**
   * Only this rectangle, measured from the viewport's top-left corner, or
   * from the page's with `fullPage`. The part outside the screenshot is left
   * out. Without `fullPage`, one with nothing of the viewport inside it fails
   * with `INVALID_ARGUMENT`. With `fullPage`, one past the end of the page
   * fails the same way in `screen.screenshot`, while `toHaveScreenshot` waits for
   * the page to grow to it.
   */
  clip?: ScreenshotClip;
}

/** How `screen.startRecording` names its file. */
export interface RecordingOptions {
  /** File name stem, `recordings/001-<name>.<ext>`; defaults to `recording`. */
  readonly name?: string;
}

/** One video `screen.stopRecording` returns: a file, or a link to a recording a hosted service keeps. */
export type RecordedVideo = RecordedVideoFile | RecordedVideoLink;

/** A video file under the attempt's `recordings/` directory. */
export interface RecordedVideoFile {
  /** Absolute path of the file. */
  readonly path: string;
  /** When it started recording, as an ISO timestamp. */
  readonly startedAt: string;
}

/** A recording a hosted browser or device service keeps, by URL. */
export interface RecordedVideoLink {
  /** `http(s)` URL of the recording. */
  readonly url: string;
  /** Media type of what the URL serves: `video/mp4`, or `text/html` for a player page. */
  readonly mediaType: string;
  /** When it started recording, as an ISO timestamp. */
  readonly startedAt: string;
}

/**
 * The `request` fixture: HTTP calls from a test. A path resolves against the
 * app URL; an absolute http(s) URL goes where it names. Each call is a step,
 * bounded by the action timeout and the running test's or hook's budget.
 * It resolves at headers unless Fetch must verify `integrity`. Read the body once, or
 * clone it before reading. The fixture neither sends the browser's cookies
 * nor keeps cookies between calls.
 */
export interface APIRequest {
  /** Sends a request with `options.method`, GET by default. */
  fetch(url: string, options?: APIRequestFetchOptions): Promise<Response>;
  /** Sends a GET request. */
  get(url: string, options?: APIRequestOptions): Promise<Response>;
  /** Sends a POST request. */
  post(url: string, options?: APIRequestOptions): Promise<Response>;
  /** Sends a PUT request. */
  put(url: string, options?: APIRequestOptions): Promise<Response>;
  /** Sends a PATCH request. */
  patch(url: string, options?: APIRequestOptions): Promise<Response>;
  /** Sends a DELETE request. */
  delete(url: string, options?: APIRequestOptions): Promise<Response>;
  /** Sends a HEAD request. */
  head(url: string, options?: APIRequestOptions): Promise<Response>;
}

type RequestHeaderValue = string | number | boolean | bigint;

/** What one `request` call sends beside its URL. */
export interface APIRequestOptions {
  /**
   * Request headers as a plain object, a `Headers` instance, or an iterable of `[name, value]` pairs.
   * Non-string values become strings at runtime, including `null` and `undefined` from JavaScript. Omit a key to leave it out.
   * Header names are case-insensitive. Fetch joins repeated values in order with `, `
   * or with `; ` for `cookie`.
   */
  readonly headers?: Readonly<Record<string, RequestHeaderValue>> | Headers | Iterable<readonly [string, RequestHeaderValue]>;
  /** Query parameters, added after the query the URL already has: an object, a `URLSearchParams`, or a query string, added as text after one leading `?` is dropped: `%20` and `+` stay, while a space, a `#`, or a non-ASCII character is percent-encoded. A step label never shows a query. */
  readonly params?: Readonly<Record<string, string | number | boolean>> | URLSearchParams | string;
  /** A body sent as JSON, with `content-type: application/json` unless `headers` sets one. Not with `body`. */
  readonly json?: unknown;
  /**
   * A body sent as is: text, a form (`URLSearchParams`), a multipart form (`FormData`), or
   * bytes (a `Blob`, an `ArrayBuffer`, a `DataView`, or a typed array such as a `Buffer`).
   * To stream bytes or text, set `duplex` to `'half'`. Mutually exclusive with `json`.
   */
  readonly body?: string | URLSearchParams | FormData | Blob | ArrayBuffer | ArrayBufferView
    | ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string>;
  /** Milliseconds to wait for headers and any `integrity` check of the full body. Defaults to `actionTimeout`. Use 0 for only the test or hook budget. */
  readonly timeout?: number;
  /**
   * Defaults to `'follow'`. Streamed uploads fail on 301, 302, 307, and 308. Only 303 redirects to GET.
   * `'manual'` returns the 3xx response as is. `'error'` fails the call with `ACTION_FAILED`.
   */
  readonly redirect?: 'follow' | 'manual' | 'error';
  /** Cancels the request, including reading the body after the headers arrive. */
  readonly signal?: AbortSignal;
  /** Stream uploads require `'half'`. */
  readonly duplex?: 'half';
  /** An absolute URL, `'about:client'`, or an empty string to omit the referrer. */
  readonly referrer?: string;
  /** How much of the referrer Fetch sends. */
  readonly referrerPolicy?: NonNullable<RequestInit['referrerPolicy']>;
  /** Fetch cache behavior. The `'only-if-cached'` mode requires a same-origin client. */
  readonly cache?: Exclude<RequestInit['cache'], 'only-if-cached' | undefined>;
  /** A digest such as `sha256-<base64>` that the response must match. */
  readonly integrity?: string;
  /** Passed to Fetch. Incompatible with a streaming body. */
  readonly keepalive?: boolean;
  /** Fetch's request priority hint. */
  readonly priority?: 'high' | 'low' | 'auto';
}

/** A request that failed after validation, including a failed integrity check. */
export interface APIRequestError extends Error {
  readonly code: 'ACTION_FAILED';
  /** When `kind` is `'aborted'`, `cause` holds the original `signal.reason`. e2e omits it when formatting the failure. */
  readonly kind: 'network' | 'redirect' | 'timeout' | 'aborted';
}

/** `request.fetch` options: the method beside the rest. */
export interface APIRequestFetchOptions extends APIRequestOptions {
  /** Defaults to GET. Fetch uppercases DELETE, GET, HEAD, OPTIONS, POST, and PUT and preserves the case of other methods. */
  readonly method?: string;
}

/**
 * A response from the web engine's `context.waitForResponse` or `route.fetch`.
 * Its body readers are repeatable and may wait for the body to finish.
 */
export interface WebResponse {
  /** Response URL. */
  readonly url: string;
  /** HTTP status. */
  readonly status: number;
  /** Whether the status is 2xx (200 to 299). */
  readonly ok: boolean;
  /** The status text the server sent, or an empty string if it sent none. */
  readonly statusText: string;
  /** Lowercase names. `route.fetch()` joins set-cookie values with a newline. `waitForResponse` omits cookie headers. */
  readonly headers: Readonly<Record<string, string>>;
  /**
   * Returns the body bytes. For responses from `route.fetch()` or
   * `context.waitForResponse()`, rejects with `ACTION_FAILED` if the body cannot be read.
   */
  body(): Promise<Buffer>;
  /**
   * Parses the body as JSON. Rejects with `SyntaxError` if the body is not valid JSON,
   * or with `ACTION_FAILED` if a `route.fetch()` or `context.waitForResponse()` body cannot be read.
   */
  json<T = unknown>(): Promise<T>;
  /**
   * Decodes the body as UTF-8 text. For responses from `route.fetch()` or
   * `context.waitForResponse()`, rejects with `ACTION_FAILED` if the body cannot be read.
   */
  text(): Promise<string>;
}

export type PassOptions = {
  /**
   * Timeout in milliseconds. In `config.expect.toPass` it defaults to 0: only the test or hook deadline applies.
   * On a call it defaults to the configured value when an e2e test or suite hook
   * supplies it, else 0. With neither active, 0 is `INVALID_CONFIG`.
   */
  timeout?: number;
  /**
   * Pauses between tries in milliseconds. The last pause is repeated. In `config.expect.toPass` they default to
   * [100, 250, 500, 1000]. On a call they default to the configured value when an e2e test or suite hook
   * supplies it, else [100, 250, 500, 1000].
   */
  intervals?: readonly number[];
};

/**
 * Pixel density of a `toHaveScreenshot` capture: `'css'` for one image pixel
 * per CSS pixel or coordinate unit, `'device'` for native device pixels.
 */
export type ScreenshotScale = 'css' | 'device';

/** Options of `toHaveScreenshot`. */
export interface ScreenshotOptions {
  /** How far one pixel's color may drift and still count as the same, from 0 (exact) to 1. Default `config.expect.toHaveScreenshot.threshold`, else `0.2`. */
  threshold?: number;
  /** How many pixels may differ. Default `0`, or `config.expect.toHaveScreenshot`'s when the call sets no `maxDiffPixelRatio` either. */
  maxDiffPixels?: number;
  /** What share of the pixels may differ, from 0 to 1. Default `0`, or `config.expect.toHaveScreenshot`'s when the call sets no `maxDiffPixels` either. */
  maxDiffPixelRatio?: number;
  /**
   * Pixel density of the captured image: `'css'` captures one image pixel per
   * CSS pixel or coordinate unit, `'device'` keeps native device pixels without
   * downscaling. Default `config.expect.toHaveScreenshot.scale`, else `'css'`.
   */
  scale?: ScreenshotScale;
  /** Locators painted over before comparing, for content that changes from run to run. */
  mask?: readonly Locator[];
  /**
   * Rectangles painted over before comparing, for content no locator reaches,
   * such as a part of a canvas. Measured as `clip` is: in CSS pixels from the
   * viewport's top-left corner, or the page's with `fullPage`, never from the
   * clip's or the locator's box. Painted beside `mask`'s boxes; the part
   * outside the screenshot is left out.
   */
  maskRegions?: readonly ScreenshotClip[];
  /** Color of the `mask` boxes and `maskRegions`, `#rrggbb`. Default `#ff00ff`. */
  maskColor?: string;
  /** Assertion budget in milliseconds. */
  timeout?: number;
}

/** A permission's state when the app launches: held, refused, or not asked for yet, so the OS asks again. */
export type AppPermissionState = 'grant' | 'deny' | 'reset';

/**
 * One value in the object form of `launchArguments`. On iOS
 * `{ AppleLocale: 'fr_FR' }` is `-AppleLocale fr_FR`, `{ e2e: true }` is
 * `-e2e YES`, and `{ AppleLanguages: ['fr', 'de'] }` is
 * `-AppleLanguages (fr, de)`. On Android each value is an `am start` extra
 * of its type: `{ e2e: true }` is `--ez e2e true`, `{ retries: 3 }` is
 * `--ei retries 3`, `{ locale: 'fr_FR' }` is `--es locale fr_FR`, and a list
 * is `--esa tags a,b`.
 */
export type LaunchArgumentValue = string | number | boolean | readonly string[];

/**
 * A target's launch arguments: a list of strings, the arguments themselves
 * (`['-e2e', 'YES']`), or an object of argument name to value
 * (`{ AppleLanguages: ['fr'], AppleLocale: 'fr_FR' }`). An `undefined`
 * value, read from the environment, is the entry left out.
 */
export type LaunchArguments = readonly string[] | Readonly<Record<string, LaunchArgumentValue | undefined>>;

/**
 * A live AI SDK language model instance: `gateway('openai/gpt-6-luna-fast')`
 * from `ai`, `openrouter(...)` from `@openrouter/ai-sdk-provider`,
 * `openai('gpt-6-luna-fast')` from `@ai-sdk/openai`, or any other provider
 * implementing the AI SDK `LanguageModelV2+` specification. The instance owns
 * its own transport and credentials; the runner knows no gateway or provider
 * of its own. Detection is structural, so any AI SDK provider package works
 * without this runner depending on it.
 */
export interface ModelInstance {
  /** The AI SDK specification the instance implements. */
  readonly specificationVersion: string;
  /** Provider id, recorded per step in the report. */
  readonly provider: string;
  /** Model id, recorded per step in the report. */
  readonly modelId: string;
  /** The generate call every AI SDK language model implements; what tells a live instance from its three id strings. */
  readonly doGenerate: (...args: never[]) => unknown;
}

/** Replay cache posture. In CI an unset mode is `read-only`, unless `cache.store` is set. */
export type CacheMode = 'off' | 'read-only' | 'read-write';

/**
 * Replay cache configuration. The store abstraction is the cloud seam: the
 * default file store keeps entries under `.e2e/cache/`, and a custom
 * `CacheStore` (Redis, an API, anything implementing read/write over
 * key digests) replaces it wholesale. Like agents and model instances, a
 * store never crosses a process boundary: workers re-resolve the config
 * module and construct their own.
 */
export interface CacheConfig {
  /** Default `read-write`; `read-only` in CI when unset. */
  mode?: CacheMode;
  /** Custom entry store; omit it to use the file store at `dir`. */
  store?: CacheStore;
  /** File store directory, resolved against the project root. `--cache-dir` and `E2E_CACHE_DIR` replace it. */
  dir?: string;
  /**
   * `agent.act` replays or fails, and never calls a model. A recording
   * that no longer replays (a control not found or ambiguous, a rejected
   * action, an end state that did not come back, the app on another
   * screen, an unreadable entry) fails with `REPLAY_STALE`. A step the
   * cache does not cover (never recorded, a `gap` or `truncated`
   * recording, an unreadable store) fails with `REPLAY_MISSING`. Retries
   * replay too, and the run never writes or deletes an entry, whatever
   * the mode. `agent.assert` reuses a matching recording and calls its
   * judge on a miss; `waitFor` and `extract` always call their model.
   * `--strict-cache` sets it for one run. Default `false`.
   */
  strict?: boolean;
}

/**
 * AI SDK provider options, keyed by provider then option name, e.g.
 * `{ openai: { reasoningEffort: 'low' } }`. Sent with every model call of
 * both the act tier and the judgment tier.
 */
export type ProviderOptions = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/**
 * A project tool as `defineTool` from `e2e/agent` returns it. Typed
 * structurally so this entrypoint names nothing from the optional `ai` peer;
 * config resolution accepts only values `defineTool` built.
 */
export interface AgentTool {
  readonly tool: object;
  readonly annotations: { readonly mutates: boolean; readonly platforms?: readonly string[] };
}

/**
 * A function that returns a `defineTool` value synchronously from the
 * `services` object tests get, possibly called more than once. Declared as a
 * method so parameter types are bivariant.
 */
export type AgentToolFactory<Services = Readonly<Record<string, unknown>>> = {
  tool(context: { readonly services: Services }): AgentTool;
}['tool'];

/** One entry of an agent's `tools`: a `defineTool` value, or a factory that returns one from the services. */
export type AgentToolEntry<Services = Readonly<Record<string, unknown>>> = AgentTool | AgentToolFactory<Services>;

/** The options every agent takes, whichever brain runs its `act` steps. */
export interface AgentOptions {
  /** An AI SDK model instance; no implicit default. */
  model?: ModelInstance;
  /**
   * The model for non-exploring `assert`, `waitFor`, and `extract`; defaults
   * to `model`. Built-in exploring assertions use `model` even when `judge`
   * is configured.
   */
  judge?: ModelInstance;
  /**
   * What the app calls things, told to every model call this agent makes,
   * act turns and judgments alike: the names of screens and menus, where a
   * feature lives, which button submits a form. At most `maxContextBytes`.
   */
  context?: string;
  /** Committed actions per agent call, 1 through 100; default 25. */
  maxSteps?: number;
  /** Model requests per agent call, 1 through 100; default 25. */
  maxModelCalls?: number;
  /** Deadline of one `assert`, `waitFor`, or `extract` call in milliseconds; default 30000. Raise it for a slow judge; engine operations keep `actionTimeout`. */
  judgmentTimeout?: number;
  /** Observation payload ceiling for act turns and judgments, 1024 through 16777216; default 262144. */
  maxObservationBytes?: number;
  /** Input tokens per model request, 1 through 1000000; default 64000. A dense screen is cut to fit under it. */
  maxInputTokens?: number;
  /** Bytes `context` may take, 1024 through 65536; default 16384. */
  maxContextBytes?: number;
  /**
   * Provider options every model call carries, e.g. a reasoning effort.
   * OpenAI and Azure OpenAI Responses calls also carry `store: false` and a
   * prompt cache key unless set here. An `undefined` entry is the provider
   * left out.
   */
  providerOptions?: Readonly<Record<string, ProviderOptions[string] | undefined>>;
  /** Never set: an entry is not itself a `StepExecutor`; a custom brain goes under `executor`. */
  runStep?: never;
}

/**
 * One entry of `agents`: the built-in agent with its options, or a custom
 * brain under `executor`. Each entry starts from the built-in defaults; no
 * agent inherits another's values, `default`'s included. A `tools` entry is a
 * `defineTool` value or a factory that returns one; `Services` is the type
 * of `services` passed to a factory.
 */
export type AgentConfig<Services = Readonly<Record<string, unknown>>> = CoreAgentConfig<AgentToolEntry<Services>>;

/** The runner can build an agent's tools from service values. */
export type AgentsConfig<Services = Readonly<Record<string, unknown>>> = CoreAgentsConfig<AgentToolEntry<Services>>;

/** Secrets by name. An undefined entry takes its value from the environment. */
export type SecretsConfig = Readonly<Record<string, SecretConfig | undefined>>;
