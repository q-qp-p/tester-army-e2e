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
  type PointerAction,
  type ScrollDirection,
  type SwipeAction,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { actionablePoint, checkStable, contentBox, waitReady, whole, type Box, type WaitTarget } from './actionability.ts';
import { answerWithin, type Budget } from './budget.ts';
import { hasKey, type MouseButton } from './cdp/input.ts';
import type { DevTools } from './devtools.ts';
import { closedWindow, GONE, invalidState, lostFocus, notActionable, tornDown, unsupported } from './errors.ts';
import { nextFrame, scrollTarget, viewportSize } from './in-page/node-ops.ts';
import { MAX_TIMER_MS, type PageTarget } from './page.ts';
import { closedScreen, screenId, type AppWindow, type Windows } from './windows.ts';

const LONG_PRESS_MS = 800;

const RELEASE_MARGIN_MS = 100;

const SWIPE_TO_MS = 300;

const FRAME_MS = 16;

const OPEN_CHECK_MS = 50;

const TOUCH_SLOP_PX = 15;

const DRAG_HOLD_MS = 50;

const TOUCH_STEPS = 8;

const MIN_TOUCH_SWIPE_PX = 16;

const TOUCH_REST_MS = 60;

const MAX_DRAG_SHARE = 0.65;

const NEW_DOCUMENT_MS = 1_000;

const TOUCH_TIMES_CHROMIUM = 151;

export interface ActionContext {
  readonly devtools: DevTools;
  readonly windows: Windows;
  readonly projectRoot: string;
  readonly screen: string | undefined;
  readonly touchscreen: boolean;
  readonly chromiumMajor: number | undefined;
}

interface Step extends WaitTarget {
  readonly context: ActionContext;
  readonly budget: Budget;
}

type CheckedWatch = { readonly reported: () => boolean; readonly stop: () => void };

type ActionOf<K extends LocatorAction['kind']> = Extract<LocatorAction, { readonly kind: K }>;

type SwipePath = { readonly from: ViewportPoint; readonly to: ViewportPoint };

type Touch = (at: ViewportPoint, held?: (going: () => void) => Promise<void>, startAt?: number) => Promise<void>;

interface Size {
  readonly width: number;
  readonly height: number;
}

export function performOnNode(context: ActionContext, window: AppWindow, backendNodeId: number, action: LocatorAction, budget: Budget): Promise<void> {
  const step: Step = { context, devtools: context.devtools, window, backendNodeId, operation: budget.call, deadline: budget.waits, budget };
  switch (action.kind) {
    case 'tap':
    case 'doubleTap':
    case 'secondaryTap':
    case 'multiTap':
      return tap(step, action);
    case 'hover':
      return actionablePoint(step, false).then((point) => hover(budget, window, point));
    case 'longPress':
      if (context.touchscreen) return touchLongPress(budget, window, () => actionablePoint(step, true, { stable: true }), action.durationMs);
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
      throw unsupported('scrollTo is not supported; swipe the container, or scroll a node into view');
  }
}

export async function performAtPoint(context: ActionContext, window: AppWindow, point: ViewportPoint, action: PointerAction, budget: Budget): Promise<void> {
  const at = whole(point);
  const touch = context.touchscreen;
  switch (action.kind) {
    case 'tap':
      return touch && action.pointer !== 'mouse' ? touchTap(budget, window, () => Promise.resolve(at), 1, []) : click(budget, window, at, {});
    case 'doubleTap':
      return touch ? touchTap(budget, window, () => Promise.resolve(at), 2, []) : click(budget, window, at, { clickCount: 2 });
    case 'secondaryTap':
      return click(budget, window, at, { button: 'right' });
    case 'hover':
      return hover(budget, window, at);
    case 'longPress':
      return touch ? touchLongPress(budget, window, () => Promise.resolve(at), action.durationMs) : longPress(budget, window, at, action.durationMs);
    case 'dragTo':
      if (!touch) return drag(budget, window, at, () => Promise.resolve(whole(action.target)));
      await touchDrag(context, budget, window, { from: at, to: whole(action.target) }, { holdMs: DRAG_HOLD_MS });
      return;
    case 'swipeTo': {
      const to = whole(action.target);
      if (!touch) return drag(budget, window, at, () => Promise.resolve(to), action.durationMs ?? SWIPE_TO_MS);
      if (Math.hypot(to.x - at.x, to.y - at.y) < MIN_TOUCH_SWIPE_PX / (await zoomOf(window))) throw notActionable('the requested touch swipe path is too short for Chromium to read as a pan');
      await touchDrag(context, budget, window, { from: at, to }, { durationMs: action.durationMs ?? SWIPE_TO_MS });
      return;
    }
    case 'swipe':
      if (touch) return touchSwipeWindow(context, budget, window, action, at);
      return swipe(budget, window, at, await window.page.evaluate(viewportSize), action);
  }
}

export async function swipeWindow(context: ActionContext, window: AppWindow, action: ActionOf<'swipe'>, budget: Budget): Promise<void> {
  if (context.touchscreen) return touchSwipeWindow(context, budget, window, action);
  const size = await window.page.evaluate(viewportSize);
  await swipe(budget, window, whole({ x: size.width / 2, y: size.height / 2 }), size, action);
}

export async function typeText(context: ActionContext, window: AppWindow, text: string, replace: boolean, budget: Budget): Promise<void> {
  const { keyboard } = window.page;
  const field = await context.devtools.focusedTextField(window.page, replace);
  if (field === undefined) throw notActionable('nothing that takes text has keyboard focus; tap the field first');
  if (replace) {
    await withModifiers(budget, window, ['ControlOrMeta'], () => budget.send(() => keyboard.press('A')));
    if (!(await context.devtools.selectFocused(window.page, field, (select) => budget.send(select)))) throw lostFocus();
    await budget.send(() => keyboard.press('Delete'));
  }
  await typeKeys(window, text, 0, budget);
}

export async function typeKeys(window: AppWindow, text: string, delayMs: number, budget: Budget): Promise<void> {
  let first = true;
  for (const character of text) {
    if (!first && delayMs > 0) await sleep(delayMs, budget.call.signal);
    first = false;
    await budget.send(() => window.page.keyboard.type(character));
  }
}

export async function pressKey(window: AppWindow, key: string, budget: Budget): Promise<void> {
  const chord = keyChord(key);
  await closingOwnWindow(budget, window, () => withModifiers(budget, window, chord.modifiers, () => budget.send(() => window.page.keyboard.press(chord.key))));
}

async function tap(step: Step, action: ActionOf<'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap'>): Promise<void> {
  const taps = action.kind === 'multiTap' ? action.count : 1;
  const count = action.kind === 'doubleTap' ? 2 : taps;
  const modifiers = action.modifiers ?? [];
  if (step.context.touchscreen && action.kind !== 'secondaryTap' && action.pointer !== 'mouse') {
    await touchTap(step.budget, step.window, () => actionablePoint(step, true, { stable: true }), count, modifiers);
    return;
  }
  await click(step.budget, step.window, await actionablePoint(step, true), { clickCount: count, button: action.kind === 'secondaryTap' ? 'right' : 'left', modifiers });
}

function primaryTap(step: Step, at: ViewportPoint): Promise<void> {
  return step.context.touchscreen ? touchTap(step.budget, step.window, () => Promise.resolve(at), 1, []) : step.budget.send(() => step.window.page.mouse.click(at.x, at.y, 'left', 1));
}

async function focus(step: Step): Promise<void> {
  await waitReady(step, 'checkConnected');
  if ((await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'focus'))) === 'moved') throw lostFocus();
}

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
  const control: Step = { ...step, backendNodeId: await devtools.followLabel(window.page, step.backendNodeId) };
  const { backendNodeId } = control;
  await waitReady(control, 'checkEditable');
  const set = await budget.send(() => devtools.callOn(window.page, backendNodeId, 'setValue', value));
  if (set !== null) {
    if (!set.ok) throw notActionable(set.reason);
    return;
  }
  const selected = await budget.send(() => devtools.callOn(window.page, backendNodeId, 'selectContents'));
  if (selected === 'moved') throw lostFocus();
  if (value !== '') await budget.send(() => window.page.keyboard.insertText(value));
  else if (selected === 'selected') await budget.send(() => window.page.keyboard.press('Delete'));
}

async function readChecked(step: Step): Promise<boolean | null> {
  const { devtools, window, backendNodeId } = step;
  const own = await devtools.callOn(window.page, backendNodeId, 'readChecked');
  if (own !== null) return own;
  const { nodes } = await window.page.session.send('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false });
  const checked: unknown = nodes[0]?.properties?.find((property) => property.name === 'checked')?.value.value;
  return checked === undefined ? null : checked === true || checked === 'true';
}

async function leftChecked(control: Step): Promise<boolean | null> {
  try {
    return await control.devtools.callOn(control.window.page, control.backendNodeId, 'readCheckedAsLeft');
  } catch (cause) {
    if (isGone(cause) && !tornDown(cause)) return null;
    throw cause;
  }
}

async function checkedNamedNow(step: Step, gone: Step): Promise<boolean | null> {
  if (gone.backendNodeId === step.backendNodeId) return null;
  try {
    const backendNodeId = await step.devtools.followLabel(step.window.page, step.backendNodeId);
    if (backendNodeId === step.backendNodeId || backendNodeId === gone.backendNodeId) return null;
    return await readChecked({ ...step, backendNodeId });
  } catch (cause) {
    if (isGone(cause) && !tornDown(cause)) return null;
    throw cause;
  }
}

const CHECKED_BINDING = '__e2e_checked';

const CHECKED_WATCHES = 'e2e.checkedWatches';

let watches = 0;

async function watchChecked(control: Step, want: boolean): Promise<CheckedWatch> {
  const { page } = control.window;
  const generation = page.generation;
  const id = String(++watches);
  let reported = false;
  let installed = false;
  const off = page.session.on('Runtime.bindingCalled', (event) => {
    if (event.name === CHECKED_BINDING && event.payload === id) reported = true;
  });
  const stop = (): void => {
    off();
    if (installed && !reported) control.devtools.unwatchChecked(page, CHECKED_WATCHES, id, generation);
  };
  try {
    await page.ensureBinding(CHECKED_BINDING);
    installed = await control.devtools.callOn(page, control.backendNodeId, 'watchChecked', CHECKED_BINDING, CHECKED_WATCHES, id, want, control.deadline.remaining());
  } catch (cause) {
    stop();
    throw cause;
  }
  return { reported: () => reported, stop };
}

async function setChecked(step: Step, want: boolean): Promise<void> {
  const { devtools, window } = step;
  const kind = want ? 'check' : 'uncheck';
  const control: Step = { ...step, backendNodeId: await devtools.followLabel(window.page, step.backendNodeId) };
  const now = await readChecked(control);
  if (now === null) throw notActionable(`the element has no checked state to ${kind}: it is no checkbox, radio, or switch`);
  if (now === want) return;
  if (!want && (await devtools.callOn(window.page, control.backendNodeId, 'isNativeRadio'))) throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  if (control.backendNodeId !== step.backendNodeId) await waitReady(control, 'checkControlEnabled');
  const watch = await watchChecked(control, want);
  const navigations = window.page.documentNavigations;
  let read = false;
  const closedAfter = async (cause: unknown): Promise<boolean | undefined> => {
    if (step.budget.call.signal.aborted || cause instanceof EngineError) return undefined;
    const mayHaveClosed = window.page.isClosed() || closedWindow(cause) || tornDown(cause);
    if (!mayHaveClosed) return undefined;
    if (await closedAlone(window.page, step.budget, navigations)) {
      if (watch.reported() && !read) return true;
      throw notActionable(`clicking the element did not ${kind} it before its window closed`);
    }
    if (window.page.isClosed() || closedWindow(cause)) throw cause;
    return undefined;
  };
  try {
    const at = await actionablePoint(step, true, {
      stable: step.context.touchscreen,
      ...(step.context.touchscreen && control.backendNodeId !== step.backendNodeId ? { control: control.backendNodeId } : {}),
    });
    if ((await readChecked(control)) === want) return;
    try {
      await primaryTap(step, at);
    } catch (cause) {
      if ((await closedAfter(cause)) === true) return;
      throw cause;
    }
    await pollCondition({
      deadline: step.deadline,
      signal: step.operation.signal,
      negated: false,
      evaluate: async () => {
        let state: boolean | null;
        try {
          state = await readChecked(control);
        } catch (cause) {
          const closed = await closedAfter(cause);
          if (closed !== undefined) return closed;
          if (!isGone(cause)) throw cause;
          let renamed: boolean | null = null;
          let left: boolean | null = null;
          try {
            renamed = await checkedNamedNow(step, control);
            if (renamed === null && !read) left = await leftChecked(control);
          } catch (later) {
            const closedLater = await closedAfter(later);
            if (closedLater !== undefined) return closedLater;
            if (!isGone(later)) throw later;
          }
          if (renamed !== null) {
            if (renamed === want) return true;
            throw notActionable(`clicking the element did not ${kind} it: the control its label names now is ${want ? 'unchecked' : 'checked'}`);
          }
          if (!read) {
            if (left !== !want) return true;
            throw notActionable(`clicking the element did not ${kind} it: ${control.backendNodeId === step.backendNodeId ? 'it' : 'the control its label names'} left the page ${want ? 'unchecked' : 'checked'}`);
          }
          throw cause;
        }
        read = true;
        return state === want;
      },
      onTimeout: () => notActionable(`clicking the element did not ${kind} it`),
    });
  } finally {
    watch.stop();
  }
}

async function press(step: Step, action: ActionOf<'press'>): Promise<void> {
  const chord = keyChord(action.key);
  await waitReady(step, 'checkConnected');
  if ((await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'focus'))) === 'closed') throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'focusing the element closed its window before the key was sent', { retryable: false });
  await closingOwnWindow(step.budget, step.window, () => withModifiers(step.budget, step.window, chord.modifiers, () => step.budget.send(() => step.window.page.keyboard.press(chord.key))));
}

async function selectOption(step: Step, action: ActionOf<'selectOption'>): Promise<void> {
  const option = typeof action.value === 'string' ? { label: action.value } : action.value;
  await waitReady(step, 'checkSelect', option);
  const { devtools, window, budget } = step;
  const control = await devtools.followLabel(window.page, step.backendNodeId);
  await budget.send(() => devtools.callOn(window.page, control, 'focus'));
  const ready = await devtools.callOn(window.page, step.backendNodeId, 'checkSelect', option);
  if (!ready.ok) throw notActionable(`the element cannot take the action: ${ready.reason}`);
  const outcome = await budget.send(() => devtools.callOn(window.page, control, 'selectOption', option));
  if (!outcome.ok) throw notActionable(outcome.reason);
}

async function setInputFiles(step: Step, action: ActionOf<'setInputFiles'>): Promise<void> {
  const files = action.paths.map((file) => path.resolve(step.context.projectRoot, file));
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

function statOf(file: string): Stats | undefined {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    throw new TestError('INVALID_ARGUMENT', `setInputFiles: cannot read ${file}${code === undefined ? '' : ` (${code})`}`, { cause });
  }
}

async function setInputFilePayloads(step: Step, action: ActionOf<'setInputFilePayloads'>): Promise<void> {
  const files = action.files.map((file) => ({ name: file.name, mimeType: file.mimeType, base64: Buffer.from(file.buffer).toString('base64') }));
  await attachFiles(step, files.length, (backendNodeId, inDocument) => step.devtools.callOn(step.window.page, backendNodeId, 'setFiles', files, inDocument));
}

async function attachFiles(step: Step, count: number, attach: (backendNodeId: number, inDocument: boolean) => Promise<unknown>, directory = false): Promise<void> {
  if ((await step.devtools.callOn(step.window.page, step.backendNodeId, 'fileInputState', count)).kind === 'chooser') return await chooseFiles(step, count, attach, directory);
  await waitReady(step, 'checkFileInput');
  const takes = await step.devtools.callOn(step.window.page, step.backendNodeId, 'fileInputState', count);
  if (takes.kind === 'invalid') throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${takes.reason}`);
  await checkFolderUpload(step, step.backendNodeId, count, directory);
  if (count === 0) await step.budget.send(() => step.devtools.callOn(step.window.page, step.backendNodeId, 'clearFiles', true));
  else await step.budget.send(() => attach(step.backendNodeId, true));
}

async function checkFolderUpload(step: Step, backendNodeId: number, count: number, directory: boolean): Promise<void> {
  if (count === 0) return;
  const { directory: folders } = await step.devtools.callOn(step.window.page, backendNodeId, 'fileInputKind');
  if (directory && !folders) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: the file input takes no directory: it has no webkitdirectory attribute; pass the files themselves');
  if (!directory && folders) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: the file input takes a directory: it has a webkitdirectory attribute; pass the path of one directory');
}

async function chooseFiles(step: Step, count: number, attach: (backendNodeId: number, inDocument: boolean) => Promise<unknown>, directory: boolean): Promise<void> {
  const { session } = step.window.page;
  let opened: (event: Protocol.Page.FileChooserOpenedEvent) => void = () => undefined;
  const chooser = new Promise<Protocol.Page.FileChooserOpenedEvent>((resolve) => {
    opened = resolve;
  });
  const stopListening = session.on('Page.fileChooserOpened', (event) => opened(event));
  await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
  try {
    await primaryTap(step, await actionablePoint(step, true, { stable: step.context.touchscreen }));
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

function isGone(cause: unknown): boolean {
  return (cause instanceof EngineError && cause.code === 'NODE_STALE') || GONE.test(cause instanceof Error ? cause.message : String(cause));
}

async function dragTo(step: Step, action: ActionOf<'dragTo'>): Promise<void> {
  const target = await step.devtools.backendNodeOf(step.window.page, step.context.windows.bind(action.target, step.context.screen).node);
  if (step.context.touchscreen) return touchDragTo(step, target);
  await drag(step.budget, step.window, await actionablePoint(step, true), () =>
    actionablePoint({ ...step, backendNodeId: target }, false).catch((cause: unknown) => {
      if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE') {
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the drop target ${cause.message.replace(/^the element /, '')}, and the source was already pressed`, { retryable: false, cause });
      }
      throw cause;
    }),
  );
}

async function touchDragTo(step: Step, target: number): Promise<void> {
  const { devtools, window, backendNodeId } = step;
  const dropPoint = (): Promise<ViewportPoint> =>
    actionablePoint({ ...step, backendNodeId: target }, false, { scroll: false, stable: true }).catch((cause: unknown) => {
      if (!(cause instanceof EngineError) || cause.code !== 'NOT_ACTIONABLE') throw cause;
      const reason = `the drop target ${cause.message.replace(/^the element /, '')}`;
      if (step.budget.sent) throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `${reason}, and the source was already pressed`, { retryable: false, cause });
      throw new EngineError('NOT_ACTIONABLE', `${reason}; a touch dragTo does not scroll to its target, so bring the target into view first`, { retryable: false, cause });
    });
  let reason: string | undefined;
  let route: SwipePath | undefined;
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      const from = await actionablePoint(step, true, { stable: true });
      const to = await dropPoint();
      const settled = await checkStable(step, reason);
      if (!settled.ok) {
        reason = settled.reason === reason ? reason : `the source moved while its target was waited on: ${settled.reason}`;
        return false;
      }
      const dropped = await devtools.callOn(window.page, target, 'hitTest', to.x, to.y);
      if (!dropped.ok) {
        reason = `the target is covered: ${dropped.reason}`;
        return false;
      }
      const still = await devtools.callOn(window.page, backendNodeId, 'hitTest', from.x, from.y);
      if (!still.ok) {
        reason = `the source is covered or moved while its target was waited on: ${still.reason}`;
        return false;
      }
      const enabled = await devtools.callOn(window.page, backendNodeId, 'checkEnabled', true);
      if (!enabled.ok) {
        reason = `the source cannot take the drag: ${enabled.reason}`;
        return false;
      }
      route = { from, to };
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the drag: ${reason ?? 'it never became actionable'}`),
  });
  if (route === undefined) throw notActionable(`the element cannot take the drag: ${reason ?? 'it never became actionable'}`);
  const before = route.to;
  await touchDrag(step.context, step.budget, window, route, {
    holdMs: DRAG_HOLD_MS,
    target: () =>
      dropPoint().catch((cause: unknown) => {
        if (window.page.isClosed()) return before;
        throw cause;
      }),
  });
}

async function swipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  if (step.context.touchscreen) return touchSwipeNode(step, action);
  const point = await actionablePoint(step, false);
  const box = await contentBox(step);
  if (box === undefined) throw notActionable('the element has no box on screen to swipe');
  await swipe(step.budget, step.window, point, box, action);
}

async function touchSwipeNode(step: Step, action: ActionOf<'swipe'>): Promise<void> {
  const { devtools, window, backendNodeId } = step;
  const vertical = action.direction === 'up' || action.direction === 'down';
  const planned = Math.ceil(action.distance / MAX_DRAG_SHARE);
  let reason: string | undefined;
  let split: { readonly route: SwipePath; readonly drags: number } | undefined;
  let covered = false;
  let viewport: Size = { width: 0, height: 0 };
  let zoom = 1;
  const totalOf = (box: Box): number => (vertical ? box.height : box.width) * action.distance;
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      const state = await devtools.callOn(window.page, backendNodeId, 'checkEnabled', false);
      if (!state.ok) {
        reason = state.reason;
        return false;
      }
      if (covered) await devtools.callOn(window.page, backendNodeId, 'scrollIntoView');
      else await window.page.session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => devtools.callOn(window.page, backendNodeId, 'scrollIntoView'));
      const still = await checkStable(step, reason);
      if (!still.ok) {
        reason = still.reason;
        return false;
      }
      const box = await contentBox(step);
      const shown = await devtools.visibleBox(window.page, backendNodeId);
      if (box === undefined || shown === null) {
        reason = 'it has no box on screen to swipe';
        return false;
      }
      viewport = await window.page.evaluate(viewportSize);
      zoom = await zoomOf(window);
      const total = totalOf(box);
      const pathOf = (scroll: number): SwipePath | undefined => touchSwipePath(shown, scroll, action.direction, viewport, zoom);
      const first = pathOf(total / planned);
      split = first === undefined ? undefined : touchSwipeDrags(first, total, planned, zoom, pathOf);
      if (split === undefined) {
        reason = `it has too little room on screen to swipe ${action.direction}`;
        return false;
      }
      const hit = await devtools.callOn(window.page, backendNodeId, 'hitTest', split.route.from.x, split.route.from.y);
      covered = !hit.ok;
      if (!hit.ok) reason = `the swipe cannot start on it: ${hit.reason}`;
      return hit.ok;
    },
    onTimeout: () => notActionable(`the element cannot take the swipe: ${reason ?? 'it never became actionable'}`),
  });
  if (split === undefined) throw notActionable(`the element cannot take the swipe: ${reason ?? 'it never became actionable'}`);
  const { drags } = split;
  await touchSwipe(step.context, step.budget, window, split.route, drags, action.durationMs, panStart(zoom), async () => {
    try {
      const box = await contentBox(step);
      const shown = await devtools.visibleBox(window.page, backendNodeId);
      const next = box === undefined || shown === null ? undefined : touchSwipePath(shown, totalOf(box) / drags, action.direction, viewport, zoom);
      if (next === undefined) return undefined;
      return (await devtools.callOn(window.page, backendNodeId, 'hitTest', next.from.x, next.from.y)).ok ? next : undefined;
    } catch (cause) {
      if (isGone(cause) && !tornDown(cause)) return undefined;
      throw cause;
    }
  });
}

async function click(budget: Budget, window: AppWindow, at: ViewportPoint, options: { readonly clickCount?: number; readonly button?: MouseButton; readonly modifiers?: readonly string[] }): Promise<void> {
  const { clickCount = 1, button = 'left', modifiers = [] } = options;
  await closingOwnWindow(budget, window, () => withModifiers(budget, window, modifiers, () => budget.send(() => window.page.mouse.click(at.x, at.y, button, clickCount))));
}

async function closingOwnWindow(budget: Budget, window: AppWindow, input: () => Promise<void>): Promise<void> {
  const { page } = window;
  const navigations = page.documentNavigations;
  await checkOpen(budget, window);
  try {
    await input();
  } catch (cause) {
    if (budget.call.signal.aborted || cause instanceof EngineError) throw cause;
    const closed = page.isClosed() || closedWindow(cause);
    if (closed && (await closedAlone(page, budget, navigations))) return;
    throw cause;
  }
}

async function checkOpen(budget: Budget, window: AppWindow): Promise<void> {
  const navigations = window.page.documentNavigations;
  if (await windowOpen(budget, window.page)) return;
  await closedBeforeInput(budget, window, navigations, 'the window closed before the input was sent');
}

async function closedBeforeInput(budget: Budget, window: AppWindow, navigations: number, message: string): Promise<never> {
  if (await closedAlone(window.page, budget, navigations)) throw closedScreen(budget.call.screenId ?? screenId(window));
  throw invalidState(message);
}

async function windowOpen(budget: Budget, page: PageTarget): Promise<boolean> {
  if (page.isClosed() || page.session.isDetached()) return false;
  const probeMs = Math.min(OPEN_CHECK_MS, Math.floor(budget.deadline.remaining() / 4));
  const open =
    probeMs > 0
      ? await answerWithin(
          page.session.send('Runtime.evaluate', { expression: '!window.closed', returnByValue: true }).then(
            ({ result }) => result.value === true,
            (cause: unknown) => {
              if (closedWindow(cause)) return false;
              throw cause;
            },
          ),
          probeMs,
        )
      : undefined;
  return open !== false && !page.isClosed() && !page.session.isDetached();
}

export async function closedAlone(page: PageTarget, budget: Budget, navigations: number): Promise<boolean> {
  const { signal } = budget.call;
  if (signal.aborted) return false;
  const stops: (() => void)[] = [];
  try {
    if (!page.isClosed() && !page.isCrashed() && (page.documentNavigations === navigations || page.session.isDetached())) {
      await answerWithin(
        new Promise<void>((resolve) => {
          const done = (): void => resolve();
          stops.push(page.on('close', done), page.on('navigate', done), page.on('crash', done));
          signal.addEventListener('abort', done, { once: true });
          stops.push(() => signal.removeEventListener('abort', done), page.session.onConnectionClose(done));
          page.session.send('Runtime.evaluate', { expression: '!window.closed', returnByValue: true }).then(({ result }) => {
            if (result.value === true) done();
          }, () => undefined);
        }),
        budget.deadline.remaining(),
      );
    }
  } finally {
    for (const stop of stops) stop();
  }
  if (signal.aborted) return false;
  return (await answerWithin(page.closedAlone(), budget.deadline.remaining())) === true;
}

async function hover(budget: Budget, window: AppWindow, at: ViewportPoint): Promise<void> {
  await budget.send(() => window.page.mouse.move(at.x, at.y));
}

async function longPress(budget: Budget, window: AppWindow, at: ViewportPoint, durationMs = LONG_PRESS_MS): Promise<void> {
  const { mouse } = window.page;
  await budget.send(() => mouse.move(at.x, at.y));
  await budget.send(() => mouse.down('left', 1, { local: true }));
  const held = Math.min(durationMs, Math.max(0, budget.deadline.remaining() - RELEASE_MARGIN_MS));
  try {
    await sleep(held, budget.call.signal);
  } finally {
    await mouse.up('left', 1, { local: true });
  }
  budget.check();
  if (held < durationMs) throw new EngineError('OPERATION_TIMEOUT', `the press was released after ${Math.round(held)}ms of ${durationMs}ms: the step's timeout ran out`, { retryable: false });
}

async function drag(budget: Budget, window: AppWindow, from: ViewportPoint, target: () => Promise<ViewportPoint>, durationMs?: number): Promise<void> {
  const { mouse } = window.page;
  await budget.send(() => mouse.move(from.x, from.y));
  await budget.send(() => mouse.down('left', 1, { local: true }));
  try {
    const to = await target();
    const steps = durationMs === undefined ? 2 : Math.max(2, Math.round(durationMs / FRAME_MS));
    for (let step = 1; step <= steps; step += 1) {
      await budget.send(() => mouse.move(Math.round(from.x + ((to.x - from.x) * step) / steps), Math.round(from.y + ((to.y - from.y) * step) / steps)));
      if (durationMs !== undefined) await sleep(durationMs / steps, budget.call.signal);
    }
    await budget.send(() => mouse.move(to.x, to.y));
  } finally {
    await mouse.up('left', 1, { local: true });
  }
}

async function swipe(budget: Budget, window: AppWindow, at: ViewportPoint, box: Size, action: { readonly direction: ScrollDirection; readonly distance: number }): Promise<void> {
  const { direction } = action;
  const vertical = direction === 'up' || direction === 'down';
  const extent = vertical ? box.height : box.width;
  const distance = Math.max(1, Math.round(extent * action.distance * (await zoomOf(window))));
  const delta = direction === 'up' || direction === 'left' ? -distance : distance;
  const deltaX = vertical ? 0 : delta;
  const deltaY = vertical ? delta : 0;
  await budget.send(() => window.page.mouse.move(at.x, at.y));
  await sendWheel(budget, window, deltaX, deltaY);
}

async function touchGesture(
  budget: Budget,
  window: AppWindow,
  modifiers: readonly string[],
  gesture: (touch: Touch) => Promise<void>,
  { waitFrame = true, generation }: { readonly waitFrame?: boolean; readonly generation?: number } = {},
): Promise<boolean> {
  const { page } = window;
  if (page.touchEmulationError !== undefined) throw page.touchEmulationError;
  const navigations = page.documentNavigations;
  if (generation === undefined) {
    await checkOpen(budget, window);
  } else {
    const open = await windowOpen(budget, page);
    if (!open || page.isClosed() || page.isCrashed() || page.generation !== generation) return false;
  }
  const cut = (): EngineError => new EngineError('OPERATION_TIMEOUT', 'the touch was cancelled before it ended: the step timed out', { retryable: false });
  let releaseModifiers: () => Promise<void> = () => Promise.resolve();
  let inTouch = false;
  let gestureStopped = false;
  const touch: Touch = async (at, held, startAt) => {
    budget.check();
    if (gestureStopped) throw cut();
    if (page.isClosed()) {
      if (budget.sent) throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the window closed after the gesture had sent input, before its next touch', { retryable: false });
      await closedBeforeInput(budget, window, navigations, 'the window closed before the finger went down');
    }
    if (page.touchEmulationError !== undefined) throw page.touchEmulationError;
    inTouch = true;
    let started: number | undefined;
    let stopped = false;
    let lifting: Promise<void> | undefined;
    const ownsTouch = (): boolean => started !== undefined && started === page.touchscreen.started;
    const cancel = (): Promise<void> => (ownsTouch() ? page.touchscreen.cancel() : Promise.resolve());
    const lift = (cancelling: boolean): Promise<void> => {
      if (lifting === undefined && started !== undefined) {
        lifting = cancelling
          ? cancel()
          : (ownsTouch() ? page.touchscreen.end() : Promise.resolve()).catch(async (cause: unknown) => {
              await cancel().catch(() => undefined);
              throw cause;
            });
      }
      return lifting ?? Promise.resolve();
    };
    const stop = (): void => {
      stopped = true;
      gestureStopped = true;
      void lift(true).catch(() => undefined);
      void releaseModifiers().catch(() => undefined);
    };
    const going = (): void => {
      budget.check();
      if (stopped || (started !== undefined && !ownsTouch())) throw cut();
    };
    const disarm = stopBeforeEnd(budget, stop);
    try {
      await budget.send(() => {
        const sent = page.touchscreen.start(at.x, at.y, startAt);
        started = page.touchscreen.started;
        return sent;
      });
      going();
      await held?.(going);
      going();
      await lift(false);
    } catch (cause) {
      await lift(true).catch(() => undefined);
      throw cause;
    } finally {
      inTouch = false;
      disarm();
    }
  };
  const stopBeforeTouch = (): void => {
    if (!inTouch) {
      gestureStopped = true;
      void releaseModifiers().catch(() => undefined);
    }
  };
  try {
    await withModifiers(
      budget,
      window,
      modifiers,
      async () => {
        if (gestureStopped) throw cut();
        await gesture(touch);
      },
      (release) => {
        releaseModifiers = release;
        return modifiers.length > 0 ? stopBeforeEnd(budget, stopBeforeTouch) : () => undefined;
      },
    );
  } catch (cause) {
    const windowGone = page.isClosed() || closedWindow(cause);
    if (budget.sent && !budget.call.signal.aborted && windowGone && (await closedAlone(page, budget, navigations))) return true;
    throw cause;
  }

  if (waitFrame) await answerWithin(page.evaluate(nextFrame), budget.deadline.remaining() - RELEASE_MARGIN_MS);
  return true;
}

async function holdFinger(budget: Budget, ms: number): Promise<void> {
  const left = budget.deadline.remaining() - RELEASE_MARGIN_MS;
  if (left <= 0) throw new EngineError('OPERATION_TIMEOUT', "the touch was cancelled: the step's timeout ran out", { retryable: false });
  const held = Math.min(ms, left);
  await sleep(held, budget.call.signal);
  if (held < ms) throw new EngineError('OPERATION_TIMEOUT', `the touch was cancelled after ${Math.round(held)}ms of ${ms}ms: the step's timeout ran out`, { retryable: false });
}

function stopBeforeEnd(budget: Budget, stop: () => void): () => void {
  const { signal } = budget.call;
  signal.addEventListener('abort', stop, { once: true });
  const left = budget.deadline.remaining();
  const delay = Math.max(0, left - Math.min(RELEASE_MARGIN_MS, left / 4));
  const timer = Number.isFinite(delay) && delay <= MAX_TIMER_MS ? setTimeout(stop, delay) : undefined;
  timer?.unref();
  return () => {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  };
}

async function touchTap(budget: Budget, window: AppWindow, point: () => Promise<ViewportPoint>, count: number, modifiers: readonly string[]): Promise<void> {
  await touchGesture(budget, window, modifiers, async (touch) => {
    const at = await point();
    for (let sent = 0; sent < count; sent += 1) await touch(at);
  });
}

async function touchLongPress(budget: Budget, window: AppWindow, point: () => Promise<ViewportPoint>, durationMs = LONG_PRESS_MS): Promise<void> {
  await touchGesture(budget, window, [], async (touch) => touch(await point(), () => holdFinger(budget, durationMs)));
}

async function touchDrag(
  context: ActionContext,
  budget: Budget,
  window: AppWindow,
  route: SwipePath,
  options: { readonly holdMs?: number; readonly durationMs?: number; readonly pan?: number; readonly waitFrame?: boolean; readonly generation?: number; readonly target?: () => Promise<ViewportPoint> },
): Promise<boolean> {
  const { touchscreen } = window.page;
  const { from } = route;
  const { holdMs, durationMs, pan, waitFrame = true, generation, target } = options;
  const steps = durationMs === undefined ? TOUCH_STEPS : Math.max(2, Math.round(durationMs / FRAME_MS));
  const clock = (context.chromiumMajor ?? 0) >= TOUCH_TIMES_CHROMIUM ? Date.now() - performance.now() : undefined;
  return await touchGesture(budget, window, [], (touch) =>
    touch(from, async (going) => {
      const move = (point: ViewportPoint, at?: number): Promise<void> => {
        going();
        return budget.send(() => touchscreen.move(point.x, point.y, at));
      };
      const replies: Promise<void>[] = [];
      let failed: { readonly cause: unknown } | undefined;
      const send = (point: ViewportPoint, at?: number): void => {
        const reply = move(point, at);
        reply.catch((cause: unknown) => {
          failed ??= { cause };
        });
        replies.push(reply);
      };
      if (holdMs !== undefined) await holdFinger(budget, holdMs);
      const to = target === undefined ? route.to : whole(await target());
      const between = (start: ViewportPoint, count: number): ViewportPoint[] =>
        Array.from({ length: count - 1 }, (_, index) => whole({ x: start.x + ((to.x - start.x) * (index + 1)) / count, y: start.y + ((to.y - start.y) * (index + 1)) / count }));
      const length = Math.hypot(to.x - from.x, to.y - from.y);
      const panned = pan === undefined || pan >= length ? undefined : whole({ x: from.x + ((to.x - from.x) * pan) / length, y: from.y + ((to.y - from.y) * pan) / length });
      const moves = panned === undefined ? between(from, steps) : [panned, ...between(panned, steps - 1)];
      if (durationMs === undefined) {
        const last = moves.pop();
        moves.forEach((point) => send(point));
        await Promise.all(replies);
        await holdFinger(budget, TOUCH_REST_MS);
        if (last !== undefined) await move(last);
        await move(to);
      } else {
        const started = performance.now();
        for (const [index, point] of [...moves, to].entries()) {
          const due = started + (durationMs * (index + 1)) / steps;
          await holdFinger(budget, Math.max(0, due - performance.now()));
          if (failed !== undefined) throw failed.cause;
          send(point, clock === undefined ? undefined : clock + due);
        }
        await Promise.all(replies);
      }
    }, durationMs === undefined || clock === undefined ? undefined : clock + performance.now()),
    { waitFrame, ...(generation === undefined ? {} : { generation }) },
  );
}

function panStart(zoom: number): number {
  return Math.ceil(TOUCH_SLOP_PX / zoom) + 1;
}

async function zoomOf(window: AppWindow): Promise<number> {
  const { cssVisualViewport } = await window.page.session.send('Page.getLayoutMetrics');
  return cssVisualViewport.zoom ?? 1;
}

function touchSwipePath(area: Box | undefined, scroll: number, direction: ScrollDirection, viewport: Size, zoom: number, at?: ViewportPoint): SwipePath | undefined {
  const travel = Math.max(1, Math.round(scroll)) + panStart(zoom);
  const vertical = direction === 'up' || direction === 'down';
  const sign = direction === 'down' || direction === 'right' ? -1 : 1;
  const [dx, dy] = vertical ? [0, sign] : [sign, 0];
  const inside = (value: number, start: number, extent: number): number => Math.min(start + extent - 1, Math.max(start + 1, value));
  const box = area ?? { x: 0, y: 0, ...viewport };
  const from = at ?? whole({ x: inside(box.x + box.width / 2 - (dx * travel) / 2, box.x, box.width), y: inside(box.y + box.height / 2 - (dy * travel) / 2, box.y, box.height) });
  const to = whole({ x: Math.min(viewport.width - 1, Math.max(1, from.x + dx * travel)), y: Math.min(viewport.height - 1, Math.max(1, from.y + dy * travel)) });
  return Math.hypot(to.x - from.x, to.y - from.y) < MIN_TOUCH_SWIPE_PX / zoom ? undefined : { from, to };
}

function touchSwipeDrags(planned: SwipePath, total: number, drags: number, zoom: number, pathOf: (scroll: number) => SwipePath | undefined): { readonly route: SwipePath; readonly drags: number } | undefined {
  const reach = Math.hypot(planned.to.x - planned.from.x, planned.to.y - planned.from.y) - panStart(zoom);
  if (reach >= Math.round(total / drags) - 1) return { route: planned, drags };
  if (reach < MIN_TOUCH_SWIPE_PX / zoom) return undefined;
  const more = Math.max(drags, Math.ceil(total / reach));
  const route = pathOf(total / more);
  return route === undefined ? undefined : { route, drags: more };
}

async function touchSwipeWindow(context: ActionContext, budget: Budget, window: AppWindow, action: SwipeAction, at?: ViewportPoint): Promise<void> {
  const { page } = window;
  const viewport = await page.evaluate(viewportSize);
  const anchor = at ?? whole({ x: viewport.width / 2, y: viewport.height / 2 });
  const planned = Math.ceil(action.distance / MAX_DRAG_SHARE);
  const zoom = await zoomOf(window);
  const target = await page.evaluate(scrollTarget, action.direction, anchor, at === undefined ? { share: action.distance / planned, slop: panStart(zoom) } : null);
  const total = target.extent * action.distance;
  const pathFrom = (from: ViewportPoint, scroll: number): SwipePath | undefined => touchSwipePath(undefined, scroll, action.direction, viewport, zoom, from);
  const initialStart = target.start;
  const first = initialStart === null ? undefined : pathFrom(initialStart, total / planned);
  const split = first === undefined || initialStart === null ? undefined : touchSwipeDrags(first, total, planned, zoom, (scroll) => pathFrom(initialStart, scroll));
  if (split === undefined) throw notActionable(`there is no room on screen to swipe ${action.direction} from there`);
  const { drags } = split;
  const pageOnly = !target.hasContainer && !target.inFrame;
  await touchSwipe(context, budget, window, split.route, drags, action.durationMs, panStart(zoom), async (last) => {
    if (at !== undefined) return last;
    const again = await page.evaluate(scrollTarget, action.direction, anchor, last.from, pageOnly, target.blocked);
    if (target.hasContainer && !again.hasContainer) return undefined;
    if (target.inFrame && !again.inFrame) return undefined;
    return again.start === null ? undefined : pathFrom(again.start, total / drags);
  });
}

async function touchSwipe(context: ActionContext, budget: Budget, window: AppWindow, route: SwipePath, drags: number, durationMs: number, pan: number, next: (last: SwipePath) => Promise<SwipePath | undefined>): Promise<void> {
  const { page } = window;
  const generation = page.generation;
  const needed = drags * durationMs;
  const left = budget.deadline.remaining() - RELEASE_MARGIN_MS;
  if (needed >= left) {
    const short = new EngineError('OPERATION_TIMEOUT', `the swipe's drags take ${needed} ms, but only ${Math.max(0, Math.floor(left))} ms of its timeout remain`, { retryable: false });
    throw new EngineError('OPERATION_TIMEOUT', `${short.message}. Nothing was sent.`, { retryable: false, cause: short });
  }

  const navigations = page.documentNavigations;
  const navigated = (): boolean => !page.isClosed() && !page.isCrashed() && page.generation !== generation;
  const finished = async (sent: number): Promise<boolean> => {
    if (page.isClosed() && !page.isCrashed() && (await closedAlone(page, budget, navigations))) return true;
    if (page.isClosed() || page.isCrashed()) {
      throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the window ${page.isCrashed() ? 'crashed' : 'closed'} after the swipe sent ${sent} of its ${drags} drags`, { retryable: false });
    }
    return navigated();
  };
  const waitForDocumentOrEnd = async (): Promise<void> => {
    if (page.isClosed() || page.isCrashed() || page.generation !== generation) return;
    let stopListening: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      const stops = [page.on('document', resolve), page.on('close', resolve), page.on('crash', resolve)];
      stopListening = () => stops.forEach((stop) => stop());
    });
    try {
      await answerWithin(settled, Math.min(NEW_DOCUMENT_MS, budget.deadline.remaining() - RELEASE_MARGIN_MS));
    } finally {
      stopListening();
    }
  };

  let current = route;
  let sent = 0;
  for (; sent < drags; sent += 1) {
    if (sent > 0) {
      if (await finished(sent)) return;

      let again: SwipePath | undefined;
      try {
        again = await next(current);
      } catch (cause) {
        await waitForDocumentOrEnd();
        if (await finished(sent)) return;
        throw cause;
      }
      if (await finished(sent)) return;
      if (again === undefined) break;
      current = again;

      const remaining = budget.deadline.remaining() - RELEASE_MARGIN_MS;
      if (durationMs >= remaining) {
        const short = `the next takes ${durationMs} ms, but only ${Math.max(0, Math.floor(remaining))} ms of its timeout remain`;
        throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the swipe sent ${sent} of its ${drags} drags, and ${short}. Raise the timeout.`, {
          retryable: false,
          cause: new EngineError('OPERATION_TIMEOUT', `the swipe's ${short}`, { retryable: false }),
        });
      }
    }

    if (!(await touchDrag(context, budget, window, current, { durationMs, pan, waitFrame: false, ...(sent > 0 ? { generation } : {}) }))) {
      await waitForDocumentOrEnd();
      if (await finished(sent)) return;
      throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `the swipe sent ${sent} of its ${drags} drags, and its window closed before the next`, { retryable: false });
    }
  }

  if (await finished(sent)) return;

  const frameWait = new Error('no frame in time');
  const pageEnded = new Error('the window ended during the post-swipe frame wait');
  let stopEnded: () => void = () => undefined;
  const ended = new Promise<never>((_, reject) => {
    const stops = [page.on('crash', () => reject(pageEnded)), page.on('close', () => reject(pageEnded))];
    stopEnded = () => stops.forEach((stop) => stop());
  });
  ended.catch(() => undefined);
  try {
    await withTimeout(Promise.race([page.evaluate(nextFrame), ended]), Math.max(1, budget.deadline.remaining() - RELEASE_MARGIN_MS), () => frameWait);
  } catch (cause) {
    if (await finished(sent)) return;
    if (cause === frameWait) return;
    await waitForDocumentOrEnd();
    if (await finished(sent)) return;
    throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the swipe went out, and its window did not render the frame after it', { retryable: false, cause });
  } finally {
    stopEnded();
  }
}

export async function sendWheel(budget: Budget, window: AppWindow, deltaX: number, deltaY: number): Promise<void> {
  await budget.send(() => window.page.mouse.wheel(deltaX, deltaY));
  await window.page.evaluate(nextFrame);
}

export async function withModifiers(budget: Budget, window: AppWindow, modifiers: readonly string[], input: () => Promise<void>, arm?: (release: () => Promise<void>) => () => void): Promise<void> {
  const { keyboard } = window.page;
  const held: string[] = [];
  const pinned: string[] = [];
  const releaseAll = async (): Promise<void> => {
    for (const modifier of pinned) keyboard.unpinModifier(modifier);
    await Promise.all(held.toReversed().map((modifier) => keyboard.up(modifier, { local: true })));
  };
  let released: Promise<void> | undefined;
  const release = (): Promise<void> => (released ??= releaseAll());
  let failed: { readonly cause: unknown } | undefined;
  const disarm = arm?.(release);
  try {
    for (const modifier of modifiers) {
      if (released !== undefined) break;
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
    budget.check();
    await input();
  } catch (cause) {
    failed = { cause };
  }
  disarm?.();
  await release().catch((cause: unknown) => {
    failed ??= { cause };
  });
  if (failed !== undefined) throw failed.cause;
}

export function keyChord(key: string): { readonly key: string; readonly modifiers: readonly string[] } {
  const parsed = parseKey(key);
  if (parsed === undefined) throw unsupported(`${JSON.stringify(key)} is not a key of the contract grammar`);
  const name = parsed.key.kind === 'char' ? parsed.key.char : parsed.key.name;
  if (!hasKey(name)) {
    throw unsupported(`the keyboard cannot press ${JSON.stringify(name)}: only named keys and the characters of a US keyboard have a key; type other text with fill or pressSequentially`);
  }
  return { key: name, modifiers: parsed.modifiers };
}
