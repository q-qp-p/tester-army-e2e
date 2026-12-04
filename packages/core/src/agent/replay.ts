/**
 * Zero-turn trace replay.
 *
 * Replays one recorded trace through the same action grammar the executor
 * uses — every replayed action runs under the step's deadline, action budget,
 * origin policy, secret authorization, and recording. No model is called.
 *
 * Adaptive, never fatal: any reason the trace cannot finish — a gap, a target
 * that moved, an action the live app rejected — ends the replayed prefix and
 * hands the step to the executor mid-step. Runtime hard stops (budget,
 * timeout, cancellation) rethrow untouched; they are the step's truth, not a
 * divergence.
 */

import { isRelocatableDescriptor, MAIN_LIST_SHARE, matchedTierRank, relocateDescriptor, relocationGroupCounter, type RelocationFailure, type RelocationResult } from '../cache/relocate.ts';
import {
  isNodeAction,
  isTapActionName,
  type ActionTrace,
  type DerivedReason,
  type RecordedAction,
  type TracePointEnd,
  type TraceTargetDescriptor,
  type TraceViewport,
} from '../cache/trace.ts';
import type { SemanticNode, ViewportPoint } from '../engine/surface.ts';
import type { RedactedNode } from './observation.ts';
import { hasCause } from '../internal/errors.ts';
import { clampToViewport, containsPoint, type Box } from '../internal/geometry.ts';
import { sleep } from '../internal/time.ts';
import type { ScrollDirection } from '../types.ts';
import {
  isRuntimeHardStop,
  type ExecutorActions,
  type ExecutorTarget,
  type ReplayHandOffReason,
} from './executor.ts';
import { SETTLE_AFTER, type SettleMode } from './settle-policy.ts';

/** Backoff between looks at the screen while it settles. */
const RETRY_DELAYS_MS = [100, 300, 600, 1_000, 3_000] as const;

/** Ceiling on one poll's total wait, inside whatever the deadline allows. */
const RETRY_TIMEOUT_MS = 15_000;

/** The nodes of one observation, keyed by their per-observation ids. */
export type ObservedNodes = ReadonlyMap<string, RedactedNode>;

/** One capture's location and viewport, with nodes only when semantic evidence is available. */
export type ObservedScreen = {
  readonly viewport: TraceViewport;
  /**
   * Where the capture was, as the cache compares it (`appLocation`): on the
   * app's own origin its path, query, and fragment; elsewhere the whole
   * location; a device's screen title as it is.
   */
  readonly path?: string;
} & (
  | { readonly kind: 'semantic'; readonly nodes: ObservedNodes }
  | { readonly kind: 'pixels' }
);

/** The only capture variant that can establish trace targets or anchors. */
export type SemanticScreen = Extract<ObservedScreen, { kind: 'semantic' }>;

/** What the replay engine needs from the dispatch, and nothing more. */
export interface ReplayHost {
  /** False once any capture in this step loses semantic evidence. */
  readonly traceEligible: boolean;
  /**
   * One capture, settled as far as `mode` asks: the dispatch's own, so a
   * replayed action never lands on a screen still reacting to the previous
   * one, and the pacing can never drift from the executor-facing observe.
   */
  observe(mode: SettleMode): Promise<ObservedScreen>;
  /** The step's policed action grammar; targets are fresh-observation ids. */
  readonly actions: ExecutorActions;
  readonly signal: AbortSignal;
  remainingMs(): number;
}

export interface ReplayOutcome {
  /** True when every recorded action executed; the step self-finalizes. */
  readonly completed: boolean;
  readonly executed: number;
  readonly total: number;
  /** Prose summaries of the executed actions, for the hand-off notice. */
  readonly summaries: readonly string[];
  /** Present exactly when `completed` is false. */
  readonly stopReason?: ReplayHandOffReason;
  /** The action whose commit state is unknown, on `action-uncertain` only. */
  readonly uncertainAction?: string;
  /** On a `gap` at a typed value: the rule that made the value this run's data. */
  readonly derived?: DerivedReason;
  /** The recorded action the replay stopped at, one-based, and what went wrong there when more than the reason says. */
  readonly stoppedAt?: ReplayStop;
}

/** Where a replay that did not complete stopped; see `ReplayOutcome.stoppedAt`. */
export interface ReplayStop {
  readonly index: number;
  readonly summary: string;
  readonly why?: string;
}

/** The list a recorded scroll moved, and the share of the viewport it covered. */
interface ScrolledList {
  readonly descriptor: TraceTargetDescriptor;
  readonly spans?: number;
}

/**
 * One recorded action bound to its grammar call. Built where the action's
 * variant is narrowed, so execution needs no casts and no non-null
 * assertions: a targeted plan cannot exist without its descriptor.
 */
type PlannedCall =
  | { readonly kind: 'gap'; readonly derived?: DerivedReason }
  | {
      readonly kind: 'targeted';
      readonly descriptor: TraceTargetDescriptor;
      readonly invoke: (target: ExecutorTarget) => Promise<void>;
    }
  | { readonly kind: 'free'; readonly invoke: () => Promise<void> }
  /**
   * A scroll, folded from its repeats, each replayed with a settled look
   * between them as the live loop took. A scrolled list is re-found before
   * every repeat, because a device renumbers its tree on each look and names
   * a scroll view after its first visible row. A list that filled the screen
   * when recorded (`spans`) and cannot be re-found scrolls as the viewport,
   * which is what scrolling the main list does, for that repeat and every
   * later one; a smaller region hands off.
   * Without a list, the viewport itself is scrolled.
   */
  | {
      readonly kind: 'scroll';
      readonly direction: ScrollDirection;
      readonly times: number;
      readonly list?: ScrolledList;
    }
  /** A drag whose two nodes are re-found on one screen before the drag joins them. */
  | { readonly kind: 'drag'; readonly source: TraceTargetDescriptor; readonly destination: TraceTargetDescriptor }
  /** A list paged until a text showed: on the re-found list, on the viewport for a lost list that filled the screen, else a hand-off. */
  | { readonly kind: 'scrollUntil'; readonly text: string; readonly direction: ScrollDirection; readonly list?: ScrolledList }
  /** A bare point, placed the way `placePoint` places one, then acted on through its point verb. */
  | { readonly kind: 'point'; readonly end: PointEnd; readonly viewport: TraceViewport; readonly invoke: PointInvoke }
  /** A swipe between two bare points: the start placed the way `placePoint` places one, the end moved with it. */
  | { readonly kind: 'pointSwipe'; readonly from: PointEnd; readonly to: ViewportPoint; readonly viewport: TraceViewport }
  /** A drag between two bare points, each end placed the way `placePoint` places one. */
  | { readonly kind: 'pointDrag'; readonly from: PointEnd; readonly to: PointEnd; readonly viewport: TraceViewport };

/** The point verb a recorded bare point replays through: `tapAt` or `hoverAt`. */
type PointInvoke = (point: ViewportPoint) => Promise<unknown>;

/**
 * One recorded bare point: the point itself, and the re-findable node whose
 * box held it, with the point's place in that box. Among look-alikes of the
 * node, the one the point lies in on a viewport of the recorded size is it,
 * and when several nested ones hold it the point itself is acted on. The
 * bare point is never acted on once its node is gone.
 */
interface PointEnd {
  readonly point: ViewportPoint;
  readonly within?: { readonly descriptor: TraceTargetDescriptor; readonly fx: number; readonly fy: number };
}

/** A recorded point and the node it sat in, when a replay can re-find that node; a container recorded before anonymous ones were left out cannot be. */
function pointEnd({ point, within }: TracePointEnd): PointEnd {
  return within === undefined || !isRelocatableDescriptor(within.target)
    ? { point }
    : { point, within: { descriptor: within.target, fx: within.fx, fy: within.fy } };
}

function planCall(action: RecordedAction, actions: ExecutorActions): PlannedCall {
  if (isNodeAction(action)) {
    const { name, modifiers } = action;
    return {
      kind: 'targeted',
      descriptor: action.target,
      invoke: (t) => (isTapActionName(name) && modifiers !== undefined ? actions[name](t, { modifiers }) : actions[name](t)),
    };
  }
  switch (action.name) {
    case 'tool':
      return { kind: 'gap', ...(action.derived === undefined ? {} : { derived: action.derived }) };
    case 'check':
      return { kind: 'targeted', descriptor: action.target, invoke: (t) => actions.check(t, action.checked) };
    case 'upload':
      return { kind: 'targeted', descriptor: action.target, invoke: (t) => actions.upload(t, action.paths) };
    case 'drag':
      return { kind: 'drag', source: action.target, destination: action.destination };
    case 'back':
      return { kind: 'free', invoke: () => actions.back() };
    case 'resize':
      return { kind: 'free', invoke: () => actions.resize(action.size) };
    case 'switchTab':
      return { kind: 'free', invoke: () => actions.switchTab(action.tab + 1) };
    case 'closeTab':
      return { kind: 'free', invoke: () => actions.closeTab(action.tab + 1) };
    case 'type':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.type(t, action.value),
      };
    case 'typeSecret':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.typeSecret(t, action.secret),
      };
    case 'press':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.press(t, action.key),
      };
    case 'select':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.select(t, action.value),
      };
    case 'scroll':
      return {
        kind: 'scroll',
        direction: action.direction,
        times: action.times ?? 1,
        ...(action.target === undefined
          ? {}
          : { list: { descriptor: action.target, ...(action.spans === undefined ? {} : { spans: action.spans }) } }),
      };
    case 'scrollUntil':
      return {
        kind: 'scrollUntil',
        text: action.text,
        direction: action.direction,
        ...(action.target === undefined
          ? {}
          : { list: { descriptor: action.target, ...(action.spans === undefined ? {} : { spans: action.spans }) } }),
      };
    case 'navigate':
      return { kind: 'free', invoke: () => actions.navigate(action.url) };
    case 'typeText':
      return { kind: 'free', invoke: () => actions.typeText(action.value, { replace: action.replace }) };
    case 'pressKey':
      return { kind: 'free', invoke: () => actions.pressKey(action.key) };
    case 'dismissKeyboard':
      return { kind: 'free', invoke: () => actions.dismissKeyboard() };
    case 'tapAt':
    case 'hoverAt':
      return {
        kind: 'point',
        end: pointEnd(action),
        viewport: action.viewport,
        invoke: (point) => actions[action.name](point),
      };
    case 'swipeAt':
      return { kind: 'pointSwipe', from: pointEnd(action.from), to: action.to.point, viewport: action.viewport };
    case 'dragAt':
      return {
        kind: 'pointDrag',
        from: pointEnd(action.from),
        to: pointEnd(action.to),
        viewport: action.viewport,
      };
  }
}

export interface ReplayOptions {
  /**
   * The step's settled start capture. The first action's look reads it
   * instead of capturing again: nothing has happened since it was taken.
   */
  readonly initial?: SemanticScreen;
  /**
   * Asked before a free action (a navigate, typed text, a key) that follows
   * another action; true takes the look a targeted action would have taken.
   * A free action reads no screen, so without it the screen the previous
   * action left goes unseen.
   */
  readonly looksBeforeFree?: () => boolean;
}

/** Replays one trace until it completes or diverges. */
export async function replayTrace(
  host: ReplayHost,
  trace: ActionTrace,
  options: ReplayOptions = {},
): Promise<ReplayOutcome> {
  const summaries: string[] = [];
  const total = trace.actions.length;
  let current: ReplayStop | undefined;
  const stop = (stopReason: ReplayHandOffReason, partial?: string, why?: string): ReplayOutcome => {
    const stoppedAt = current === undefined ? undefined : { ...current, ...(why === undefined ? {} : { why }) };
    if (partial !== undefined) summaries.push(partial);
    return { completed: false, executed: summaries.length, total, summaries, stopReason, ...(stoppedAt === undefined ? {} : { stoppedAt }) };
  };

  let previous: RecordedAction | undefined;
  for (const [position, action] of trace.actions.entries()) {
    current = { index: position + 1, summary: action.summary };
    if (!host.traceEligible) return stop('action-failed');
    const planned = planCall(action, host.actions);
    if (planned.kind === 'gap') {
      return { ...stop('gap'), ...(planned.derived === undefined ? {} : { derived: planned.derived }) };
    }
    // The look before this action: the start capture serves the first one;
    // after that, the previous action's settle policy says how far a fresh
    // capture settles.
    const look: Look =
      previous === undefined
        ? options.initial === undefined
          ? HELD_STILL
          : { kind: 'in-hand', screen: options.initial }
        : { kind: 'capture', settle: SETTLE_AFTER[previous.name].look };
    // Repeats of a folded scroll done before it failed moved the screen: the
    // hand-off counts them as executed, so the executor is not told the
    // screen is untouched.
    let repeated = 0;
    const partial = (): string | undefined =>
      repeated === 0 || planned.kind !== 'scroll' ? undefined : `${action.summary} (${String(repeated)} of ${String(planned.times)} repeats)`;
    try {
      switch (planned.kind) {
        case 'targeted': {
          const relocated = await relocate(host, planned.descriptor, look);
          if (relocated.kind === 'failed') return stop(relocated.failure);
          await planned.invoke({ id: relocated.id });
          break;
        }
        case 'free':
          if (previous !== undefined && options.looksBeforeFree?.() === true) await firstLook(host, look);
          await planned.invoke();
          break;
        case 'scroll': {
          // A scroll on a list is paced by the relocation before each repeat.
          // A viewport scroll relocates nothing, so each later repeat takes a
          // settled look of its own, as the live loop did between them. A
          // list judged lost scrolls as the viewport from then on, instead of
          // waiting out the relocation backoff again on every repeat.
          let list = planned.list;
          for (let index = 0; index < planned.times; index += 1) {
            if (list === undefined) {
              if (index > 0) await host.observe('held-still');
              await host.actions.scroll(planned.direction);
            } else {
              const scrolled = await scrollOnce(host, planned.direction, list, index === 0 ? look : HELD_STILL);
              if (scrolled.kind === 'failed') return stop(scrolled.failure, partial());
              if (scrolled.kind === 'viewport') list = undefined;
            }
            repeated += 1;
          }
          break;
        }
        case 'scrollUntil': {
          if (planned.list === undefined) {
            await host.actions.scrollUntil(planned.text, planned.direction);
            break;
          }
          const relocated = await relocate(host, planned.list.descriptor, look);
          if (relocated.kind === 'found') await host.actions.scrollUntil(planned.text, planned.direction, { id: relocated.id });
          else if ((planned.list.spans ?? 0) >= MAIN_LIST_SHARE) await host.actions.scrollUntil(planned.text, planned.direction);
          else return stop(relocated.failure);
          break;
        }
        case 'drag': {
          const ends = await relocateEnds(host, planned.source, planned.destination, look);
          const [from, to] = ends?.ends ?? [];
          if (from?.kind !== 'found' || to?.kind !== 'found') return stop(endsFailure(ends));
          await host.actions.drag({ id: from.id }, { id: to.id });
          break;
        }
        case 'point': {
          const placed = await placePoint(host, planned.end, planned.viewport, look);
          if (placed.kind === 'failed') return stop(placed.failure, undefined, placed.why);
          await planned.invoke(placed.point);
          break;
        }
        case 'pointDrag': {
          const placed = await placePoints(host, planned.from, planned.to, planned.viewport, look);
          if (placed.kind === 'failed') return stop(placed.failure, undefined, placed.why);
          await host.actions.dragAt(placed.from, placed.to);
          break;
        }
        case 'pointSwipe': {
          // A swipe is its start and its path: the end moves by as much as the start did, wherever it lands.
          const placed = await placePoint(host, planned.from, planned.viewport, look);
          if (placed.kind === 'failed') return stop(placed.failure, undefined, placed.why);
          const start = planned.from.point;
          await host.actions.swipeAt(placed.point, { x: planned.to.x + placed.point.x - start.x, y: planned.to.y + placed.point.y - start.y });
          break;
        }
      }
    } catch (cause) {
      if (isReplayFatal(cause, host.signal)) throw cause;
      if (isUncertainCommit(cause)) {
        // Input may have reached the app (spec 09): the hand-off must name
        // the uncertain action so the executor verifies before re-acting —
        // the runner never repeats an unknown-commit operation itself.
        return { ...stop('action-uncertain', partial()), uncertainAction: action.summary };
      }
      return stop('action-failed', partial(), firstLine(cause));
    }
    summaries.push(action.summary);
    previous = action;
  }
  return { completed: true, executed: summaries.length, total, summaries };
}

/**
 * Waits for a trace's recorded end state on the live screen: `holds` (the
 * recorded delta, `cache/anchors.ts`) must be true of one look, or the
 * replay must not pass on its own. Waits on the same settling backoff
 * relocation uses, because the recording run's final look came seconds of
 * model latency after its last action and a replay's comes right away: a
 * save still in flight is a wait, not a divergence. A surface that cannot be
 * observed at all is a mismatch too — the executor gets the step and judges
 * the live state; only runtime hard stops propagate.
 */
export async function verifyEndState(
  host: ReplayHost,
  holds: (screen: SemanticScreen) => boolean,
  options: { readonly waitMs?: number; readonly initial?: SemanticScreen } = {},
): Promise<boolean> {
  const startedMs = Date.now();
  try {
    const present = await pollSettled(host, (screen) =>
      holds(screen) ? true : undefined,
      options.initial === undefined ? HELD_STILL : { kind: 'in-hand', screen: options.initial },
    );
    if (present === true) return true;
    // The settling backoff covers a slow re-render; the recorded run may have
    // waited far longer than that for its effect — a report that takes half a
    // minute — and so does the replay, up to what the recording needed, while
    // the step clock leaves room for a hand-off to act.
    const deadline = startedMs + Math.min(options.waitMs ?? 0, Math.max(0, host.remainingMs() - END_WAIT_RESERVE_MS));
    while (Date.now() < deadline && !host.signal.aborted) {
      await sleep(Math.min(END_WAIT_POLL_MS, deadline - Date.now()), host.signal);
      const screen = await host.observe('raw');
      if (screen.kind === 'pixels' || !host.traceEligible) return false;
      if (holds(screen)) return true;
    }
    return false;
  } catch (cause) {
    if (isReplayFatal(cause, host.signal)) throw cause;
    return false;
  }
}

/** Poll cadence while a replay waits for the recorded end state beyond the settling backoff. */
const END_WAIT_POLL_MS = 1_000;
/** Step clock kept back from that wait, so a hand-off still has room to act. */
const END_WAIT_RESERVE_MS = 20_000;

/**
 * Relocates one descriptor against the settling screen, looking again while
 * `retryable` says the failure may pass. A caller that needs more of the
 * node than its id says so in `usable` (a point needs a place in the node's
 * box, `placePoint`): a node listed before it is usable is still loading.
 */
async function relocate(
  host: ReplayHost,
  descriptor: TraceTargetDescriptor,
  look: Look,
  usable: (found: Found) => boolean = () => true,
): Promise<Relocated> {
  let last: Relocated = { kind: 'failed', failure: 'target-not-found' };
  let refused = false;
  let waitingForBox = false;
  let held: number | undefined;
  const settled = await pollSettled(host, (screen): Relocated | undefined => {
    const rank = matchedTierRank(descriptor, screen.nodes);
    const result = heldToTier(relocateDescriptor(descriptor, screen.nodes), held, rank);
    held = strongerTier(held, rank);
    if (result.kind === 'failed') {
      // Keep the refusal while looking for the recorded test id. Later looks
      // can show more twins or none, and neither justifies a fallback.
      refused ||= result.failure === 'target-ambiguous' && result.twinLeft === true;
      // A new look-alike cannot stand in for the unique control we saw without
      // a usable box. A twin refusal is no such look-alike: the recorded test
      // id is gone from this look and may come back.
      if (waitingForBox && !refused && result.failure === 'target-ambiguous') {
        last = result;
        return descriptor.position === undefined ? last : undefined;
      }
      const failed = refused && result.failure === 'target-ambiguous' ? { ...result, twinLeft: true as const } : result;
      if (failed.failure === 'target-ambiguous') last = { ...failed, screen };
      else if (!refused) last = failed;
      return retryable(failed, descriptor) ? undefined : last;
    }
    const node = screen.nodes.get(result.id);
    const found = node === undefined ? undefined : { ...result, node, screen };
    if (found !== undefined && usable(found)) return found;
    waitingForBox ||= found !== undefined;
    // The look-alikes of an earlier look no longer stand for a node this one found.
    if (!refused) last = { kind: 'failed', failure: 'target-not-found' };
    return undefined;
  }, look);
  return settled ?? last;
}

/**
 * Both ends of a drag as one look found them, and whether an end refused as
 * a twin is still not found on it. An endpoint refused because its group lost
 * a control leaves its slot empty.
 */
interface Ends {
  readonly screen: SemanticScreen;
  readonly ends: readonly [Relocated | undefined, Relocated | undefined];
  readonly refused: boolean;
}

/**
 * Re-finds a drag's two ends on one screen, so the drag joins ids, or
 * points in boxes, from the same look at the app: an engine that renumbers
 * its tree per observation, or a box that moves while the other end loads,
 * would otherwise hand the drag one end from one screen and the other from
 * the next. An end with no descriptor (a bare point) needs no finding. Waits
 * like `relocate` does, judging the source first as main did, so a source
 * still loading is waited for whatever the destination shows. Each end keeps
 * its twin refusal on later looks, as `relocate` does.
 *
 * A drag between points passes `places`, which says whether an end's point
 * has a place in what a look found of it (`placeWithin`). An end listed
 * before its point can be placed (mounted hidden, with no box yet, or
 * outside the viewport) is still loading, whichever look it turns up on,
 * and is waited for like one that is not listed. An endpoint its point picks
 * out of look-alikes, or that is found alone, can wait for the other end.
 *
 * Nothing tells two same-named controls apart across looks: an engine may
 * renumber its nodes, so the guard (`pointGroupGuard`) works by counts, as the
 * `twinLeft` refusal does. An end found alone stops the drag once a look-alike
 * is listed beside it, shown or not, since the newcomer may sit under the
 * recorded point; it may leave and come back meanwhile, as a unique control
 * may on a single look. A group the point picks from stops the drag when it
 * gains or loses a visible candidate, or when the end is re-found where its
 * point cannot be placed: a control that joins may be the one under the
 * point, and one that leaves may have been the end. So it stops on purpose
 * when a look-alike mounts anywhere on screen, and when a twin stays listed
 * but goes hidden. It cannot see a source and a twin that swap places at the
 * same count; the recorded point then picks the twin, as it does among
 * look-alikes on a single look (`placeWithin`).
 * Returns the last look judged; nothing when no look could be read.
 */
async function relocateEnds(
  host: ReplayHost,
  source: TraceTargetDescriptor | undefined,
  destination: TraceTargetDescriptor | undefined,
  look: Look,
  places?: { readonly source: (relocated: Relocated) => boolean; readonly destination: (relocated: Relocated) => boolean },
): Promise<Ends | undefined> {
  const refused = new Set<TraceTargetDescriptor>();
  let latest: Ends | undefined;
  const guardSource = pointGroupGuard(source, places?.source);
  const guardDestination = pointGroupGuard(destination, places?.destination);
  const waitingForBox = new Set<TraceTargetDescriptor>();
  const held = new Map<TraceTargetDescriptor, number>();
  const judge = (descriptor: TraceTargetDescriptor, screen: SemanticScreen): { readonly relocated: Relocated; readonly wait: boolean } => {
    const rank = matchedTierRank(descriptor, screen.nodes);
    const result = heldToTier(relocateDescriptor(descriptor, screen.nodes), held.get(descriptor), rank);
    const strongest = strongerTier(held.get(descriptor), rank);
    if (strongest !== undefined) held.set(descriptor, strongest);
    if (result.kind === 'found') {
      const node = screen.nodes.get(result.id);
      if (node === undefined) return { relocated: { kind: 'failed', failure: 'target-not-found' }, wait: true };
      return { relocated: { ...result, node, screen }, wait: false };
    }
    if (result.failure === 'target-ambiguous' && result.twinLeft === true) refused.add(descriptor);
    // A twin refusal keeps looking for the recorded test id, also for an end found without a usable box.
    if (result.failure === 'target-ambiguous' && !refused.has(descriptor) && waitingForBox.has(descriptor)) {
      return { relocated: result, wait: descriptor.position !== undefined };
    }
    const marked = refused.has(descriptor) && result.failure === 'target-ambiguous' ? { ...result, twinLeft: true as const } : result;
    return { relocated: marked.failure === 'target-ambiguous' ? { ...marked, screen } : marked, wait: retryable(marked, descriptor) };
  };
  const unplaced = (judged: ReturnType<typeof judge> | undefined, placed: ((relocated: Relocated) => boolean) | undefined) =>
    placed !== undefined && judged?.relocated.kind === 'found' && !placed(judged.relocated);
  const settled = await pollSettled<Ends>(host, (screen) => {
    const listedSource = source === undefined ? undefined : judge(source, screen);
    const listedDestination = destination === undefined ? undefined : judge(destination, screen);
    const from = unplaced(listedSource, places?.source) ? STILL_LOADING : listedSource;
    const to = unplaced(listedDestination, places?.destination) ? STILL_LOADING : listedDestination;
    if (source !== undefined && from === STILL_LOADING) waitingForBox.add(source);
    if (destination !== undefined && to === STILL_LOADING) waitingForBox.add(destination);
    // A drop target found without a usable box that now has a look-alike, with no recorded position to pick between them.
    const destinationLostIdentity = destination !== undefined && destination.position === undefined
      && waitingForBox.has(destination) && !refused.has(destination)
      && to?.relocated.kind === 'failed' && to.relocated.failure === 'target-ambiguous';
    // A listed source still loading does not hold the drag past a drop target no wait can settle, as an unlisted one does.
    const destinationUnsettled = from === STILL_LOADING && to !== undefined && !to.wait
      && to.relocated.kind === 'failed' && places?.destination(to.relocated) !== true;
    const waitingForDestination = from?.relocated.kind === 'failed' && to?.wait === true
      && places?.source(from.relocated) === true && !places.destination(to.relocated);
    const wait = from?.relocated.kind === 'failed' ? from.wait || waitingForDestination : to?.wait === true;
    if (destinationLostIdentity || destinationUnsettled
      || guardSource(screen, from?.relocated, from === STILL_LOADING, wait)
      || guardDestination(screen, to?.relocated, to === STILL_LOADING, wait)) {
      return { screen, ends: [undefined, undefined], refused: true };
    }
    const unresolved = (descriptor: TraceTargetDescriptor | undefined, judged: typeof from) =>
      descriptor !== undefined && refused.has(descriptor) && judged?.relocated.kind === 'failed';
    latest = { screen, ends: [from?.relocated, to?.relocated], refused: unresolved(source, from) || unresolved(destination, to) };
    return wait ? undefined : latest;
  }, look);
  return settled ?? latest;
}

/**
 * Once a point distinguishes twins, a later look must still contain the group
 * it picked from, no larger and no smaller. An end found alone must stay
 * alone: it may leave and come back while the other end loads, as a unique
 * control does on a single look, but a look-alike listed beside it may be the
 * one under the recorded point.
 */
function pointGroupGuard(descriptor: TraceTargetDescriptor | undefined, places: ((relocated: Relocated) => boolean) | undefined) {
  let countGroup: ReturnType<typeof relocationGroupCounter>;
  let previousCount = 0;
  let startedAlone = false;
  return (screen: SemanticScreen, end: Relocated | undefined, unplaced: boolean, waiting: boolean): boolean => {
    const placeable = (node: RedactedNode | undefined): boolean => {
      const box = visibleBox(node);
      if (box === undefined) return false;
      // The first whole pixel inside the box must still be available in this viewport.
      const first = { x: Math.ceil(box.x), y: Math.ceil(box.y) };
      return containsPoint(box, clampToViewport(first, screen.viewport));
    };
    if (countGroup === undefined) {
      const picked = end?.kind === 'found' || (end?.kind === 'failed' && end.failure === 'target-ambiguous');
      if (!waiting || descriptor === undefined || descriptor.position !== undefined || !picked || !places?.(end)) return false;
      countGroup = relocationGroupCounter(descriptor, screen.nodes);
      if (countGroup === undefined) return false;
      startedAlone = end?.kind === 'found';
      previousCount = countGroup(screen.nodes, placeable);
      return false;
    }
    // Any look-alike listed beside it, shown or not, may have taken its place; a twin refusal keeps looking for the recorded test id.
    if (startedAlone) return end?.kind === 'failed' && end.failure === 'target-ambiguous' && end.twinLeft !== true;
    const count = countGroup(screen.nodes, placeable);
    const lost = unplaced || count !== previousCount;
    previousCount = count;
    return lost;
  };
}

/** An end a look lists but cannot place a point in yet: not found on this look, and worth another. */
const STILL_LOADING = { relocated: { kind: 'failed', failure: 'target-not-found' }, wait: true } as const;

/**
 * Holds a waiting end to the strongest tier any look matched it on
 * (`matchedTierRank`), found or among several: a test id a look showed holds
 * the wait to it, even when an earlier look matched by name only. Matches on
 * a weaker tier (the same name without the recorded test id) are controls a
 * look told apart from it, one or several, so they are refused like twins of
 * the recorded node: the wait keeps looking for the end and hands off at its
 * cap. A match on the held tier or a stronger one passes as it is.
 */
function heldToTier(result: RelocationResult, held: number | undefined, rank: number | undefined): RelocationResult {
  if (held === undefined || rank === undefined || rank <= held) return result;
  if (result.kind === 'found') return { kind: 'failed', failure: 'target-ambiguous', candidates: [result.id], twinLeft: true };
  return result.failure === 'target-ambiguous' ? { ...result, twinLeft: true } : result;
}

/** The stronger of a held tier rank and this look's, lower being stricter. */
function strongerTier(held: number | undefined, rank: number | undefined): number | undefined {
  if (rank === undefined) return held;
  return held === undefined ? rank : Math.min(held, rank);
}

/** Why a drag's ends could not both be found: a twin refusal while its end is still missing, else the first end that failed. */
function endsFailure(ends: Ends | undefined): RelocationFailure {
  if (ends?.refused === true) return 'target-ambiguous';
  const failed = ends?.ends.find((end) => end?.kind === 'failed');
  return failed?.kind === 'failed' ? failed.failure : 'target-not-found';
}

/**
 * Whether a failed relocation is worth another look. A missing target is: the
 * screen may still be settling. So is ambiguity for a descriptor that recorded
 * its position among twins: a form still rendering shows fewer of them than
 * the recording counted, and the count catches up. So is a named match
 * refused as a twin of the recorded node (`twinLeft`): the recorded test id
 * may come back, or the count catch up, as for two of three. A count that
 * catches up picks by order, so a twin that rendered ahead of the recorded
 * node takes its place; that is the price of not failing a form that renders
 * in steps. Other ambiguity never is: two matching nodes will not become one
 * by waiting, and acting on either would be a guess.
 */
function retryable(result: Extract<RelocationResult, { kind: 'failed' }>, descriptor: TraceTargetDescriptor): boolean {
  if (result.failure === 'target-not-found') return true;
  return result.twinLeft === true || descriptor.position !== undefined;
}

/** A relocation with the node it found and the screen that lists it. */
type Found = Extract<RelocationResult, { kind: 'found' }> & { readonly node: RedactedNode; readonly screen: SemanticScreen };

/**
 * A relocation with the node it found, or with the screen its look-alikes are
 * on, for a replay that needs boxes. An ambiguous result leaves `screen` out
 * on purpose when a unique control seen without a usable box gains a
 * look-alike (`relocate`, `relocateEnds`): with no screen, `placeWithin` lets
 * the recorded point pick none of them.
 */
type Relocated =
  | Found
  | Extract<RelocationResult, { failure: 'target-not-found' }>
  | (Extract<RelocationResult, { failure: 'target-ambiguous' }> & { readonly screen?: SemanticScreen });

/**
 * Where one recorded bare point lands on the live screen: inside its
 * re-found node's live box when it sat in one, else as recorded once the
 * viewport is the recorded size. A failure names the hand-off.
 */
async function placePoint(
  host: ReplayHost,
  end: PointEnd,
  viewport: TraceViewport,
  look: Look,
): Promise<
  | { readonly kind: 'placed'; readonly point: ViewportPoint }
  | { readonly kind: 'failed'; readonly failure: ReplayHandOffReason; readonly why?: string }
> {
  if (end.within === undefined) {
    const screen = await firstLook(host, look);
    if (screen.kind === 'pixels') return { kind: 'failed', failure: 'action-failed' };
    if (screen.viewport.width !== viewport.width || screen.viewport.height !== viewport.height) {
      return {
        kind: 'failed',
        failure: 'viewport-changed',
        why: `recorded at ${viewport.width}x${viewport.height}, the screen is ${screen.viewport.width}x${screen.viewport.height}`,
      };
    }
    return { kind: 'placed', point: end.point };
  }
  const planned = { ...end.within, point: end.point, viewport };
  const relocated = await relocate(host, end.within.descriptor, look, (found) => placeWithin(found, planned) !== undefined);
  const at = placeWithin(relocated, planned);
  if (at === undefined) return { kind: 'failed', failure: relocated.kind === 'failed' ? relocated.failure : 'target-not-found' };
  return { kind: 'placed', point: at };
}

/**
 * Where both recorded points of a bare-point drag land, placed on one look
 * (`relocateEnds`), so a box that moved while the other end loaded is read
 * where it is now. A failure names the hand-off.
 */
async function placePoints(
  host: ReplayHost,
  from: PointEnd,
  to: PointEnd,
  viewport: TraceViewport,
  look: Look,
): Promise<
  | { readonly kind: 'placed'; readonly from: ViewportPoint; readonly to: ViewportPoint }
  | { readonly kind: 'failed'; readonly failure: ReplayHandOffReason; readonly why?: string }
> {
  const place = (end: PointEnd, relocated: Relocated | undefined): ViewportPoint | undefined =>
    end.within === undefined || relocated === undefined ? undefined : placeWithin(relocated, { ...end.within, point: end.point, viewport });
  const ends = await relocateEnds(host, from.within?.descriptor, to.within?.descriptor, look, {
    source: (relocated) => place(from, relocated) !== undefined,
    destination: (relocated) => place(to, relocated) !== undefined,
  });
  if (ends === undefined) return { kind: 'failed', failure: from.within === undefined ? 'action-failed' : 'target-not-found' };
  const { width, height } = ends.screen.viewport;
  const points: ViewportPoint[] = [];
  for (const [index, end] of [from, to].entries()) {
    if (end.within === undefined) {
      if (width !== viewport.width || height !== viewport.height) {
        return { kind: 'failed', failure: 'viewport-changed', why: `recorded at ${viewport.width}x${viewport.height}, the screen is ${width}x${height}` };
      }
      points.push(end.point);
      continue;
    }
    const relocated = ends.ends[index];
    const at = place(end, relocated);
    if (at === undefined) return { kind: 'failed', failure: ends.refused ? 'target-ambiguous' : relocated?.kind === 'failed' ? relocated.failure : 'target-not-found' };
    points.push(at);
  }
  const [start, finish] = points;
  return start === undefined || finish === undefined ? { kind: 'failed', failure: 'action-failed' } : { kind: 'placed', from: start, to: finish };
}

/**
 * Where a recorded point lands on the live screen: its place inside the
 * re-found node's visible box, or among the visible look-alikes inside the
 * one that contains the recorded point on a viewport of the recorded size.
 * Only a visible box holds a point, as the hit test that recorded it
 * (`hitTest`) skipped hidden nodes. The point verbs keep a point inside the
 * viewport (`clampToViewport`), so a box holds a point only where the kept
 * point still lies in it: a node wholly outside the viewport would be acted
 * on at the viewport's edge. Undefined when the node is gone, hidden, has
 * no box or lies outside the viewport, or the point settles nothing:
 * tapping the bare point could press whatever now sits there.
 */
function placeWithin(
  relocated: Relocated,
  planned: { readonly fx: number; readonly fy: number; readonly point: ViewportPoint; readonly viewport: TraceViewport },
): ViewportPoint | undefined {
  const inside = (box: Box, live: TraceViewport): ViewportPoint | undefined => {
    const at = { x: box.x + planned.fx * box.width, y: box.y + planned.fy * box.height };
    const kept = clampToViewport(at, live);
    return containsPoint(box, kept) ? at : undefined;
  };
  if (relocated.kind === 'found') {
    const box = visibleBox(relocated.node);
    return box === undefined ? undefined : inside(box, relocated.screen.viewport);
  }
  // A named match refused as a twin of the recorded node is no choice to
  // settle: the point may sit on the twin.
  if (relocated.failure !== 'target-ambiguous' || relocated.twinLeft === true || relocated.screen === undefined) return undefined;
  const { viewport, nodes } = relocated.screen;
  if (viewport.width !== planned.viewport.width || viewport.height !== planned.viewport.height) return undefined;
  const boxes = relocated.candidates.map((id) => visibleBox(nodes.get(id)));
  const containing = boxes.filter((box): box is Box => box !== undefined && containsPoint(box, planned.point));
  if (containing.length === 1) {
    const picked = containing[0]!;
    const at = inside(picked, viewport);
    if (at === undefined) return undefined;
    // The pixel sent must land in the picked look-alike alone. Another one
    // there may be drawn on top, even one whose box lies inside the picked
    // box: the tree carries no ancestry to call it a child. In an unchanged
    // layout the pixel is the recorded point, which lies in no other box.
    const kept = clampToViewport(at, viewport);
    // The picked box comes from this same list, so it is skipped whether or
    // not the box lookup copies a node's rect.
    const overlapped = boxes.some((box) => box !== undefined && box !== picked && containsPoint(box, kept));
    return overlapped ? undefined : at;
  }
  // Several look-alikes hold the point and nest: a host view and the view
  // inside it, a group inside a group, an anonymous container among its
  // kind. Whichever of them is the recorded node, the recorded point on a
  // viewport of the recorded size names the same pixel, and it is acted on
  // as a bare point would be. Siblings that merely overlap under the point
  // (two same-named controls stacked, and which one is on top may have
  // changed) stay ambiguous and hand off.
  return containing.length > 1 && nested(containing) ? planned.point : undefined;
}

/** Whether the boxes form one chain of containers, each holding the next smaller one, rather than siblings that overlap. */
function nested(boxes: readonly Box[]): boolean {
  const byArea = boxes.toSorted((a, b) => a.width * a.height - b.width * b.height);
  return byArea.every((box, index) => index === 0 || containsBox(box, byArea[index - 1]!));
}

function containsBox(outer: Box, inner: Box): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/** The box a recorded point can land in: the node's own, while the node shows. */
function visibleBox(node: RedactedNode | undefined): Box | undefined {
  return node?.states?.hidden === true ? undefined : usableBox(node?.rect);
}

function usableBox(rect: SemanticNode['rect']): Box | undefined {
  return rect === undefined || rect.width <= 0 || rect.height <= 0 ? undefined : rect;
}

/**
 * One repeat of a folded scroll on a list: on the re-found list, on the
 * viewport for a lost list that filled the screen, or the failure to hand
 * the step off on.
 */
async function scrollOnce(
  host: ReplayHost,
  direction: ScrollDirection,
  list: ScrolledList,
  look: Look,
): Promise<{ readonly kind: 'list' | 'viewport' } | { readonly kind: 'failed'; readonly failure: RelocationFailure }> {
  const relocated = await relocate(host, list.descriptor, look);
  if (relocated.kind === 'found') {
    await host.actions.scroll(direction, { id: relocated.id });
    return { kind: 'list' };
  }
  // A list refused as the twin of the recorded one is not lost: scrolling
  // the screen would scroll the twin.
  const twinLeft = relocated.failure === 'target-ambiguous' && relocated.twinLeft === true;
  if (twinLeft || (list.spans ?? 0) < MAIN_LIST_SHARE) return { kind: 'failed', failure: relocated.failure };
  await host.actions.scroll(direction);
  return { kind: 'viewport' };
}

/**
 * The screen a poll starts from: one already in hand, which nothing has
 * happened to since it was captured, or a fresh capture settled as far as
 * the previous action requires.
 */
type Look =
  | { readonly kind: 'in-hand'; readonly screen: SemanticScreen }
  | { readonly kind: 'capture'; readonly settle: SettleMode };

/** A fresh look that proves the screen holds still: the first look of a replay without a start capture, and the look after an action that moved the screen. */
const HELD_STILL: Look = { kind: 'capture', settle: 'held-still' };

function firstLook(host: ReplayHost, look: Look): Promise<ObservedScreen> {
  switch (look.kind) {
    case 'in-hand':
      return Promise.resolve(look.screen);
    case 'capture':
      return host.observe(look.settle);
  }
}

/**
 * Probes the first look, then re-probes fresh raw captures on a fixed
 * backoff until the probe answers or the wait runs out: a screen
 * mid-transition gets a few looks before replay gives the step up. The first
 * look settles as far as the previous action's policy asks, because replay
 * executes recorded actions far faster than the run that recorded them;
 * without that wait an action can land while the app is still reacting to
 * the previous one (a form mid-clear, a list mid-update) and commit
 * something the recorded run never did. A screen the caller already settled
 * (the step's start capture) is read as it is.
 */
async function pollSettled<T>(
  host: ReplayHost,
  probe: (screen: SemanticScreen) => T | undefined,
  look: Look,
): Promise<T | undefined> {
  const startedMs = Date.now();
  let screen = await firstLook(host, look);
  for (let attempt = 0; ; attempt += 1) {
    if (screen.kind === 'pixels' || !host.traceEligible) return undefined;
    const answer = probe(screen);
    if (answer !== undefined) return answer;
    // The backoff's last delay repeats until the wait runs out: the list
    // shapes the first looks, the timeout bounds them, as the docs promise.
    const delay = RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]!;
    if (Date.now() - startedMs + delay > RETRY_TIMEOUT_MS || host.remainingMs() <= delay) {
      return undefined;
    }
    await sleep(delay, host.signal);
    screen = await host.observe('raw');
  }
}

/** True when any error in the cause chain reports an unknown commit state. */
function isUncertainCommit(cause: unknown): boolean {
  return hasCause(cause, ({ code }) => code === 'ACTION_MAY_HAVE_COMMITTED');
}

/**
 * True for errors a replay must surface rather than absorb as divergence:
 * runtime hard stops and cancellation are the step's own accounting.
 */
function isReplayFatal(cause: unknown, signal: AbortSignal): boolean {
  return signal.aborted || isRuntimeHardStop(cause);
}

/** The first line of what a failed replayed action threw, for the report's cache detail. */
function firstLine(cause: unknown): string | undefined {
  const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined;
  const line = message?.split('\n')[0]?.trim();
  return line === undefined || line === '' ? undefined : line;
}
