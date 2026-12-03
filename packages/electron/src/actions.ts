/**
 * Actions: one function per kind, each waiting for its node as the kind
 * needs, then sending trusted input through the operation's budget. A node
 * action finds the point to act at and makes the gesture a point action
 * makes there.
 */

import { statSync, type Stats } from 'node:fs';
import path from 'node:path';
import type { Protocol } from 'devtools-protocol';
import {
  EngineError,
  parseKey,
  sleep,
  TestError,
  pollCondition,
  withTimeout,
  type LocatorAction,
  type Momentum,
  type PointerAction,
  type ScrollDirection,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { actionablePoint, contentBox, waitReady, whole, type WaitTarget } from './actionability.ts';
import type { Budget } from './budget.ts';
import { hasKey, type MouseButton } from './cdp/input.ts';
import type { DevTools } from './devtools.ts';
import { GONE, lostFocus, notActionable, unsupported } from './errors.ts';
import { nextFrame, viewportSize } from './in-page/node-ops.ts';
import type { AppWindow, Windows } from './windows.ts';

/** How long a long press holds by default. */
const LONG_PRESS_MS = 800;

/** How long before its operation ends a held press is released: time for the release to reach the app. */
const RELEASE_MARGIN_MS = 100;

/** How long a paced drag (`swipeTo`) takes by default. */
const SWIPE_TO_MS = 300;

/** Why a directory is refused to a file input that takes files only. */

/** The time between two moves of a paced drag: one frame at 60 Hz. */
const FRAME_MS = 16;

/** The share of a box one wheel scroll covers, by momentum, as the web engine scrolls. */
const WHEEL_SHARE: Readonly<Record<Momentum, number>> = { none: 0.5, slow: 0.75, fast: 1.5 };

/** What every action reads beside its window. */
export interface ActionContext {
  readonly devtools: DevTools;
  readonly windows: Windows;
  readonly projectRoot: string;
}

/** One action on one node: the node it waits on, and the budget its input goes through. */
interface Step extends WaitTarget {
  readonly context: ActionContext;
  readonly budget: Budget;
}

type ActionOf<K extends LocatorAction['kind']> = Extract<LocatorAction, { readonly kind: K }>;

interface Size {
  readonly width: number;
  readonly height: number;
}

/** Performs a locator action on a node of the shown window. */
export function performOnNode(context: ActionContext, window: AppWindow, backendNodeId: number, action: LocatorAction, budget: Budget): Promise<void> {
  const step: Step = { context, devtools: context.devtools, window, backendNodeId, operation: budget.operation, deadline: budget.waits, budget };
  switch (action.kind) {
    case 'tap':
    case 'doubleTap':
    case 'secondaryTap':
    case 'multiTap':
      return tap(step, action);
    case 'hover':
      return actionablePoint(step, false).then((point) => hover(budget, window, point));
    case 'longPress':
      return actionablePoint(step, true).then((point) => longPress(budget, window, point, action.durationMs));
    case 'focus':
      return focus(step);
    case 'blur':
      return waitReady(step, 'checkConnected').then(() => budget.send(() => step.devtools.callOn(window.page, backendNodeId, 'blur')));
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
      return setInputFilePayloads(step, action);
    case 'dragTo':
      return dragTo(step, action);
    case 'swipe':
      return swipeNode(step, action);
    case 'scrollTo':
      // Not among the engine's declared actions, so the harness refuses it first.
      throw unsupported('scrollTo is not supported; swipe the container, or scroll a node into view');
  }
}

/** A pointer action at a viewport point of the shown window. */
export async function performAtPoint(context: ActionContext, window: AppWindow, point: ViewportPoint, action: PointerAction, budget: Budget): Promise<void> {
  const at = whole(point);
  switch (action.kind) {
    case 'tap':
      return click(budget, window, at, {});
    case 'doubleTap':
      return click(budget, window, at, { clickCount: 2 });
    case 'secondaryTap':
      return click(budget, window, at, { button: 'right' });
    case 'hover':
      return hover(budget, window, at);
    case 'longPress':
      return longPress(budget, window, at, action.durationMs);
    case 'dragTo':
      return drag(budget, window, at, () => Promise.resolve(whole(action.target)));
    case 'swipeTo':
      return drag(budget, window, at, () => Promise.resolve(whole(action.target)), action.durationMs ?? SWIPE_TO_MS);
    case 'swipe':
      return swipe(budget, window, at, await window.page.evaluate(viewportSize), action);
  }
}

/** A swipe on the window itself, from its centre. */
export async function swipeWindow(context: ActionContext, window: AppWindow, action: ActionOf<'swipe'>, budget: Budget): Promise<void> {
  const size = await window.page.evaluate(viewportSize);
  await swipe(budget, window, whole({ x: size.width / 2, y: size.height / 2 }), size, action);
}

/** Types into the focused element of the shown window, one character at a time: no key goes out once the caller stopped waiting. */
export async function typeText(context: ActionContext, window: AppWindow, text: string, replace: boolean, budget: Budget): Promise<void> {
  const { keyboard } = window.page;
  if (!(await context.devtools.focusedTakesText(window.page))) throw notActionable('nothing that takes text has keyboard focus; tap the field first');
  if (replace) {
    await withModifiers(budget, window, ['ControlOrMeta'], () => keyboard.press('A'));
    await budget.send(() => keyboard.press('Delete'));
  }
  await typeKeys(window, text, 0, budget);
}

/** Types text into whatever holds focus, key by key, `delayMs` apart: each character's key, or the character inserted when the layout has none. */
export async function typeKeys(window: AppWindow, text: string, delayMs: number, budget: Budget): Promise<void> {
  let first = true;
  for (const character of text) {
    if (!first && delayMs > 0) await sleep(delayMs, budget.operation.signal);
    first = false;
    await budget.send(() => window.page.keyboard.type(character));
  }
}

/** Presses a key in the shown window, wherever focus is. */
export async function pressKey(window: AppWindow, key: string, budget: Budget): Promise<void> {
  const chord = keyChord(key);
  await withModifiers(budget, window, chord.modifiers, () => window.page.keyboard.press(chord.key));
}

// --- node actions ---

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  const point = await actionablePoint(step, true);
  await click(step.budget, step.window, point, {
    clickCount: action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1,
    button: action.kind === 'secondaryTap' ? 'right' : 'left',
    modifiers: action.modifiers ?? [],
  });
}

async function focus(step: Step): Promise<void> {
  // A node that is gone fails as stale before anything is sent, so the harness locates it again.
  await waitReady(step, 'checkConnected');
  // pressSequentially focuses, then types into whatever holds focus: the node must be the one that does. An element that
  // cannot take focus leaves it where it was, as on the web; the typing that follows says nothing takes text.
  if ((await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'focus'))) === 'moved') throw lostFocus();
}

/** Scrolls the element into view, waiting until it has a box to scroll to: an element that is not rendered cannot be. */
async function scrollIntoView(step: Step): Promise<void> {
  const { session } = step.window.page;
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      await session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: step.backendNodeId }).catch(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'scrollIntoView'));
      return (await contentBox(step)) !== undefined;
    },
    onTimeout: () => notActionable('the element cannot be scrolled into view: it has no box on screen (hidden, or empty)'),
  });
}

async function fill(step: Step, value: string): Promise<void> {
  const { devtools, window, budget } = step;
  // The text of a label fills the control the label names, as check() acts on it: the control is the one that must be
  // editable and that no modal dialog blocks, since it is the one written to. A label inside a modal can name a control
  // behind it.
  const control: Step = { ...step, backendNodeId: await devtools.followLabel(window.page, step.backendNodeId) };
  const { backendNodeId } = control;
  await waitReady(control, 'checkEditable');
  // A date, time, color, or range input takes no typed text: its value is set, as a browser's own picker does.
  const set = await budget.send(() => devtools.callOn(window.page, backendNodeId, 'setValue', value));
  if (set !== null) {
    if (!set.ok) throw notActionable(set.reason);
    return;
  }
  // The app's focus handler can hand focus on; text goes only to the node that still holds it.
  const selected = await budget.send(() => devtools.callOn(window.page, backendNodeId, 'selectContents'));
  if (selected === 'moved') throw lostFocus();
  // Text replaces the selection as typing would, with input events and no key events, as fill promises; an empty value
  // is a Delete key, so an editor that keeps its own model sees beforeinput. An empty element in an editing host leaves
  // only a caret, and Delete there would take the text after it: there is nothing to clear.
  if (value !== '') await budget.send(() => window.page.keyboard.insertText(value));
  else if (selected === 'selected') await budget.send(() => window.page.keyboard.press('Delete'));
}

/**
 * The checked state of a node, as the page reads it, else as Chromium's tree
 * does: a custom element can give itself a role and a state through its
 * ElementInternals, which no attribute shows. Null when it has none.
 */
async function readChecked(step: Step): Promise<boolean | null> {
  const { devtools, window, backendNodeId } = step;
  const own = await devtools.callOn(window.page, backendNodeId, 'readChecked');
  if (own !== null) return own;
  const { nodes } = await window.page.session.send('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false });
  const checked = nodes[0]?.properties?.find((property) => property.name === 'checked')?.value.value;
  // A mixed checkbox is not checked: check() clicks it.
  return checked === undefined ? null : checked === true || checked === 'true';
}

/**
 * The checked state a native checkbox or radio had when it left the page,
 * or null when the node is no such input or can no longer be reached.
 */
async function leftChecked(control: Step): Promise<boolean | null> {
  try {
    return await control.devtools.callOn(control.window.page, control.backendNodeId, 'readCheckedAsLeft');
  } catch (cause) {
    if (isGone(cause)) return null;
    throw cause;
  }
}

/**
 * The checked state of the control that the label the step clicked names
 * now, when the label is still in the page and names a control other than
 * `gone`, the one that left. Null when the step's node is the control itself,
 * the label left too, or it names no control with a checked state.
 */
async function checkedNamedNow(step: Step, gone: Step): Promise<boolean | null> {
  if (gone.backendNodeId === step.backendNodeId) return null;
  try {
    const backendNodeId = await step.devtools.followLabel(step.window.page, step.backendNodeId);
    if (backendNodeId === step.backendNodeId || backendNodeId === gone.backendNodeId) return null;
    return await readChecked({ ...step, backendNodeId });
  } catch (cause) {
    if (isGone(cause)) return null;
    throw cause;
  }
}

async function setChecked(step: Step, want: boolean): Promise<void> {
  const { devtools, window } = step;
  const kind = want ? 'check' : 'uncheck';
  // The text of a label acts on the control the label names, as on the web: the control is the one whose state is read
  // and that must be enabled, and the label is only what is clicked. A label that replaces itself on the click leaves
  // the control to read.
  const control: Step = { ...step, backendNodeId: await devtools.followLabel(window.page, step.backendNodeId) };
  const now = await readChecked(control);
  if (now === null) throw notActionable(`the element has no checked state to ${kind}: it is no checkbox, radio, or switch`);
  if (now === want) return;
  // A click on a checked native radio leaves it checked: only another radio of its group clears it. A custom radio
  // clears if its app says so, which the read after the click finds out.
  if (!want && (await devtools.callOn(window.page, control.backendNodeId, 'isNativeRadio'))) throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  // An enabled label still toggles a control marked aria-disabled: the control is waited on to be enabled, as the node clicked is.
  if (control.backendNodeId !== step.backendNodeId) await waitReady(control, 'checkControlEnabled');
  await click(step.budget, window, await actionablePoint(step, true), {});
  // A custom widget can set its state in a later task: the state is polled until the deadline, as the checks before the click are.
  let read = false;
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      let state: boolean | null;
      try {
        state = await readChecked(control);
      } catch (cause) {
        // The control left the page before its state was read. A label that stays and names a new control now, as an
        // app that renders the box again does, is followed again and that control read, as Playwright reads the
        // label's control after the click. Otherwise leaving says nothing either way: a todo list removes a row once
        // its box is checked, and an app can answer the click with a "Saved" in the box's place, but it can also
        // cancel the click and render an unchecked copy along with its label. A native box is read as it left the
        // page; a custom control, whose state no detached node keeps, is taken to have done its work. One that goes
        // away after it was read unchanged did not take the click.
        if (!isGone(cause)) throw cause;
        const renamed = await checkedNamedNow(step, control);
        if (renamed !== null) {
          if (renamed === want) return true;
          throw notActionable(`clicking the element did not ${kind} it: the control its label names now is ${want ? 'unchecked' : 'checked'}`);
        }
        if (!read) {
          if ((await leftChecked(control)) !== !want) return true;
          throw notActionable(`clicking the element did not ${kind} it: ${control.backendNodeId === step.backendNodeId ? 'it' : 'the control its label names'} left the page ${want ? 'unchecked' : 'checked'}`);
        }
        throw cause;
      }
      read = true;
      return state === want;
    },
    onTimeout: () => notActionable(`clicking the element did not ${kind} it`),
  });
}

async function press(step: Step, action: ActionOf<'press'>): Promise<void> {
  // A key the keyboard cannot send is refused before focus moves.
  const chord = keyChord(action.key);
  await waitReady(step, 'checkConnected');
  // The key goes to what holds focus after the node is focused, as on the web: a node that cannot take focus (a plain div) leaves it where it was.
  await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'focus'));
  await withModifiers(step.budget, step.window, chord.modifiers, () => step.window.page.keyboard.press(chord.key));
}

async function selectOption(step: Step, action: ActionOf<'selectOption'>): Promise<void> {
  const option = typeof action.value === 'string' ? { label: action.value } : action.value;
  // An app can fill its options in after a request: the wait lasts until the option is there and enabled.
  await waitReady(step, 'checkSelect', option);
  const outcome = await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'selectOption', option));
  if (!outcome.ok) throw notActionable(outcome.reason);
}

async function setInputFiles(step: Step, action: ActionOf<'setInputFiles'>): Promise<void> {
  const files = action.paths.map((file) => path.resolve(step.context.projectRoot, file));
  // The DevTools call takes a path that names nothing and attaches nothing, reporting success. It attaches a directory as
  // a file named after it, except to an input with webkitdirectory, which takes the files under it: one directory, alone,
  // as a folder upload is.
  let directory = false;
  for (const file of files) {
    const stat = statOf(file);
    if (stat === undefined) throw new TestError('INVALID_ARGUMENT', `setInputFiles: no file at ${file}`);
    if (stat.isDirectory() && files.length === 1) directory = true;
    else if (stat.isDirectory()) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${file} is a directory; pass the files themselves, or one directory alone`);
    else if (!stat.isFile()) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${file} is not a regular file; pass the files themselves`);
  }
  await attachFiles(step, files.length, (backendNodeId) => step.window.page.session.send('DOM.setFileInputFiles', { files, backendNodeId }), directory);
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
    const code = (cause as NodeJS.ErrnoException).code;
    throw new TestError('INVALID_ARGUMENT', `setInputFiles: cannot read ${file}${code === undefined ? '' : ` (${code})`}`, { cause });
  }
}

/**
 * In-memory files, made in the page with the name and MIME type the test
 * gave: the DevTools protocol sets a file input from paths only, and the
 * type of a file read from disk is the one its name implies.
 */
async function setInputFilePayloads(step: Step, action: ActionOf<'setInputFilePayloads'>): Promise<void> {
  const files = action.files.map((file) => ({ name: file.name, mimeType: file.mimeType, base64: Buffer.from(file.buffer).toString('base64') }));
  await attachFiles(step, files.length, (backendNodeId, inDocument) => step.devtools.callOn(step.window.page, backendNodeId, 'setFiles', files, inDocument));
}

/**
 * Gives `count` files, through `attach`, to the file input the node is, or
 * to the one the file chooser it opens belongs to. `[]` clears the input:
 * the DevTools call leaves it as it was for an empty list. `attach` is told
 * whether the input must still be in the document: the one the test named
 * must, a chooser's need not.
 */
async function attachFiles(step: Step, count: number, attach: (backendNodeId: number, inDocument: boolean) => Promise<unknown>, directory = false): Promise<void> {
  if (!(await step.devtools.callOn(step.window.page, step.backendNodeId, 'isFileInput'))) return await chooseFiles(step, count, attach, directory);
  await waitReady(step, 'checkFileInput');
  const takes = await step.devtools.callOn(step.window.page, step.backendNodeId, 'takesFiles', count);
  if (!takes.ok) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${takes.reason}`);
  await checkFolderUpload(step, step.backendNodeId, count, directory);
  if (count === 0) await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'clearFiles', true));
  else await step.budget.send(() => attach(step.backendNodeId, true));
}

/**
 * Refuses a directory to a file input without webkitdirectory, and files to
 * one with it, as Playwright does: such an input lets the user pick a folder
 * only. Clearing the input passes either way.
 */
async function checkFolderUpload(step: Step, backendNodeId: number, count: number, directory: boolean): Promise<void> {
  if (count === 0) return;
  const folders = await step.devtools.callOn(step.window.page, backendNodeId, 'takesDirectory');
  if (directory && !folders) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: the file input takes no directory: it has no webkitdirectory attribute; pass the files themselves');
  if (!directory && folders) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: the file input takes a directory: it has a webkitdirectory attribute; pass the path of one directory');
}

/**
 * Files for a control that is no file input itself: a button whose click
 * opens a file chooser. The chooser is held back from the screen, the control
 * clicked, and the files given to the input the chooser belongs to.
 */
async function chooseFiles(step: Step, count: number, attach: (backendNodeId: number, inDocument: boolean) => Promise<unknown>, directory: boolean): Promise<void> {
  const { session } = step.window.page;
  let opened: (event: Protocol.Page.FileChooserOpenedEvent) => void = () => undefined;
  const chooser = new Promise<Protocol.Page.FileChooserOpenedEvent>((resolve) => {
    opened = resolve;
  });
  const stopListening = session.on('Page.fileChooserOpened', (event) => opened(event));
  await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
  try {
    await click(step.budget, step.window, await actionablePoint(step, true), {});
    const { backendNodeId, mode } = await withTimeout(chooser, Math.max(1, step.deadline.remaining()), () => notActionable('the element is not a file input, and clicking it opened no file chooser'));
    if (backendNodeId === undefined) throw notActionable('the file chooser the element opened belongs to no input in the window');
    if (count > 1 && mode !== 'selectMultiple') throw new TestError('INVALID_ARGUMENT', `setInputFiles: the file chooser takes one file, not ${count}`);
    await checkFolderUpload(step, backendNodeId, count, directory);
    if (count === 0) await step.budget.send(() => step.devtools.callOn(step.window.page, backendNodeId, 'clearFiles', false));
    else await step.budget.send(() => attach(backendNodeId, false));
  } finally {
    stopListening();
    await session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined);
  }
}

/** Whether a failure says the node is no longer in the document. */
function isGone(cause: unknown): boolean {
  return (cause instanceof EngineError && cause.code === 'NODE_STALE') || GONE.test(cause instanceof Error ? cause.message : String(cause));
}

async function dragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const target = step.context.windows.bind(action.target);
  // The source is pressed where it is now; only then does the target scroll into view, under the held pointer. It is
  // waited for as the source was: in view, and the topmost element at the point the drop lands on.
  await drag(step.budget, step.window, await actionablePoint(step, true), () =>
    actionablePoint({ ...step, backendNodeId: target.backendNodeId }, false).catch((cause: unknown) => {
      if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE') {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the drop target ${cause.message.replace(/^the element /, '')}, and the source was already pressed`, { retryable: false, cause });
      }
      throw cause;
    }),
  );
}

async function swipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const point = await actionablePoint(step, false);
  // The layout can change after the wait for actionability read the box.
  const box = await contentBox(step);
  if (box === undefined) throw notActionable('the element has no box on screen to swipe');
  await swipe(step.budget, step.window, point, box, action);
}

// --- pointer gestures at a point, which node and point actions share ---

async function click(budget: Budget, window: AppWindow, at: ViewportPoint, options: { readonly clickCount?: number; readonly button?: MouseButton; readonly modifiers?: readonly string[] }): Promise<void> {
  const { clickCount = 1, button = 'left', modifiers = [] } = options;
  await withModifiers(budget, window, modifiers, () => window.page.mouse.click(at.x, at.y, button, clickCount));
}

async function hover(budget: Budget, window: AppWindow, at: ViewportPoint): Promise<void> {
  await budget.send(() => window.page.mouse.move(at.x, at.y));
}

/**
 * Presses at a point and holds for `durationMs`, never past the operation's
 * end, and releases whatever happens: a release that waited for a press
 * longer than its operation would land on whatever control the next action
 * leaves the pointer over.
 */
async function longPress(budget: Budget, window: AppWindow, at: ViewportPoint, durationMs = LONG_PRESS_MS): Promise<void> {
  const { mouse } = window.page;
  await budget.send(() => mouse.move(at.x, at.y));
  await budget.send(() => mouse.down('left', 1, { local: true }));
  // The release lands before the operation's bound fires, so a press its budget cuts short is up when the step fails.
  const held = Math.min(durationMs, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
  try {
    await sleep(held, budget.operation.signal);
  } finally {
    await mouse.up('left', 1, { local: true });
  }
  budget.check();
  if (held < durationMs) throw new EngineError('OPERATION_TIMEOUT', `the press was released after ${Math.round(held)}ms of ${durationMs}ms: the step's timeout ran out`, { retryable: false });
}

/**
 * Presses at `from` and drags to the point `target` answers once the pointer
 * is down, through a move in between so drag handlers see motion before the
 * drop, and a second move at the target so an HTML drag drops there; paced
 * over `durationMs` when given.
 */
async function drag(budget: Budget, window: AppWindow, from: ViewportPoint, target: () => Promise<ViewportPoint>, durationMs?: number): Promise<void> {
  const { mouse } = window.page;
  await budget.send(() => mouse.move(from.x, from.y));
  await budget.send(() => mouse.down('left', 1, { local: true }));
  try {
    const to = await target();
    const steps = durationMs === undefined ? 2 : Math.max(2, Math.round(durationMs / FRAME_MS));
    for (let step = 1; step <= steps; step += 1) {
      await budget.send(() => mouse.move(Math.round(from.x + ((to.x - from.x) * step) / steps), Math.round(from.y + ((to.y - from.y) * step) / steps)));
      if (durationMs !== undefined) await sleep(durationMs / steps, budget.operation.signal);
    }
    // An HTML drag drops only once the target has seen a move after the one that entered it: a release right after the
    // first move over the target ends the drag with no drop.
    await budget.send(() => mouse.move(to.x, to.y));
  } finally {
    await mouse.up('left', 1, { local: true });
  }
}

/** A wheel scroll with the pointer at a point, its distance a share of `box` by momentum, then a frame for the app to render it. */
async function swipe(budget: Budget, window: AppWindow, at: ViewportPoint, box: Size, action: { readonly direction: ScrollDirection; readonly momentum?: Momentum }): Promise<void> {
  const { direction } = action;
  const extent = direction === 'up' || direction === 'down' ? box.height : box.width;
  const distance = Math.max(1, Math.round(extent * WHEEL_SHARE[action.momentum ?? 'none']));
  const [deltaX, deltaY] = direction === 'down' ? [0, distance] : direction === 'up' ? [0, -distance] : direction === 'right' ? [distance, 0] : [-distance, 0];
  await budget.send(() => window.page.mouse.move(at.x, at.y));
  await budget.send(() => window.page.mouse.wheel(deltaX, deltaY));
  await window.page.evaluate(nextFrame);
}

/**
 * Sends `input` with `modifiers` held. Each press passes the budget's check
 * on its own: a modifier the app was slow to take is not followed by the key
 * once the caller stopped waiting. Every modifier that went down comes up,
 * whatever happens.
 */
export async function withModifiers(budget: Budget, window: AppWindow, modifiers: readonly string[], input: () => Promise<void>): Promise<void> {
  const { keyboard } = window.page;
  const held: string[] = [];
  const pinned: string[] = [];
  try {
    for (const modifier of modifiers) {
      // One the test already holds (`electron.keyboard.down('Shift')`) stays the test's to release, and is pinned here in case another window closes.
      if (keyboard.holds(modifier)) {
        keyboard.pinModifier(modifier);
        pinned.push(modifier);
        continue;
      }
      await budget.send(() => {
        held.push(modifier);
        return keyboard.down(modifier, { local: true });
      });
    }
    await budget.send(input);
  } finally {
    for (const modifier of pinned) keyboard.unpinModifier(modifier);
    for (const modifier of held.toReversed()) await keyboard.up(modifier, { local: true });
  }
}

/**
 * A key of the contract grammar as the keyboard presses it: the key and the
 * modifiers held with it. The keyboard has the named keys and the characters
 * of a US layout; any other character (`é`, `ß`) is
 * `UNSUPPORTED_CAPABILITY`, as the contract asks of a key a surface cannot
 * deliver.
 */
export function keyChord(key: string): { readonly key: string; readonly modifiers: readonly string[] } {
  const parsed = parseKey(key);
  if (parsed === undefined) throw unsupported(`${JSON.stringify(key)} is not a key of the contract grammar`);
  const name = parsed.key.kind === 'char' ? parsed.key.char : parsed.key.name;
  if (!hasKey(name)) {
    throw unsupported(`the keyboard cannot press ${JSON.stringify(name)}: only named keys and the characters of a US keyboard have a key; type other text with fill or pressSequentially`);
  }
  return { key: name, modifiers: parsed.modifiers };
}
