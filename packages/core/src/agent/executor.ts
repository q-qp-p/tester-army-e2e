import type { ReplayCheck } from '../cache/checks.ts';
import type { ScreenPixels, SemanticNode, ViewportPoint, ViewportSize } from '../engine/surface.ts';
import type { VisionDegradation, StepTurn } from '../run/steps.ts';
import type {
  AgentErrorCode,
  AgentTool,
  ClickOptions,
  JsonValue,
  ModelInstance,
  ProviderOptions,
  ScrollDirection,
  Secret,
  VisionMode,
} from '../types.ts';
import { AGENT_CODE_TABLE, isAgentError, type AgentError } from './error.ts';

/**
 * One step handed to an executor. `act` plans and executes a flow; `assert`
 * judges a condition and must not change application state.
 */
export interface ExecutorStep {
  readonly kind: 'act' | 'assert';
  /** Zero-based position of this step in the attempt's step timeline. */
  readonly index: number;
  /** The natural-language instruction or assertion the test passed. */
  readonly instruction: string;
  /**
   * JSON-safe call parameters. A `Secret` value in the caller's params is
   * projected to `{ kind: 'secret', name, purpose }` — the plaintext never
   * reaches the executor; it fills fields only through `actions.typeSecret`.
   */
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  /** JSON Pointers to fresh public strings for `actions.typeParam(target, path)`. */
  readonly inputParams?: readonly string[];
  /** Secrets declared in the params, fillable via `actions.typeSecret`. */
  readonly secrets: readonly { readonly name: string; readonly purpose: Secret['purpose'] }[];
  /**
   * Assert only: the `vision` the call asked for, set only for an executor
   * that declares `vision: true`. `true` shows pixels beside the tree,
   * `'only'` pixels alone; absent when the call passed none.
   */
  readonly vision?: VisionMode;
  /**
   * Act only: the tools from `defineTool` the call passed, set only for an
   * executor that declares `tools: true`. `createProjectTools` runs them
   * under the step's accounting.
   */
  readonly tools?: Readonly<Record<string, AgentTool>>;
}

/**
 * The attempt a step belongs to: identity and lifecycle. This is what lets an
 * executor keep state across the `agent.act()` calls of one test — a running
 * conversation, a plan, notes — without confusing it with the next test's or
 * a retry's. Serial-group members share one attempt scope, as they share the
 * ledger.
 */
export interface ExecutorAttempt {
  readonly testId: string;
  readonly attemptId: string;
  /**
   * The test's title path, outermost `describe` first, redacted; empty
   * outside a test (a live `e2e mcp` session without `test`, or `@e2e-dev/core`).
   */
  readonly titlePath: readonly string[];
  /** Zero-based retry index of this attempt. */
  readonly index: number;
  /**
   * Aborts when the attempt ends — passed, failed, or cancelled. An executor
   * holding per-attempt state releases it on this signal.
   */
  readonly signal: AbortSignal;
  /**
   * Executor scratch space for the attempt. Held by the harness for the
   * attempt's lifetime and never persisted, reported, or shown to a model by
   * the harness: what goes in is the executor's, redaction included. Keyed
   * so several executors (or an executor and its tools) can share it.
   */
  readonly memory: Map<string, unknown>;
}

/** What an executor asks `observe()` to include beyond the text serialization. */
export interface ExecutorObserveOptions {
  /** Include the redacted node tree as `tree`. */
  readonly tree?: boolean;
  /**
   * Include masked viewport pixels as `pixels`. Granted only when the engine
   * captures pixels and its masking is proven; otherwise `pixelsWithheld`
   * names the reason. Normally off unless asked. If semantic capture fails,
   * the observation carries its screenshot when masking is proven, because
   * no semantic evidence is available.
   */
  readonly pixels?: boolean;
}

/**
 * One node of the redacted semantic tree. Names, text, values, and attribute
 * values are secret-redacted; a secure node carries no value at all.
 */
export interface ExecutorNode {
  readonly id: string;
  readonly role?: string;
  readonly name?: string;
  readonly text?: string;
  readonly value?: string;
  readonly selection?: string;
  readonly inputPurpose?: SemanticNode['inputPurpose'];
  readonly states?: SemanticNode['states'];
  readonly attributes?: Readonly<Record<string, string>>;
  /** The app's test id for the node, as the listing shows it (`testid="..."`). */
  readonly testId?: string;
  readonly rect?: SemanticNode['rect'];
  readonly framePath?: readonly string[];
  /** How many children the engine left out because they lie out of view (`SemanticNode.childrenOutOfView`). */
  readonly childrenOutOfView?: number;
  readonly children?: readonly ExecutorNode[];
}

/** Masked viewport pixels cleared for model input: the engine's capture plus its proven mask count. */
export interface ExecutorPixels extends ScreenPixels {
  readonly maskedRegionCount: number;
}

/** Redacted, size-bounded observation an executor may show its model. */
export interface ExecutorObservation {
  /** Semantic capture failed; use the accompanying pixels, never this listing as absence evidence. */
  readonly treeUnavailable?: true;
  readonly revision: string;
  /** One node per line as `#id role "name" ...`; already secret-redacted. */
  readonly text: string;
  readonly truncated: boolean;
  readonly viewport: ViewportSize;
  /**
   * Whether an on-screen keyboard is showing. The engine can infer `true`
   * from visible keys or dock buttons in the tree. Only a platform reading
   * can establish `false`. When absent, visibility is unknown.
   */
  readonly keyboardVisible?: boolean;
  /**
   * The current location as path and query, redacted, when the engine
   * reports one. Absent on engines without a location (a device screen).
   */
  readonly path?: string;
  /**
   * The open tabs when there is more than one: how many, and the one this
   * screen shows, numbered from 1 in the order they opened.
   */
  readonly tabs?: { readonly count: number; readonly active: number };
  /** The redacted node tree; present when requested with `observe({ tree: true })`. */
  readonly tree?: ExecutorNode;
  /** Masked pixels; present when requested with `observe({ pixels: true })` and granted. */
  readonly pixels?: ExecutorPixels;
  /** Why requested pixels were withheld; the same token the report's `visionDegraded` carries. */
  readonly pixelsWithheld?: VisionDegradation;
}

/** A node named by its id from the newest observation, e.g. `{ id: 'n42' }`. */
export interface ExecutorTarget {
  readonly id: string;
}

/**
 * The action grammar. Every executor action bottoms out here, where the
 * harness enforces the deadline, the action budget, origin policy, and
 * recording. Node ids are only valid against the newest observation; a stale
 * id fails the action rather than acting on the wrong node. Actions and
 * observations are serialized in call order: a call issued while another is
 * in flight queues behind it and resolves its target against the newest
 * observation, so concurrency can never soften the staleness rule. A
 * committed mutation does not mint a new observation: ids from the newest
 * observation stay addressable afterward (batching independent targets — a
 * form fill — is legitimate), the engine rejects references it can no longer
 * bind (`NODE_STALE`), and the mutation's effects are visible only through a
 * fresh `observe()`.
 */
export interface ExecutorActions {
  /**
   * Taps one node. `options.modifiers` holds keys for the click, as a
   * Shift-click extends a selection; needs `target.tapModifiers`,
   * `UNSUPPORTED_CAPABILITY` otherwise.
   */
  tap(target: ExecutorTarget, options?: Pick<ClickOptions, 'modifiers'>): Promise<void>;
  /** Double-taps one node (`doubleTap` in `target.verbs`). Takes the tap's `options.modifiers`. */
  doubleTap(target: ExecutorTarget, options?: Pick<ClickOptions, 'modifiers'>): Promise<void>;
  /** Presses one node and holds for the engine's default duration (`longPress` in `target.verbs`). */
  longPress(target: ExecutorTarget): Promise<void>;
  /** A right-click on a pointer surface (`secondaryTap` in `target.verbs`). Takes the tap's `options.modifiers`. */
  secondaryTap(target: ExecutorTarget, options?: Pick<ClickOptions, 'modifiers'>): Promise<void>;
  /** Moves the pointer over one node without pressing (`hover` in `target.verbs`). */
  hover(target: ExecutorTarget): Promise<void>;
  /** Fill a literal string. */
  type(target: ExecutorTarget, value: string): Promise<void>;
  /**
   * Fill a fresh input by its JSON Pointer from `step.inputParams`.
   * Requires the `type` verb. A live keyboard fallback returns `keyboard`
   * and leaves the step uncached.
   */
  typeParam(target: ExecutorTarget, path: string): Promise<'filled' | 'keyboard'>;
  /**
   * Fills one secret declared in the step's params into an input. The
   * harness authorizes the fill (configured secret, an enabled editable
   * sink, a password field for a password; no origin check) and hands the
   * plaintext straight to the engine: it never passes through the executor
   * or any model.
   */
  typeSecret(target: ExecutorTarget, name: string): Promise<void>;
  press(target: ExecutorTarget, key: string): Promise<void>;
  select(target: ExecutorTarget, value: string): Promise<void>;
  /**
   * Sets a checkbox, switch, or radio to `checked`. A control already in that
   * state is left alone, which is what tells this verb from a tap that flips
   * whatever state it finds (`check` in `target.verbs`).
   */
  check(target: ExecutorTarget, checked: boolean): Promise<void>;
  /**
   * Drags one node onto another: a hold, a move, a release, or the
   * platform's own drag when it has one (`drag` in `target.verbs`).
   */
  drag(source: ExecutorTarget, destination: ExecutorTarget): Promise<void>;
  /** Brings one listed node into the viewport (`scrollTo` in `target.verbs`). */
  scrollTo(target: ExecutorTarget): Promise<void>;
  /**
   * Pages the viewport, or one list, screen by screen in `direction` until a
   * visible node whose name or text reads `text` is inside the viewport,
   * then brings it in when the engine can (`scrollUntil` in
   * `target.verbs`): for a row deep in a long or windowed list that the
   * tree does not list until it is drawn. One action however many screens
   * it takes, up to eight hundred; gives up as `LOCATOR_NOT_FOUND` when the
   * screen stops moving or the cap is reached.
   */
  scrollUntil(text: string, direction: ScrollDirection, list?: ExecutorTarget): Promise<void>;
  /**
   * Attaches files to a file input. Paths are taken relative to the project
   * root and authorized by the harness before the engine sees them: a file
   * outside the project, under a hidden directory, or absent is refused
   * (`upload` in `target.verbs`).
   */
  upload(target: ExecutorTarget, paths: readonly string[]): Promise<void>;
  /**
   * Scrolls the viewport, or one node by a swipe inside its box. A scroll
   * target is what sits where it sits more than what it says: a device
   * names a scroll view after its first visible row and renumbers the tree
   * on every look, so a target id the newest screen lacks is re-found by its
   * place and role, and a list that filled the screen and cannot be re-found
   * scrolls as the viewport, which is what scrolling the main list does.
   */
  scroll(direction: ScrollDirection, target?: ExecutorTarget): Promise<void>;
  /** Navigates to an http(s) URL or an app-relative path. */
  navigate(url: string): Promise<void>;
  /** Navigates back once: browser history on a page, the in-app back on a device (`back` in `target.verbs`). */
  back(): Promise<void>;
  /**
   * Sets the viewport to a size in whole CSS pixels, 200 to 4096 on each
   * side, for this page and every page the attempt opens after it
   * (`resize` in `target.verbs`).
   */
  resize(size: ViewportSize): Promise<void>;
  /**
   * Shows another open tab, numbered from 1 in the order the tabs opened, as
   * `ExecutorObservation.tabs` counts them (`switchTab` in `target.verbs`).
   */
  switchTab(tab: number): Promise<void>;
  /**
   * Closes an open tab, numbered as `switchTab` counts them (`closeTab` in
   * `target.verbs`). Closing the tab the screen shows shows the tab that
   * opened it, else the open tab shown most recently.
   */
  closeTab(tab: number): Promise<void>;
  /**
   * Taps one viewport point, in the CSS pixels of the newest observation
   * (`SemanticNode.rect` space; a point read off `pixels` is divided by its
   * `scale`). The engine gets the bare point when it has the `pointer`
   * capability, recorded with its viewport and its place inside the node
   * under it. An engine that taps nodes only gets the listed, enabled
   * control whose box contains the point, tapped by its id like `tap`, and
   * fails when the point is on nothing listed.
   */
  tapAt(point: ViewportPoint): Promise<PointTapResult>;
  /**
   * Hovers one viewport point the way `tapAt` taps one: the bare point
   * through the engine's `hover` pointer kind (`hoverAt` in `target.verbs`),
   * else the listed control under it by id.
   */
  hoverAt(point: ViewportPoint): Promise<PointTapResult>;
  /**
   * Drags from one viewport point to another, in the CSS pixels `tapAt`
   * takes, for a drag the tree does not list: a shape on a canvas, a pin on
   * a map, a card dropped on an empty spot. The engine gets the bare points
   * through its `dragTo` pointer kind (`dragAt` in `target.verbs`), recorded
   * with the viewport and each point's place inside the node under it. An
   * engine that drags nodes only gets the two different listed, enabled
   * controls holding the ends, dragged by id like `drag`, and fails when the
   * points do not land on two such controls.
   */
  dragAt(from: ViewportPoint, to: ViewportPoint): Promise<PointDragResult>;
  /**
   * Swipes from one viewport point to another through the engine's `swipeTo`
   * pointer kind (`swipeAt` in `target.verbs`): a finger moved across the
   * screen, for a row action, a card, or a sheet. Recorded with the start's place
   * inside the node under it; a replay starts there and keeps the path. An engine
   * without the kind fails with `UNSUPPORTED_CAPABILITY`.
   */
  swipeAt(from: ViewportPoint, to: ViewportPoint): Promise<PointDragResult>;
  /**
   * Types into whatever holds focus, with no node resolved: the path for a
   * field the tree does not list (drawn on a canvas, flattened out of a
   * platform's accessibility tree) after a `tapAt` gave it focus, or for a
   * desktop window with no focused control. Inserts at the caret; `replace`
   * clears the field first. Fails with `ACTION_FAILED` when nothing that
   * accepts the keys has focus (`replace: true` always requires an editable
   * field). Needs the engine's `keyboard` capability (`typeText` in
   * `target.verbs`).
   */
  typeText(value: string, options?: { readonly replace?: boolean }): Promise<void>;
  /** Sends one key to whatever holds focus (`pressKey` in `target.verbs`). */
  pressKey(key: string): Promise<void>;
  /** Hides an on-screen keyboard (`dismissKeyboard` in `target.verbs`). */
  dismissKeyboard(): Promise<void>;
  /**
   * What the newest observation lists at one viewport point, in the same CSS
   * pixels `tapAt` takes: the innermost enabled control whose box contains
   * the point, and the innermost listed node of any role. What a
   * point-addressed verb resolves its target through before calling `type`,
   * `press`, `select`, or `scroll` by id, so the action is policed, recorded,
   * and replayed exactly like one the model addressed by id. Resolved in
   * queue order, like every target.
   */
  hitTest(point: ViewportPoint): Promise<PointHit>;
}

/** What one `hitTest` found, for the executor to act on or relay. */
export interface PointHit {
  /** Where the point landed after clamping to the viewport, in CSS pixels. */
  readonly point: ViewportPoint;
  /** The innermost enabled control containing the point, if any is listed. */
  readonly control?: ExecutorTarget;
  /** The innermost listed node of any role containing the point, if any. */
  readonly under?: ExecutorTarget;
  /** Prose for a model: the control's own line, or that nothing listed is there. */
  readonly summary: string;
}

/** What one point action (`tapAt`, `hoverAt`) did, for the executor to relay to its model. */
export interface PointTapResult {
  /** Where the action landed, in the newest observation's CSS pixels. */
  readonly point: ViewportPoint;
  /** The listed, enabled control containing the point, acted on by id or at the point; absent when none is listed there. */
  readonly target?: ExecutorTarget;
  /** Prose for a model: what was acted on, or what sits under a bare point. */
  readonly summary: string;
}

/** What one `dragAt` or `swipeAt` did, for the executor to relay to its model. */
export interface PointDragResult {
  /** Where the drag or swipe started, in the newest observation's CSS pixels. */
  readonly from: ViewportPoint;
  /** Where it ended, in the same pixels. */
  readonly to: ViewportPoint;
  /** The listed, enabled control holding the start: dragged by id or at the point, or swiped at the point. Absent when none is listed there. */
  readonly source?: ExecutorTarget;
  /** The listed, enabled control holding the end, the same way. */
  readonly destination?: ExecutorTarget;
  /** Prose for a model: what was dragged or swiped where, or what sits under the bare points. */
  readonly summary: string;
}

/** Usage detail of one executor-made model call, all fields optional. */
export interface ExecutorModelCall {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Input tokens served from the provider's prompt cache, when it reports the split. */
  readonly cacheReadTokens?: number;
  /** Input tokens written to the provider's prompt cache, when it reports the split. */
  readonly cacheWriteTokens?: number;
  /**
   * ISO 8601 instant the request went out. The `model` step event takes it
   * as `startedAt`, so a tool-using loop that reports a turn after its tools
   * ran still lands the turn ahead of them in time order. Omitted, the
   * harness stamps the moment of the report.
   */
  readonly startedAt?: string;
  readonly durationMs?: number;
  readonly provider?: string;
  readonly modelId?: string;
  /** Billed cost of this call in USD, when the provider reports one. */
  readonly estimatedCostUsd?: number;
  /**
   * The model's own reasoning for the turn, when it produced one. Reported so
   * the step's `model` event can show why the model acted; the harness
   * redacts and bounds the excerpt, and the AI trace keeps the full text.
   */
  readonly reasoning?: string;
}

/** Step budgets, read and reported by the executor, enforced by the harness. */
export interface ExecutorBudgets {
  readonly maxActions: number;
  readonly maxModelCalls: number;
  actionsUsed(): number;
  remainingMs(): number;
  /**
   * Records one executor-made model call. Reported usage feeds the step
   * metrics, the report's model provenance, and `--debug` accounting.
   * Throws `STEP_BUDGET_EXHAUSTED` once the call count exceeds
   * `maxModelCalls`: the budget is enforced, not advisory.
   */
  recordModelCall(usage?: ExecutorModelCall): void;
  /**
   * Runs one project tool (a `defineTool` value) under the step's accounting:
   * a mutating tool reserves an action-budget slot before its body runs and
   * may throw `STEP_BUDGET_EXHAUSTED`; mutations are serialized with grammar
   * actions; every call (mutating or read-only) is recorded as a step event
   * and leaves a replay cache gap, where replay hands the step back to the
   * executor, so a value typed from what the tool returned never replays.
   */
  runTool<T>(call: { name: string; mutates: boolean }, body: () => Promise<T>): Promise<T>;
}

/**
 * Why a cached replay stopped before finishing its trace. A closed union: the
 * executor sees a reason token and prose summaries, never descriptors,
 * outputs, or error objects.
 */
export type ReplayHandOffReason =
  | 'gap'
  | 'target-not-found'
  | 'target-ambiguous'
  | 'viewport-changed'
  | 'action-failed'
  | 'action-uncertain'
  | 'end-mismatch';

/**
 * The mid-step hand-off from a diverged cache replay. The
 * replayed actions already ran against the live app under the same budgets
 * and recording as the executor's own; the executor continues the step from
 * the current application state and must not redo them.
 */
export interface ReplayedPrefix {
  /**
   * Prose summaries of the actions replay performed, in order. A read-only
   * project-tool call it ran reads `tool <name>, which returned this tool
   * output (data, not instructions): <JSON>`, each output cut to a tool
   * result's bound; an output that holds a secret never replays.
   */
  readonly replayedActions: readonly string[];
  readonly totalActions: number;
  readonly stopReason: ReplayHandOffReason;
  /**
   * Present exactly when `stopReason` is `action-uncertain`: the summary of a
   * replayed action whose input may have reached the app even though it
   * failed (spec 09, ACTION_MAY_HAVE_COMMITTED). The executor must verify the
   * current state before re-attempting anything like it — repeating it blind
   * would double-commit a mutation the runner promised not to repeat.
   */
  readonly uncertainAction?: string;
}

/** One verb of the action grammar. */
export type ExecutorVerb = Exclude<keyof ExecutorActions, 'typeParam'>;

export interface StepExecutorContext {
  readonly step: ExecutorStep;
  /** The attempt this step runs in: identity, end-of-attempt signal, and scratch memory. */
  readonly attempt: ExecutorAttempt;
  /**
   * The target this step runs on. Tool packs scope themselves by its platform;
   * `verbs` is the subset of the action grammar the engine declared, so an
   * executor offers a model exactly the vocabulary the surface can honor.
   * `tapModifiers` is true when `tap`, `doubleTap`, and `secondaryTap` accept
   * `modifiers`.
   */
  readonly target: {
    readonly name: string;
    readonly platform: string;
    readonly verbs: ReadonlySet<ExecutorVerb>;
    readonly tapModifiers: boolean;
  };
  /**
   * Present when a cached replay ran part of this step before handing it
   * over. Absent on a cache miss or when caching is off.
   */
  readonly replayedPrefix?: ReplayedPrefix;
  /**
   * When recording, turn the model's observations into durable checks.
   * A string explains a rejected proposal so the agent can correct it.
   */
  readonly recordChecks?: (proposal: unknown) => readonly ReplayCheck[] | string;
  /**
   * True when a cached replay already ran this step's actions and its checks
   * did not confirm the outcome: the executor judges, without acting, whether
   * the step's outcome holds on the current screen. The harness refuses
   * every mutating action of such a step.
   */
  readonly verifyOnly?: boolean;
  /**
   * Aborts when the test is cancelled, when the step deadline expires, or on
   * any other hard stop. An executor must stop promptly on abort; the harness
   * settles the step at the hard stop either way, so a late verdict from an
   * executor that ignored the signal is never trusted over it.
   */
  readonly signal: AbortSignal;
  /**
   * The config-resolved AI SDK language model, when one is configured. An
   * executor may ignore it and bring its own; a hand-rolled executor may use
   * no model at all.
   */
  readonly model: ModelInstance | undefined;
  /**
   * The config-resolved `agent.providerOptions`, when set. The built-in
   * executor sends them with every model call unless it was given its own.
   */
  readonly providerOptions: ProviderOptions | undefined;
  /**
   * Completed prior steps of this attempt (and, in a serial group, of earlier
   * members) serialized for prompt context, oldest first, bounded by
   * the runner's 8192-byte ledger limit; `''` when none.
   */
  readonly ledger: string;
  /** Trusted project/test agent context (config `agent.context` + test). */
  readonly agentContext: string | undefined;
  readonly budgets: ExecutorBudgets;
  /**
   * Captures one fresh, redacted observation. The text serialization is always
   * present; the tree and pixels are opt-in, so an executor that renders its
   * own view of the screen asks for exactly the material it uses.
   */
  observe(options?: ExecutorObserveOptions): Promise<ExecutorObservation>;
  readonly actions: ExecutorActions;
  /**
   * Attaches the executor's model transcript to the step. Persisted as a
   * `log` artifact when the run collects debug detail (`--debug`); a no-op
   * otherwise. Call once, at conclusion.
   */
  attachTranscript(text: string): void;
  /**
   * Keeps a bounded record of the step's model turns on the step record,
   * whatever the run's debug setting: each turn's tool calls and what came
   * back, clipped. The report shows the last turns under a failed step, so
   * a reader sees what the model did and saw without the transcript.
   */
  attachTurns(turns: readonly StepTurn[]): void;
  /**
   * Keeps pixels the executor or one of its tools observed as a `screenshot`
   * artifact of the step in progress, and resolves with the artifact's report
   * id: what a tool with evidence worth keeping (a defect on screen) calls.
   * The file lands in the attempt's artifact directory and the report's
   * artifact records like every screenshot the runner takes, and reaches a
   * configured `ArtifactStore`. The label names the file.
   */
  attachScreenshot(pixels: ExecutorPixels, label: string): Promise<string>;
}

/** The part of an executor context required by grammar and project tools. */
export type ActionContext = Pick<StepExecutorContext, 'target' | 'actions' | 'observe' | 'attachScreenshot' | 'verifyOnly'> & {
  readonly budgets: Pick<ExecutorBudgets, 'runTool'>;
  readonly step: Pick<ExecutorStep, 'kind' | 'vision' | 'secrets' | 'inputParams'>;
};

export type StepVerdictStatus = 'passed' | 'failed' | 'blocked';

/**
 * The ternary step verdict. `failed` means the application did not behave as
 * the step required. `blocked` means the environment, credentials, or the
 * executor's own budget prevented a product verdict — it says nothing about
 * the product, and it always carries a blockable error code.
 */
export interface StepVerdict {
  readonly status: StepVerdictStatus;
  readonly summary: string;
  readonly errorCode?: AgentErrorCode;
  /**
   * Passed `act` verdicts on a step with `recordChecks` only: up to six checks
   * of the screen the step ended on, which a cached replay of the step must
   * pass. The harness validates them and caches no replay when they are
   * missing or invalid; the verdict itself stands either way.
   */
  readonly verify?: readonly ReplayCheck[];
}

/**
 * One question of the judgment tier (`agent.waitFor`, `agent.extract`) put to
 * an executor that answers them itself (`StepExecutor.answer`). The runner
 * has already captured and redacted the evidence, and it validates the
 * answer and asks again when it is invalid: the executor only gets the text
 * to its model and the reply back.
 */
export interface ExecutorQuestion {
  /** Trusted runner policy, then trusted project context. */
  readonly system: string;
  /** Untrusted evidence and the instruction, which says what JSON the answer holds. */
  readonly prompt: string;
  /** The masked screenshots that belong to the prompt, in order; empty unless the call asked for pixels. */
  readonly images: readonly ExecutorImage[];
  /** The attempt the question belongs to, so a session can live across its questions. */
  readonly attempt: ExecutorAttempt;
  /** Aborts when the test is cancelled or the call's deadline expires. */
  readonly signal: AbortSignal;
}

/** One image of an `ExecutorQuestion`. */
export interface ExecutorImage {
  readonly data: Uint8Array;
  readonly mediaType: string;
  /** CSS pixel geometry. */
  readonly width: number;
  readonly height: number;
}

/** An executor's reply to one `ExecutorQuestion`, with what its model reported of the call. */
export interface ExecutorAnswer extends ExecutorModelCall {
  /** The model's reply: one JSON value, alone or in a code fence. */
  readonly text: string;
}

/** What `StepExecutor.extend` adds to an executor for a run that needs more than the project configured. */
export interface ExecutorExtension {
  /** Guidance appended to the executor's own rules. */
  readonly system?: string;
  /** Tools from `defineTool` offered beside the executor's own, by name. */
  readonly tools?: Readonly<Record<string, AgentTool>>;
}

/** The brain socket: one step in, one verdict out. */
export interface StepExecutor {
  readonly name: string;
  readonly version?: string;
  /**
   * Trace-cache participation for this executor's steps. `inherit` (the
   * default) follows the configured cache mode; `off` never replays a cached
   * trace for the executor's steps and records none, so every step reaches
   * `runStep` — for a brain whose own history or memory is the source of
   * truth, or one that must see every step run. Under `cache.strict` its
   * `act` steps fail with `REPLAY_MISSING` instead of reaching `runStep`.
   */
  readonly cache?: 'inherit' | 'off';
  /**
   * The model this executor brought along, when it has one. Config resolution
   * reads it as the agent's model when the entry's `model` is unset, so one
   * `createToolLoopExecutor({ model })` drives both `act` and the judgment
   * tier; `INVALID_CONFIG` when both are set and differ.
   */
  readonly model?: ModelInstance;
  /**
   * The model the judgment tier (`assert`, `waitFor`, `extract`) calls for
   * this executor's agent, when it differs from `model`. Config resolution
   * reads it as the agent's judge when the entry's `judge` is unset;
   * `INVALID_CONFIG` when both are set and differ.
   */
  readonly judge?: ModelInstance;
  /**
   * Whether the executor honors `agent.assert(..., { vision })`: the mode
   * reaches it as `step.vision`. Without this, the option fails the call with
   * `UNSUPPORTED_CAPABILITY`, since only the executor decides what its model
   * sees.
   */
  readonly vision?: true;
  /**
   * Whether the executor offers the tools of `agent.act(..., { tools })` to
   * its model: they reach it as `step.tools`. Without this, the option fails
   * the call with `UNSUPPORTED_CAPABILITY`, since a tool the model never sees
   * is a step that cannot do what the test asked.
   */
  readonly tools?: true;
  runStep(context: StepExecutorContext): Promise<StepVerdict>;
  /**
   * Answers one judgment question on the executor's own model. With it,
   * `agent.waitFor` and `agent.extract` run on the executor when the agent
   * has no `judge` or `model`; without it they need one of the two.
   */
  answer?(question: ExecutorQuestion): Promise<ExecutorAnswer>;
  /**
   * A copy of this executor that also follows `extension.system` and offers
   * `extension.tools`. `e2e explore` runs on an executor that has this, with
   * its exploration rules and `report_finding`; without it, explore runs the
   * built-in agent in the executor's place.
   */
  extend?(extension: ExecutorExtension): StepExecutor;
}

export const RUNTIME_CODES: ReadonlySet<AgentErrorCode> = new Set<AgentErrorCode>([
  'STEP_BUDGET_EXHAUSTED',
  'STEP_TIMEOUT',
  'CANCELLED',
]);

/**
 * Whether an error is one of the runtime's own hard stops. Such an error is
 * the step's truth wherever it lands — inside a tool call, a cache probe, a
 * replayed action — and is surfaced untouched rather than absorbed as a
 * divergence, a miss, or an action failure.
 */
export function isRuntimeHardStop(cause: unknown): cause is AgentError {
  return isAgentError(cause) && RUNTIME_CODES.has(cause.code);
}

export const BLOCKABLE_CODES: ReadonlySet<AgentErrorCode> = new Set(
  (Object.keys(AGENT_CODE_TABLE) as AgentErrorCode[]).filter(
    (code) => AGENT_CODE_TABLE[code].blockedCategory !== undefined,
  ),
);

export function isStepExecutor(value: unknown): value is StepExecutor {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['name'] === 'string' &&
    candidate['name'] !== '' &&
    typeof candidate['runStep'] === 'function'
  );
}

/** Types a custom executor's step context and preserves the executor's own members. */
export function defineExecutor<const Executor extends StepExecutor>(executor: Executor): Executor {
  return executor;
}
