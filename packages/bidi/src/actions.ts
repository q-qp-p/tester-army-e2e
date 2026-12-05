/**
 * Actions: one function per kind, each waiting for its node as the kind
 * needs, then sending trusted input through the operation's budget, as
 * `@e2e-dev/electron`'s actions do (`packages/electron/src/actions.ts`). A
 * node action finds the point to act at and makes the gesture a point action
 * makes there. Page-side checks run in the node's own document; points are
 * moved into the tab's viewport through the frames between.
 */

import { statSync, type Stats } from 'node:fs';
import path from 'node:path';
import {
  EngineError,
  pollCondition,
  withTimeout,
  sleep,
  TestError,
  type Deadline,
  type LocatorAction,
  type Momentum,
  type OperationContext,
  type PointerAction,
  type ScrollDirection,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import type { Budget } from './budget.ts';
import { isGone, lostFocus, notActionable, stale, unsupported } from './errors.ts';
import { parseChord, type MouseButton } from './input.ts';
import type { NodeOps, Readiness } from './in-page/node-ops.ts';
import type { NodeHome, Tab } from './tab.ts';

/** How long a long press holds by default. */
const LONG_PRESS_MS = 800;
/** How long before its operation ends a held press is released: time for the release to reach the app. */
const RELEASE_MARGIN_MS = 100;
/** How long a paced drag (`swipeTo`) takes by default. */
const SWIPE_TO_MS = 300;
/** The time between two moves of a paced drag: one frame at 60 Hz. */
const FRAME_MS = 16;
/** The share of a box one wheel scroll covers, by momentum, as the web engine scrolls. */
const WHEEL_SHARE: Readonly<Record<Momentum, number>> = { none: 0.5, slow: 0.75, fast: 1.5 };

/** What every action reads beside its tab. */
export interface ActionContext {
  readonly projectRoot: string;
  /** Where another node of the attempt lives, for a drag's target. */
  home(ref: { readonly id: string }): NodeHome;
}

/** One node an action waits on: where it is, and the deadline the wait gives up at. */
interface WaitTarget {
  readonly home: NodeHome;
  readonly operation: OperationContext;
  readonly deadline: Deadline;
}

/** One action on one node: the node it waits on, and the budget its input goes through. */
interface Step extends WaitTarget {
  readonly context: ActionContext;
  readonly budget: Budget;
}

type ActionOf<K extends LocatorAction['kind']> = Extract<LocatorAction, { readonly kind: K }>;

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The checks `waitReady` runs: the `NodeOps` that answer `Readiness`. */
type ReadinessCheck = { [K in keyof NodeOps]: ReturnType<NodeOps[K]> extends Readiness ? K : never }[keyof NodeOps];

function op<K extends keyof NodeOps>(target: Pick<WaitTarget, 'home'>, name: K, ...args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
  return target.home.tab.op(target.home, name, ...args);
}

/** Performs a locator action on a node. */
export function performOnNode(context: ActionContext, home: NodeHome, action: LocatorAction, budget: Budget): Promise<void> {
  const step: Step = { context, home, operation: budget.operation, deadline: budget.waits, budget };
  const { tab } = home;
  switch (action.kind) {
    case 'tap':
    case 'doubleTap':
    case 'secondaryTap':
    case 'multiTap':
      return tap(step, action);
    case 'hover':
      return actionablePoint(step, false).then((point) => hover(budget, tab, point));
    case 'longPress':
      return actionablePoint(step, true).then((point) => longPress(budget, tab, point, action.durationMs));
    case 'focus':
      return focus(step);
    case 'blur':
      return waitReady(step, 'checkConnected').then(() => budget.send(() => op(step, 'blur')));
    case 'scrollIntoView':
      return scrollIntoView(step);
    case 'fill':
    case 'clear':
      return fill(step, action.kind === 'fill' ? action.value : '');
    case 'check':
    case 'uncheck':
      return setChecked(step, action.kind === 'check');
    case 'press':
      return press(step, action);
    case 'selectOption':
      return selectOption(step, action);
    case 'setInputFiles':
      return setInputFiles(step, action);
    case 'setInputFilePayloads':
      throw unsupported('setInputFilePayloads is not supported; pass file paths to setInputFiles');
    case 'dragTo':
      return dragTo(step, action);
    case 'swipe':
      return swipeNode(step, action);
    case 'scrollTo':
      return scrollTo(step, action);
  }
}

/** A pointer action at a viewport point of the tab. */
export async function performAtPoint(tab: Tab, point: ViewportPoint, action: PointerAction, budget: Budget): Promise<void> {
  const at = whole(point);
  switch (action.kind) {
    case 'tap':
      return click(budget, tab, at, {});
    case 'doubleTap':
      return click(budget, tab, at, { clickCount: 2 });
    case 'secondaryTap':
      return click(budget, tab, at, { button: 'right' });
    case 'hover':
      return hover(budget, tab, at);
    case 'longPress':
      return longPress(budget, tab, at, action.durationMs);
    case 'dragTo':
      return drag(budget, tab, at, () => Promise.resolve(whole(action.target)), undefined, true);
    case 'swipeTo':
      return drag(budget, tab, at, () => Promise.resolve(whole(action.target)), action.durationMs ?? SWIPE_TO_MS, true);
    case 'swipe': {
      const metrics = await tab.call('metrics');
      return swipe(budget, tab, at, metrics, action);
    }
  }
}

/**
 * A swipe on the tab itself: a wheel where the pointer is, as the web engine
 * sends it, so a scrollable pane under the viewport's centre does not take a
 * gesture meant for the page. A pointer outside the viewport wheels from its
 * centre.
 */
export async function swipeTab(tab: Tab, action: ActionOf<'swipe'>, budget: Budget): Promise<void> {
  const metrics = await tab.call('metrics');
  const { x, y } = tab.mouse.position;
  const inside = x >= 0 && y >= 0 && x < metrics.width && y < metrics.height;
  await swipe(budget, tab, inside ? { x, y } : whole({ x: metrics.width / 2, y: metrics.height / 2 }), metrics, action);
}

/** `scrollTo` on the tab itself: the document's scrolling, to an edge. */
export async function scrollTabTo(tab: Tab, edge: ActionOf<'scrollTo'>['edge'], budget: Budget): Promise<void> {
  if (tab.rootPageId === undefined) throw stale('the page has not been read yet');
  const home: NodeHome = { tab, context: tab.context, pageId: tab.rootPageId };
  await budget.send(() => tab.op(home, 'scrollToEdge', edge));
}

/** Types into the focused element, one character at a time: no key goes out once the caller stopped waiting. */
export async function typeText(tab: Tab, text: string, replace: boolean, budget: Budget): Promise<void> {
  if ((await tab.focused('takesText')) !== true) throw notActionable('nothing that takes text has keyboard focus; tap the field first');
  if (replace) {
    // Selected in the page rather than with a shortcut, which a browser driven this way does not run on every platform.
    // Focus that left between the check and here would send the Delete to whatever holds it now.
    if ((await budget.send(() => tab.focused('selectAll'))) !== true) throw lostFocus();
    await budget.send(() => tab.keyboard.press('Delete'));
  }
  await typeKeys(tab, text, 0, budget);
}

/** Types text into whatever holds focus, key by key, `delayMs` apart. */
async function typeKeys(tab: Tab, text: string, delayMs: number, budget: Budget): Promise<void> {
  if (delayMs <= 0) {
    await budget.send(() => tab.keyboard.type(text));
    return;
  }
  let first = true;
  for (const character of text) {
    if (!first) await sleep(delayMs, budget.operation.signal);
    first = false;
    await budget.send(() => tab.keyboard.type(character));
  }
}

/** Presses a key in the tab, wherever focus is. */
export async function pressKey(tab: Tab, key: string, budget: Budget): Promise<void> {
  const chord = keyChord(key);
  await withModifiers(budget, tab, chord.modifiers, () => tab.keyboard.press(chord.key));
}

// --- waits ---

/** Waits until a page-side check passes, for actions that need no point. Gives up with the check's last reason at the deadline. */
async function waitReady<K extends ReadinessCheck>(target: WaitTarget, check: K, ...args: Parameters<NodeOps[K]>): Promise<void> {
  let reason = '';
  await pollCondition({
    deadline: target.deadline,
    signal: target.operation.signal,
    negated: false,
    evaluate: async () => {
      const state = (await op(target, check, ...args)) as Readiness;
      if (state.ok) return true;
      if (state.final === true) throw notActionable(`the element cannot take the action: ${state.reason}`);
      reason = state.reason;
      return false;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
}

/**
 * Waits until the node can take a pointer action, then returns the point to
 * send it to, in the tab's viewport: in the document, laid out with a box,
 * enabled when `enabled` asks, scrolled into view, and the topmost thing at
 * its centre (or a label for it).
 */
async function actionablePoint(target: WaitTarget, enabled: boolean): Promise<ViewportPoint> {
  let reason = 'it never became actionable';
  let point: ViewportPoint | undefined;
  let covered = false;
  const probe = async (): Promise<ViewportPoint | string> => {
    const state = await op(target, 'checkEnabled', enabled);
    if (!state.ok) return state.reason;
    // A reply that came after the wait gave up sends no scroll: the operation has ended, and nothing more may reach the app.
    if (target.deadline.expired() || target.operation.signal.aborted) return reason;
    // After a read where something covered the element, it is scrolled to the centre, clear of sticky chrome at an edge.
    await op(target, covered ? 'scrollIntoView' : 'scrollIntoViewIfNeeded');
    const own = await op(target, 'box');
    const label = own === null ? await op(target, 'labelPoint') : null;
    const box: Box | undefined = own ?? (label === null ? undefined : { x: label.x - 0.5, y: label.y - 0.5, width: 1, height: 1 });
    if (box === undefined) return 'it has no box on screen (hidden, or empty)';
    const metrics = await target.home.tab.call('metrics');
    // The box is in its own document's viewport, which the read of that document measures; a frame's is the frame's.
    const shown = target.home.context === target.home.tab.context ? clip(box, metrics.width, metrics.height) : box;
    if (shown === undefined) return 'it is outside the viewport';
    const centre = whole({ x: shown.x + shown.width / 2, y: shown.y + shown.height / 2 });
    const hit = await op(target, 'hitTest', centre.x, centre.y);
    covered = !hit.ok;
    if (!hit.ok) return hit.reason;
    const offset = await target.home.tab.offsetOf(target.home.context, centre);
    if (offset === undefined) throw stale('the frame the element is in went away');
    if (!offset.hit) {
      covered = true;
      return 'the frame it is in is hidden, or something covers the frame there';
    }
    return whole({ x: centre.x + offset.x, y: centre.y + offset.y });
  };
  await pollCondition({
    deadline: target.deadline,
    signal: target.operation.signal,
    negated: false,
    evaluate: async () => {
      const found = await probe();
      if (typeof found === 'string') {
        reason = found;
        return false;
      }
      point = found;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
  if (point === undefined) throw notActionable(`the element cannot take the action: ${reason}`);
  return point;
}

/** Rounds a point to whole CSS pixels. */
function whole(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

/** The part of a box inside a viewport of the given size, or undefined when none of it is. */
function clip(box: Box, width: number, height: number): Box | undefined {
  const left = Math.max(0, box.x);
  const top = Math.max(0, box.y);
  const right = Math.min(width, box.x + box.width);
  const bottom = Math.min(height, box.y + box.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : undefined;
}

// --- node actions ---

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  const point = await actionablePoint(step, true);
  await click(step.budget, step.home.tab, point, {
    clickCount: action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1,
    button: action.kind === 'secondaryTap' ? 'right' : 'left',
    modifiers: action.modifiers ?? [],
  });
}

async function focus(step: Step): Promise<void> {
  await waitReady(step, 'checkConnected');
  if ((await step.budget.send(() => op(step, 'focus'))) === 'moved') throw lostFocus();
}

/**
 * Scrolls the element into view once it lays out a box, as Playwright does:
 * one of no size counts, and it is scrolled once. Waiting for a box with an
 * area instead scrolled again whenever the first scroll made the page grow,
 * such as a lazy loader that fills the element when it comes into view.
 */
async function scrollIntoView(step: Step): Promise<void> {
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => await op(step, 'scrollIntoViewIfNeeded'),
    onTimeout: () => notActionable('the element cannot be scrolled into view: it lays out no box (display: none, or not in the page)'),
  });
}

async function fill(step: Step, value: string): Promise<void> {
  const { budget, home } = step;
  await waitReady(step, 'checkEditable');
  // A date, time, color, or range input takes no typed text: its value is set, as a browser's own picker does.
  const set = await budget.send(() => op(step, 'setValue', value));
  if (set !== null) {
    if (!set.ok) throw notActionable(set.reason);
    return;
  }
  // The app's focus handler can hand focus on; text goes only to the node that still holds it.
  if (!(await budget.send(() => op(step, 'selectContents')))) throw lostFocus();
  // The selection is replaced by the text inserted, with input events and no key events, as a paste does; pressSequentially types keys.
  if (await budget.send(() => op(step, 'insertText', value))) return;
  // A browser that refuses the insertion gets the keys typed; an empty value is a Delete key.
  if (value === '') await budget.send(() => home.tab.keyboard.press('Delete'));
  else await budget.send(() => home.tab.keyboard.type(value));
}

async function setChecked(step: Step, want: boolean): Promise<void> {
  const kind = want ? 'check' : 'uncheck';
  const now = await op(step, 'readChecked');
  if (now === null) throw notActionable(`Not a checkbox or radio button: the element has no checked state to ${kind}`);
  if (now === want) return;
  if (!want && (await op(step, 'isNativeRadio'))) throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  await click(step.budget, step.home.tab, await actionablePoint(step, true), {});
  let read = false;
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      let state: boolean | null;
      try {
        state = await op(step, 'readChecked');
      } catch (cause) {
        // The control left the page before its state was read: a todo list removes a row once its box is checked, but an
        // app can also cancel the click and render an unchecked copy. A native box is read as it left the page; a custom
        // control, whose state no detached node keeps, is taken to have done its work, as the Electron engine does.
        if (read || !isGone(cause)) throw cause;
        if ((await leftChecked(step)) !== !want) return true;
        throw notActionable(`clicking the element did not ${kind} it: it left the page ${want ? 'unchecked' : 'checked'}`);
      }
      read = true;
      return state === want;
    },
    onTimeout: () => notActionable(`clicking the element did not ${kind} it`),
  });
}

/**
 * The checked state a native checkbox or radio had when it left the page, or
 * null when the node is no such input or the page no longer holds it. Read
 * from the page's registry directly: a node op refuses a detached node.
 */
async function leftChecked(step: Step): Promise<boolean | null> {
  const answer = await step.home.tab.connection
    .send('script.callFunction', {
      functionDeclaration: `(id) => { const found = globalThis[Symbol.for('e2e.bidi.refs')]?.get(id)?.deref(); return found instanceof HTMLInputElement && (found.type === 'checkbox' || found.type === 'radio') ? found.checked : null; }`,
      target: { context: step.home.context },
      arguments: [{ type: 'string', value: step.home.pageId }],
      awaitPromise: false,
      resultOwnership: 'none',
    })
    .catch((cause: unknown) => {
      if (isGone(cause)) return undefined;
      throw cause;
    });
  // A probe that threw proves nothing about the box; the click already ran, so it is not tried again.
  if (answer?.type === 'exception') throw new EngineError('ENGINE_FAILURE', `the element left the page and its checked state could not be read: ${answer.exceptionDetails.text}`, { retryable: false });
  return answer?.type === 'success' && answer.result.type === 'boolean' && typeof answer.result.value === 'boolean' ? answer.result.value : null;
}

async function press(step: Step, action: ActionOf<'press'>): Promise<void> {
  const chord = keyChord(action.key);
  await waitReady(step, 'checkConnected');
  await step.budget.send(() => op(step, 'focus'));
  await withModifiers(step.budget, step.home.tab, chord.modifiers, () => step.home.tab.keyboard.press(chord.key));
}

async function selectOption(step: Step, action: ActionOf<'selectOption'>): Promise<void> {
  const option = typeof action.value === 'string' ? { label: action.value } : action.value;
  await waitReady(step, 'checkSelect', option);
  const outcome = await step.budget.send(() => op(step, 'selectOption', option));
  if (!outcome.ok) throw notActionable(outcome.reason);
}

/**
 * Files for a file input, through the protocol's `input.setFiles`; for a
 * control that opens a file chooser (a button over a hidden input), the
 * control is tapped and the files go to the input the chooser was opened for.
 */
async function setInputFiles(step: Step, action: ActionOf<'setInputFiles'>): Promise<void> {
  const files = action.paths.map((file) => path.resolve(step.context.projectRoot, file));
  // The protocol attaches a directory as a file named after it: only regular files go out.
  for (const file of files) {
    const stat = statOf(file);
    if (stat === undefined) throw new TestError('INVALID_ARGUMENT', `setInputFiles: no file at ${file}`);
    if (stat.isDirectory()) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${file} is a directory; pass the files themselves`);
    if (!stat.isFile()) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${file} is not a regular file; pass the files themselves`);
  }
  if (!(await op(step, 'isFileInput'))) return await chooseFiles(step, files);
  await waitReady(step, 'checkFileInput');
  const takes = await op(step, 'takesFiles', files.length);
  if (!takes.ok) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${takes.reason}`);
  if (files.length === 0) {
    await step.budget.send(() => op(step, 'clearFiles'));
    return;
  }
  const element = await sharedReference(step);
  await step.budget.send(() => step.home.tab.connection.send('input.setFiles', { context: step.home.context, element, files }));
}

/**
 * What is at a path to upload, or undefined when nothing is. A path the file
 * system refuses to read (too long, a link loop, no permission) is the test's
 * argument to fix, as a missing file is.
 */
function statOf(file: string): Stats | undefined {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch (cause) {
    const code = cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;
    throw new TestError('INVALID_ARGUMENT', `setInputFiles: cannot read ${file}${code === undefined ? '' : ` (${code})`}`, { cause });
  }
}

/**
 * Taps a control and sets `files` on the file input whose chooser the tap
 * opened, reported as `input.fileDialogOpened` (the session dismisses the
 * dialog itself). `ACTION_FAILED` when no chooser opens before the deadline.
 */
async function chooseFiles(step: Step, files: readonly string[]): Promise<void> {
  const { tab } = step.home;
  let opened!: (info: { readonly context: string; readonly element?: { readonly sharedId: string } }) => void;
  const chooser = new Promise<{ readonly context: string; readonly element?: { readonly sharedId: string } }>((resolve) => {
    opened = resolve;
  });
  const stop = tab.connection.on('input.fileDialogOpened', (info) => {
    if (info.context === step.home.context || info.context === tab.context) opened(info);
  });
  try {
    const point = await actionablePoint(step, true);
    await click(step.budget, tab, point, {});
    const waitMs = Math.max(1, step.deadline.remaining());
    const info = await withTimeout(chooser, waitMs, () => new TestError('ACTION_FAILED', `the control opened no file chooser within ${waitMs}ms of the tap`));
    if (info.element === undefined) throw unsupported('the file chooser the control opened names no file input to take the files');
    const element = { sharedId: info.element.sharedId };
    await step.budget.send(() => tab.connection.send('input.setFiles', { context: info.context, element, files: [...files] }));
  } finally {
    stop();
  }
}

/**
 * The protocol's reference to the node's element, which only commands that
 * take an element (`input.setFiles`) need: the page hands the element back
 * from its registry, and the browser names it.
 */
async function sharedReference(step: Step): Promise<{ sharedId: string }> {
  const answer = await step.home.tab.connection.send('script.callFunction', {
    functionDeclaration: `(id) => { const found = globalThis[Symbol.for('e2e.bidi.refs')]?.get(id)?.deref(); if (found === undefined || !found.isConnected) throw new Error('Node is detached: it is no longer in the document'); return found; }`,
    target: { context: step.home.context },
    arguments: [{ type: 'string', value: step.home.pageId }],
    awaitPromise: false,
    resultOwnership: 'none',
    serializationOptions: { maxDomDepth: 0 },
  });
  if (answer.type === 'exception') throw new Error(answer.exceptionDetails.text);
  const shared = (answer.result as { sharedId?: unknown }).sharedId;
  if (typeof shared !== 'string') throw new EngineError('ENGINE_FAILURE', 'the browser gave the element no shared id', { retryable: false });
  return { sharedId: shared };
}

async function dragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const target = step.context.home(action.target);
  // The drag runs on the source tab's mouse: a point measured in another tab's viewport would drop somewhere else.
  if (target.tab !== step.home.tab) throw notActionable('the drop target is in another tab than the element dragged');
  await drag(
    step.budget,
    step.home.tab,
    await actionablePoint(step, true),
    () =>
      actionablePoint({ ...step, home: target }, false).catch((cause: unknown) => {
        if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE') {
          throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the drop target ${cause.message.replace(/^the element /, '')}, and the source was already pressed`, { retryable: false, cause });
        }
        throw cause;
      }),
    undefined,
    true,
  );
}

async function swipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const point = await actionablePoint(step, false);
  const box = await op(step, 'box');
  if (box === null) throw notActionable('the element has no box on screen to swipe');
  await swipe(step.budget, step.home.tab, point, box, action);
}

/** Scrolls the node's container to an edge, then waits for it to stay there, as content that loads on reaching the edge may move it. */
async function scrollTo(step: Step, action: ActionOf<'scrollTo'>): Promise<void> {
  await waitReady(step, 'checkConnected');
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => (await step.budget.send(() => op(step, 'scrollToEdge', action.edge))).atEdge,
    onTimeout: () => new EngineError('OPERATION_TIMEOUT', `the container did not stay at its ${action.edge} edge`, { retryable: false }),
  });
}

// --- pointer gestures at a point, which node and point actions share ---

async function click(budget: Budget, tab: Tab, at: ViewportPoint, options: { readonly clickCount?: number; readonly button?: MouseButton; readonly modifiers?: readonly string[] }): Promise<void> {
  const { clickCount = 1, button = 'left', modifiers = [] } = options;
  await withModifiers(budget, tab, modifiers, () => tab.mouse.click(at.x, at.y, button, clickCount));
}

async function hover(budget: Budget, tab: Tab, at: ViewportPoint): Promise<void> {
  await budget.send(() => tab.mouse.move(at.x, at.y));
}

/** Presses at a point and holds for `durationMs`, never past the operation's end, and releases whatever happens. */
async function longPress(budget: Budget, tab: Tab, at: ViewportPoint, durationMs = LONG_PRESS_MS): Promise<void> {
  await budget.send(() => tab.mouse.move(at.x, at.y));
  await budget.send(() => tab.mouse.down());
  const held = Math.min(durationMs, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
  try {
    await sleep(held, budget.operation.signal);
  } finally {
    await tab.mouse.up();
  }
  budget.check();
  if (held < durationMs) throw new EngineError('OPERATION_TIMEOUT', `the press was released after ${Math.round(held)}ms of ${durationMs}ms: the step's timeout ran out`, { retryable: false });
}

/**
 * Presses at `from` and drags to the point `target` answers once the pointer
 * is down, through a move in between so drag handlers see motion before the
 * drop. With `html`, a drag that starts on a `draggable` element is an HTML
 * drag instead: the page fires its drag events, since the protocol's pointer
 * input starts no HTML drag in Chromium, nor in Firefox for a paced swipe.
 * Those events are not trusted, so an app that checks `isTrusted` on them
 * ignores the drop.
 */
async function drag(budget: Budget, tab: Tab, from: ViewportPoint, target: () => Promise<ViewportPoint>, durationMs?: number, html = false): Promise<void> {
  const { mouse } = tab;
  await budget.send(() => mouse.move(from.x, from.y));
  if (html) {
    const to = await target();
    const dragged = await budget.send(() => tab.call('htmlDrag', from.x, from.y, to.x, to.y));
    if (dragged === 'dropped' || dragged === 'refused') {
      await budget.send(() => mouse.move(to.x, to.y));
      return;
    }
    // An app that cancels `dragstart` follows the pointer itself (a sortable list), so the drag is the pointer's. The pointer's own
    // drag fires `dragstart` once more, which the app cancels again.
  }
  await budget.send(() => mouse.down());
  try {
    // Measured again: an app may rearrange on the press (a list lifting the item).
    const to = await target();
    const steps = durationMs === undefined ? 2 : Math.max(2, Math.round(durationMs / FRAME_MS));
    for (let index = 1; index <= steps; index += 1) {
      await budget.send(() => mouse.move(from.x + ((to.x - from.x) * index) / steps, from.y + ((to.y - from.y) * index) / steps));
      if (durationMs !== undefined) await sleep(durationMs / steps, budget.operation.signal);
    }
    await budget.send(() => mouse.move(to.x, to.y));
  } finally {
    await mouse.up();
  }
}

/** A wheel scroll with the pointer at a point, its distance a share of `box` by momentum, then a frame for the app to render it. */
async function swipe(budget: Budget, tab: Tab, at: ViewportPoint, box: { readonly width: number; readonly height: number }, action: { readonly direction: ScrollDirection; readonly momentum?: Momentum }): Promise<void> {
  const { direction } = action;
  const extent = direction === 'up' || direction === 'down' ? box.height : box.width;
  const distance = Math.max(1, Math.round(extent * WHEEL_SHARE[action.momentum ?? 'none']));
  const [deltaX, deltaY] = direction === 'down' ? [0, distance] : direction === 'up' ? [0, -distance] : direction === 'right' ? [distance, 0] : [-distance, 0];
  await budget.send(() => tab.mouse.move(at.x, at.y));
  await budget.send(() => tab.mouse.wheel(deltaX, deltaY));
  await tab.call('nextFrame').catch(() => undefined);
}

/**
 * Sends `input` with `modifiers` held. Every modifier that went down comes
 * up, whatever happens; one the test already holds stays the test's.
 */
async function withModifiers(budget: Budget, tab: Tab, modifiers: readonly string[], input: () => Promise<void>): Promise<void> {
  const { keyboard } = tab;
  const held: string[] = [];
  try {
    for (const modifier of modifiers) {
      if (keyboard.holds(modifier)) continue;
      await budget.send(() => {
        held.push(modifier);
        return keyboard.down(modifier);
      });
    }
    await budget.send(input);
  } finally {
    for (const modifier of held.toReversed()) await keyboard.up(modifier).catch(() => undefined);
  }
}

/** A key as the keyboard presses it: the key and the modifiers held with it. */
function keyChord(key: string): { readonly key: string; readonly modifiers: readonly string[] } {
  const parsed = parseChord(key);
  if (parsed === undefined) throw unsupported(`Unknown key: ${JSON.stringify(key)}`);
  return parsed;
}
