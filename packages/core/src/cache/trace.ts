import type { ReplayCheck } from './checks.ts';
import type { KeyModifier } from '../engine/contract.ts';
import { timestamp } from '../internal/ids.ts';
import type { JsonValue, ScrollDirection } from '../types.ts';
import { bound } from '../internal/text.ts';
import type { RecordedModel } from './trace-fields.ts';

export type { RecordedModel } from './trace-fields.ts';

export const TRACE_SCHEMA_VERSION = 'trace-2';

export const MAX_TRACE_ACTIONS = 50;

export const MAX_TRACE_SUMMARY_CHARS = 300;
export const MAX_TRACE_DESCRIPTOR_CHARS = 300;

export const MAX_TRACE_INPUT_CHARS = 4_096;

export function targetLabel(target: Pick<TraceTargetDescriptor, 'role' | 'name' | 'text' | 'placeholder' | 'testId'>): string {
  const label = target.name ?? target.text ?? target.placeholder ?? target.testId ?? '';
  const role = target.role ?? 'node';
  return label === '' ? role : `${role} ${JSON.stringify(bound(label, 40))}`;
}

export function oneOf<T extends string>(values: readonly T[]): (value: unknown) => value is T {
  const set: ReadonlySet<unknown> = new Set(values);
  return (value): value is T => set.has(value);
}

export function each<T, U>(items: readonly T[], read: (item: T) => U | undefined): U[] | undefined {
  const out: U[] = [];
  for (const item of items) {
    const value = read(item);
    if (value === undefined) return undefined;
    out.push(value);
  }
  return out;
}

/**
 * What a trace was recorded for, in the terms a person uses: the test, the
 * target, the digest of the instruction, and, on entries recorded since they
 * were added, the rest of what names the step within its test. None of it is
 * replay input — every one of these fields is already in the key, so a
 * mismatch is a miss before an entry is ever read — and none of it is trusted
 * as such. It exists so a file named after a digest can say which step it
 * belongs to, and so `cache.strict` can tell a step whose key changed under
 * its recording from a step that was never recorded.
 */
export interface TraceProvenance {
  readonly testId: string;
  readonly targetId: string;
  /** SHA-256 of the normalized instruction (`cache/identity.ts`). */
  readonly instructionDigest: string;
  /** SHA-256/JCS of the step's params as the key digests them, a placeholder for each fresh input. */
  readonly paramsDigest?: string;
  /** Zero-based occurrence of the step among its repeats in the attempt. */
  readonly callIndex?: number;
  /** Name of the configured agent the step ran with. */
  readonly agent?: string;
  /** The name of the context the step ran on, when it is one `launch()` made. */
  readonly actor?: string;
  /**
   * SHA-256 of the whole redacted test id, target id, and agent name, and
   * the context's name when the step has one, only
   * when one of them is longer than an entry keeps or ends like a cut.
   * Two steps whose stored text is the same
   * share the digest only when their names differ in a secret value alone.
   */
  readonly identityDigest?: string;
}

/** A target's place, in document order, among the controls its recorded fields also matched. */
export interface TracePosition {
  readonly index: number;
  readonly of: number;
}

export interface TraceTargetDescriptor {
  readonly role?: string;
  readonly name?: string;
  readonly text?: string;
  readonly testId?: string;
  readonly placeholder?: string;
  readonly selector?: string;
  readonly inputPurpose?: string;
  /** A veto on a control found by ID, never a fallback locator. */
  readonly actionLabel?: string;
  /** Require the app's exact message in a system dialog whose title varies across OS releases. */
  readonly alertText?: string;
  /** Key of the container the target sat in (a row's first cell); relocation requires the same. */
  readonly within?: string;
  /** A unique ancestor test ID scoping a repeated control. */
  readonly withinTestId?: string;
  /**
   * Set only when the other fields matched several controls on the recording
   * screen (one unlabeled "Set up" per card): which of them the target was.
   * A target only a minted test id identifies records it even alone.
   * Replay honors it only when the live screen shows exactly as many, so a
   * twin that appeared or vanished still diverges instead of guessing.
   */
  readonly position?: TracePosition;
  /**
   * Set only on a target recorded by its test id when its other fields
   * matched other controls too (one "Set up" per integration, each with its
   * own test id). Replay falls back to those fields once the test id is gone
   * (`descriptorTiers`); this tells it that a lone match there is as likely
   * a twin, so it diverges instead. A target recorded by a unique test id
   * before this field existed lacks it and is matched as it was.
   */
  readonly twinsWithoutTestId?: true;
  /**
   * Set when `position` or `twinsWithoutTestId` was counted on the look an
   * earlier action of the same step had already run from: one look, several
   * actions. That action may have removed or added a twin, so replay does
   * not stop on a lone match for this count and matches as it did before
   * the count was trusted.
   */
  readonly countedOnEarlierLook?: true;
}

interface ActionBase {
  /** Exact location observed after navigation within the step, before dispatch. */
  readonly onPath?: string;
  readonly alertDigest?: string;
  /** One-line prose summary — the only view a mid-step hand-off notice shows. */
  readonly summary: string;
}

/** The verbs that act on one node and carry no input: tap and its variants, hover, scroll into view. */
const NODE_ACTION_NAMES = ['tap', 'doubleTap', 'longPress', 'secondaryTap', 'hover', 'scrollTo'] as const;

export type NodeActionName = (typeof NODE_ACTION_NAMES)[number];

export const isNodeActionName = oneOf(NODE_ACTION_NAMES);

const TAP_ACTION_NAMES = ['tap', 'doubleTap', 'secondaryTap'] as const satisfies readonly NodeActionName[];

export const isTapActionName = oneOf(TAP_ACTION_NAMES);

export function isNodeAction<A extends { readonly name: string }>(action: A): action is Extract<A, { readonly name: NodeActionName }> {
  return isNodeActionName(action.name);
}

export interface NodeAction extends ActionBase {
  readonly name: NodeActionName;
  readonly target: TraceTargetDescriptor;
  /** Keys a tap-family action held for the click; replayed with the action. */
  readonly modifiers?: readonly KeyModifier[];
}

export interface TypeAction extends ActionBase {
  readonly name: 'type';
  readonly target: TraceTargetDescriptor;
  readonly value: string | { readonly param: string };
}

/** A secret fill, recorded by its stable name only — never the plaintext. */
export interface TypeSecretAction extends ActionBase {
  readonly name: 'typeSecret';
  readonly target: TraceTargetDescriptor;
  readonly secret: string;
}

export interface PressAction extends ActionBase {
  readonly name: 'press';
  readonly target: TraceTargetDescriptor;
  readonly key: string;
}

export interface SelectAction extends ActionBase {
  readonly name: 'select';
  readonly target: TraceTargetDescriptor;
  readonly value: string;
}

/** A checkbox, switch, or radio set to a state; replay sets the same state rather than flipping. */
export interface CheckAction extends ActionBase {
  readonly name: 'check';
  readonly target: TraceTargetDescriptor;
  readonly checked: boolean;
}

/**
 * Files attached to an input, by project-relative path. The paths are the
 * executor's own input, never screen text, and replay runs them through the
 * same project-root authorization the recording did.
 */
export interface UploadAction extends ActionBase {
  readonly name: 'upload';
  readonly target: TraceTargetDescriptor;
  readonly paths: readonly string[];
}

export const MAX_TRACE_UPLOAD_PATHS = 16;

/** A drag from one node onto another; both are re-found before replay drags. */
export interface DragAction extends ActionBase {
  readonly name: 'drag';
  readonly target: TraceTargetDescriptor;
  readonly destination: TraceTargetDescriptor;
}

export interface ScrollAction extends ActionBase {
  readonly name: 'scroll';
  readonly direction: ScrollDirection;
  readonly target?: TraceTargetDescriptor;
  /** Consecutive identical scrolls folded into one action; absent means one. */
  readonly times?: number;
  /**
   * The share of the viewport the target covered when recorded, 0 to 1. A
   * list that filled the screen (`MAIN_LIST_SHARE`) scrolls as the viewport
   * does when replay cannot re-find it; a smaller region never does.
   */
  readonly spans?: number;
}

/** A list paged until a node reading `text` showed; `target` is the list as last paged, absent for the viewport. */
export interface ScrollUntilAction extends ActionBase {
  readonly name: 'scrollUntil';
  readonly text: string;
  readonly direction: ScrollDirection;
  readonly target?: TraceTargetDescriptor;
  /** As `ScrollAction.spans`. */
  readonly spans?: number;
}

export interface NavigateAction extends ActionBase {
  readonly name: 'navigate';
  readonly url: string;
}

/** One step back in the history or the app, replayed as given. */
export interface BackAction extends ActionBase {
  readonly name: 'back';
}

/** The viewport set to a size, replayed as given. */
export interface ResizeAction extends ActionBase {
  readonly name: 'resize';
  readonly size: TraceViewport;
}

/** Another open tab shown, by its zero-based place in opening order, replayed as given. */
export interface SwitchTabAction extends ActionBase {
  readonly name: 'switchTab';
  readonly tab: number;
}

/** An open tab closed, by its zero-based place in opening order, replayed as given. */
export interface CloseTabAction extends ActionBase {
  readonly name: 'closeTab';
  readonly tab: number;
}

/** A viewport size in CSS pixels, the precondition of a replayed point. */
export interface TraceViewport {
  readonly width: number;
  readonly height: number;
}

/** The verbs that act on a bare viewport point. */
export type PointActionName = 'tapAt' | 'hoverAt';

/** The verbs that run from one bare viewport point to another: a drag that carries what it starts on, a swipe that only moves the finger. */
export type PointPathActionName = 'dragAt' | 'swipeAt';

/**
 * A tap or hover at a bare viewport point, the way a coordinate-driven tool
 * replays: the same point on the same-sized viewport. When a listed node
 * with a durable descriptor contained the point, the point's place inside
 * that node's box is kept too, and replay re-finds the node and acts at the
 * same place in its live box, so a layout shift moves the point with it.
 * The replay checks decide whether the action did what it did the first time.
 */
export interface PointAction extends ActionBase, TracePointEnd {
  readonly name: PointActionName;
  readonly viewport: TraceViewport;
}

/** A recorded point and, when a listed node with a durable descriptor contained it, its place inside that node's box. */
export interface TracePointEnd {
  readonly point: { readonly x: number; readonly y: number };
  readonly within?: {
    readonly target: TraceTargetDescriptor;
    /** The point's place inside the node's box, 0 at the left or top edge and 1 at the right or bottom. */
    readonly fx: number;
    readonly fy: number;
  };
}

/**
 * A drag or swipe from one bare viewport point to another. Each end of a drag
 * replays the way a point action's one point does. A swipe places its start
 * that way and keeps its path from there, so its end carries no node.
 */
export interface PointDragAction extends ActionBase {
  readonly name: PointPathActionName;
  readonly from: TracePointEnd;
  readonly to: TracePointEnd;
  readonly viewport: TraceViewport;
}

/**
 * Keyboard input to whatever held focus, replayed as given: the focus it
 * relies on is the effect of the recorded actions before it (a bare-point tap
 * on a drawn field), and the replay checks decide whether it landed.
 */
export interface TypeTextAction extends ActionBase {
  readonly name: 'typeText';
  readonly value: string;
  readonly replace: boolean;
}

export interface PressKeyAction extends ActionBase {
  readonly name: 'pressKey';
  readonly key: string;
}

export interface DismissKeyboardAction extends ActionBase {
  readonly name: 'dismissKeyboard';
}

/**
 * Why a typed value was this run's data rather than the flow's, by the rule
 * that flagged it (`agent/derived.ts`): read off a screenshot, the whole name
 * or text of a node, or a token with a digit shown as a word of its own.
 */
export type DerivedReason = 'pixels' | 'whole-node' | 'minted-token';

/**
 * A gap that ends any replay rather than silently skipping what the grammar
 * cannot reproduce: a project-tool call replay cannot run again (a mutating
 * one, one an executor ran through `runTool`, one that threw, or one whose
 * input or output could not be stored), or a fill whose value was this run's
 * data, which carries the rule that said so. The wire name stays `tool` for
 * both, as the entries already recorded spell it.
 */
export interface ToolGapAction extends ActionBase {
  readonly name: 'tool';
  readonly derived?: DerivedReason;
}

/**
 * One read-only project-tool call, which replay runs again with `input`. Its
 * output must digest to `outputDigest` again, or replay stops at the call.
 */
export interface CallToolAction extends ActionBase {
  readonly name: 'callTool';
  readonly tool: string;
  readonly input: JsonValue;
  readonly outputDigest: string;
}

export type RecordedAction =
  | NodeAction
  | TypeAction
  | TypeSecretAction
  | PressAction
  | SelectAction
  | CheckAction
  | UploadAction
  | DragAction
  | ScrollAction
  | ScrollUntilAction
  | NavigateAction
  | BackAction
  | ResizeAction
  | SwitchTabAction
  | CloseTabAction
  | PointAction
  | PointDragAction
  | TypeTextAction
  | PressKeyAction
  | DismissKeyboardAction
  | ToolGapAction
  | CallToolAction;

/** The file store keeps the human labels and one lookup digest for strict misses. */
export interface RecordingSource {
  readonly testId: string;
  readonly targetId: string;
  readonly actor?: string;
  readonly callIndex?: number;
  readonly callDigest: string | null;
}

export interface ActionTrace {
  /** A check-only assertion must see the same evidence the judge evaluated. */
  readonly assertionDigest?: string;
  readonly actions: readonly RecordedAction[];
  /** The executor for a live trace, or the step kind for a recording read from disk. */
  readonly executor: { readonly name: string; readonly version?: string };
  /** Which test, target, and instruction recorded it; absent on older entries. */
  readonly recordedFor?: TraceProvenance | RecordingSource;
  /** Configured model when recorded; absent on older or unattributed entries. */
  readonly recordedBy?: RecordedModel;
  /** The recorded run's verdict summary. */
  readonly summary: string;
  /**
   * Location when the step began, as the cache compares it (`appLocation`):
   * a path on the app's own origin, else the whole location. A precondition
   * unless the trace opens with navigate.
   */
  readonly startPath?: string;
  /**
   * Location when the step passed, spelled like `startPath`: the trace's
   * deterministic postcondition. A full replay self-finalizes only while
   * the live route still matches; a recorded flow whose destination changed
   * hands off instead of passing.
   */
  readonly endPath?: string;
  /** Checks that must all pass before a complete replay can finish. */
  readonly verify: readonly ReplayCheck[];
  /** Set when recording overflowed a cap; the trace documents, never replays. */
  readonly truncated?: boolean;
  /**
   * The parts of the key that are not the step itself, as they were when it
   * was recorded: provenance, never read by a replay. When a step's key no
   * longer finds this entry, comparing them with the run's says what changed
   * (an engine minor, the replay policy, the app's identity); absent on older
   * entries.
   */
  readonly keyedBy?: TraceKeyContext | string;
}

/**
 * Every part of a cache key outside the step's own identity (the runner, the
 * engine, the app, and the agent's context), in the order an entry records
 * them and a changed key names them. One list drives the type, the copy of a
 * key, the read of a stored one, and the comparison of two.
 */
export const KEY_CONTEXT_FIELDS = [
  'cacheSchema',
  'policyVersion',
  'project',
  'platform',
  'engineName',
  'appIdentity',
  'agentContextDigest',
] as const;

/** The parts of a cache key outside the step's own identity (`KEY_CONTEXT_FIELDS`). */
export type TraceKeyContext = {
  readonly [Field in (typeof KEY_CONTEXT_FIELDS)[number]]: string;
};

export interface TraceEntry {
  readonly schemaVersion: typeof TRACE_SCHEMA_VERSION;
  readonly createdAt: string;
  readonly payload: ActionTrace;
}

export function buildTraceEntry(payload: ActionTrace): TraceEntry {
  return { schemaVersion: TRACE_SCHEMA_VERSION, createdAt: timestamp(), payload };
}

export const DESCRIPTOR_FIELDS = [
  'role',
  'name',
  'text',
  'testId',
  'placeholder',
  'selector',
  'inputPurpose',
  'within',
  'withinTestId',
  'actionLabel',
  'alertText',
] as const;
