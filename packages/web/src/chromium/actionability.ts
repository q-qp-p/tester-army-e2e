import { EngineError, pollCondition, sleep, type Deadline, type EngineCall, type ScrollDirection, type ViewportPoint } from '@e2e-dev/core/engine';
import { activeUnder, nextFrame, type NodeOps, type Readiness, type ScrollAlign } from '@e2e-dev/dom';
import { isPreMutationDetached, notActionable, stale } from './errors.ts';
import { newObjectGroup, type CdpPage } from './page.ts';

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NodeTarget {
  readonly page: CdpPage;
  readonly frameId: string;
  readonly registryId: string;
  readonly call: EngineCall;
  readonly deadline: Deadline;
}

export interface ActionableTarget {
  readonly point: ViewportPoint;
  readonly local: ViewportPoint;
  readonly ownBox: Box | null;
}

type ReadinessCheck = { [K in keyof NodeOps]: ReturnType<NodeOps[K]> extends Readiness ? K : never }[keyof NodeOps];

export function op<K extends keyof NodeOps>(
  target: Pick<NodeTarget, 'page' | 'frameId' | 'registryId'> | { readonly page: CdpPage; readonly frameId: string; readonly objectId: string },
  name: K,
  ...args: Parameters<NodeOps[K]>
): Promise<Awaited<ReturnType<NodeOps[K]>>> {
  return 'objectId' in target
    ? target.page.callNodeOp(target.frameId, target.objectId, name, args)
    : target.page.callRegistryOp(target.frameId, target.registryId, name, args);
}

export const ENDED = Symbol('ended');

export async function beforeDeadline<T>(target: NodeTarget, read: Promise<T>): Promise<T | typeof ENDED> {
  read.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<typeof ENDED>((resolve) => {
        timer = setTimeout(() => resolve(ENDED), Math.max(1, target.deadline.remaining()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function waitReady<K extends ReadinessCheck>(target: NodeTarget, check: K, ...args: Parameters<NodeOps[K]>): Promise<void> {
  let reason = '';
  await pollCondition({
    deadline: target.deadline,
    signal: target.call.signal,
    negated: false,
    evaluate: async () => {
      const state = (await op(target, check, ...args)) as Readiness;
      if (!state.ok) {
        if (state.final === true) throw notActionable(`the element cannot take the action: ${state.reason}`);
        reason = state.reason;
        return false;
      }
      if (target.frameId !== target.page.mainFrame && (check === 'checkEditable' || check === 'checkSelect')) {
        const ancestor = await target.page.checkFrameAncestors(target.frameId);
        if (!ancestor.ok) {
          reason = ancestor.reason;
          return false;
        }
      }
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
}

export async function waitFrameShown(target: NodeTarget, stillMatches: () => Promise<void>): Promise<void> {
  if (target.frameId === target.page.mainFrame) return;
  let reason = '';
  await pollCondition({
    deadline: target.deadline,
    signal: target.call.signal,
    negated: false,
    evaluate: async () => {
      await op(target, 'box');
      await stillMatches();
      const shown = await target.page.checkFrameAncestors(target.frameId, false);
      if (!shown.ok) reason = shown.reason;
      return shown.ok;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
}

export const RETRY_ALIGNS: readonly ScrollAlign[] = ['end', 'center', 'start'];

const COVERED_ALIGNS: readonly (ScrollAlign | undefined)[] = [undefined, ...RETRY_ALIGNS];

const COVERED_WAITS_MS: readonly number[] = [0, 20, 100, 100, 500];

export function whole(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

export function hundredths(point: ViewportPoint): ViewportPoint {
  return { x: Math.trunc(point.x * 100) / 100, y: Math.trunc(point.y * 100) / 100 };
}

interface PlacedPoint {
  readonly point: ViewportPoint;
  readonly hit: boolean;
  readonly boxes: readonly { readonly left: number; readonly top: number; readonly width: number; readonly height: number }[];
  readonly animated: boolean;
  readonly ancestorFrameIds: readonly string[];
}

export async function toPage(page: CdpPage, frameId: string, point: ViewportPoint, scrollAlign?: ScrollAlign): Promise<PlacedPoint> {
  if (frameId === page.mainFrame) return { point, hit: true, boxes: [], animated: false, ancestorFrameIds: [] };
  const offset = await page.frameOffset(frameId, point, scrollAlign);
  if (offset === undefined) throw stale('the frame the element is in went away');
  return {
    point: { x: point.x + offset.x, y: point.y + offset.y },
    hit: offset.hit,
    boxes: offset.boxes,
    animated: offset.animated,
    ancestorFrameIds: offset.ancestorFrameIds,
  };
}

function frameMoved(before: PlacedPoint, after: PlacedPoint): boolean {
  if (before.point.x !== after.point.x || before.point.y !== after.point.y) return true;
  if (before.boxes.length !== after.boxes.length) return true;
  for (let index = 0; index < before.boxes.length; index += 1) {
    const a = before.boxes[index]!;
    const b = after.boxes[index]!;
    if (a.left !== b.left || a.top !== b.top || a.width !== b.width || a.height !== b.height) return true;
  }
  return false;
}

export async function waitFrames(page: CdpPage, frameIds: readonly string[]): Promise<void> {
  await Promise.all(frameIds.map((id) => page.evaluateEngineWorld<void>(id, nextFrame).catch(() => undefined)));
}

export async function actionableTarget(
  target: NodeTarget,
  enabled: boolean | { readonly swipe: ScrollDirection },
  { scroll = true, followFrame = false, missed = 'it never became actionable' }: { readonly scroll?: boolean; readonly followFrame?: boolean; readonly missed?: string } = {},
): Promise<ActionableTarget> {
  let reason = missed;
  let found: ActionableTarget | undefined;
  let covered = false;
  let retries = 0;
  let frameRetries = 0;
  let frameScrolled = false;
  const scrollsFrameFirst = scroll && typeof enabled !== 'object' && target.frameId !== target.page.mainFrame;
  const probe = async (): Promise<ActionableTarget | string> => {
    let align: ScrollAlign | undefined;
    if (covered && scroll) {
      retries += 1;
      const pause = Math.min(COVERED_WAITS_MS[Math.min(retries, COVERED_WAITS_MS.length) - 1]!, target.deadline.remaining());
      if (pause > 0) await sleep(pause, target.call.signal).catch(() => undefined);
      if (target.call.signal.aborted) return reason;
      align = COVERED_ALIGNS[retries % COVERED_ALIGNS.length];
    }
    covered = false;
    const alignment = align === undefined ? [] as const : [align] as const;
    if (scrollsFrameFirst && align === undefined && frameRetries === 0) {
      const shown = await beforeDeadline(target, scrollIntoFrameView(target));
      if (shown === ENDED || target.call.signal.aborted) return reason;
    }
    if (typeof enabled !== 'object') {
      const still = await beforeDeadline(target, op(target, 'stableBox'));
      if (still === ENDED || target.call.signal.aborted) return reason;
      if (still.box === null) return 'it has no box on screen (hidden, or empty)';
      if (still.moving) return 'it is still moving';
    }
    const check = typeof enabled === 'object'
      ? op(target, 'swipeBox', enabled.swipe === 'up' || enabled.swipe === 'down', ...alignment)
      : op(target, 'probeActionable', enabled, scroll, ...alignment);
    const probed = await beforeDeadline(target, check);
    if (probed === ENDED || target.call.signal.aborted) return reason;
    if (!probed.ok && probed.final) throw notActionable(`the element cannot take the action: ${probed.reason}`);
    const viewed = typeof enabled === 'object' ? undefined : await beforeDeadline(target, aimFrameInPage(target, probed));
    if (viewed === ENDED || target.call.signal.aborted) return reason;
    let checked: { readonly point: ViewportPoint; readonly ownBox: Box | null };
    if (viewed !== undefined) {
      checked = viewed;
    } else if (probed.ok) {
      checked = probed;
      if (probed.turned !== undefined) {
        const aimed = await beforeDeadline(target, aimAtQuads(target, probed.turned));
        if (aimed === ENDED || target.call.signal.aborted) return reason;
        if (typeof aimed === 'string') {
          covered = true;
          return aimed;
        }
        if (aimed !== undefined) checked = aimed;
      }
    } else {
      covered = probed.covered === true || probed.outside === true;
      if (probed.turned === undefined) return probed.reason;
      const aimed = await beforeDeadline(target, aimAtQuads(target, probed.turned));
      if (aimed === ENDED || target.call.signal.aborted) return reason;
      if (typeof aimed !== 'object') return probed.reason;
      covered = false;
      checked = aimed;
    }
    if (target.frameId === target.page.mainFrame) {
      return { point: hundredths(checked.point), local: checked.point, ownBox: checked.ownBox };
    }
    const scrollUncoveredFrame = async (): Promise<string> => {
      if (!scroll) return 'the frame it is in is hidden, or something covers the frame there';
      const frameAlign: ScrollAlign = frameRetries === 0 ? 'center' : RETRY_ALIGNS[(frameRetries - 1) % RETRY_ALIGNS.length]!;
      frameRetries += 1;
      await beforeDeadline(target, toPage(target.page, target.frameId, checked.point, frameAlign));
      frameScrolled = true;
      covered = true;
      return 'the frame it is in is hidden, or something covers the frame there';
    };
    let local = checked.point;
    let ownBox = checked.ownBox;
    let first = await beforeDeadline(target, toPage(target.page, target.frameId, local));
    if (first === ENDED || target.call.signal.aborted) return reason;
    if (!first.hit && (frameRetries > 0 || !scroll)) {
      const shown = await beforeDeadline(target, aimInPageView(target, local, first.point));
      if (shown === ENDED || target.call.signal.aborted) return reason;
      if (shown !== undefined) ({ local, ownBox, placed: first } = shown);
    }
    if (!first.hit) return scrollUncoveredFrame();
    if (typeof enabled === 'object' || followFrame) {
      return { point: hundredths(first.point), local, ownBox };
    }
    const framesToTick = [...first.ancestorFrameIds, target.frameId];
    const ticked = await beforeDeadline(target, waitFrames(target.page, framesToTick));
    if (ticked === ENDED || target.call.signal.aborted) return reason;
    const second = await beforeDeadline(target, toPage(target.page, target.frameId, local));
    if (second === ENDED || target.call.signal.aborted) return reason;
    if (!second.hit) return scrollUncoveredFrame();
    const justScrolled = frameScrolled;
    frameScrolled = false;
    if (frameMoved(first, second)) return 'the frame it is in is still moving';
    let settled = second;
    if (justScrolled || first.animated || second.animated) {
      const tickedAgain = await beforeDeadline(target, waitFrames(target.page, framesToTick));
      if (tickedAgain === ENDED || target.call.signal.aborted) return reason;
      const third = await beforeDeadline(target, toPage(target.page, target.frameId, local));
      if (third === ENDED || target.call.signal.aborted) return reason;
      if (!third.hit) return scrollUncoveredFrame();
      if (frameMoved(second, third)) return 'the frame it is in is still moving';
      settled = third;
    }
    return { point: hundredths(settled.point), local, ownBox };
  };
  await pollCondition({
    deadline: target.deadline,
    signal: target.call.signal,
    negated: false,
    evaluate: async () => {
      const answer = await probe();
      if (typeof answer === 'string') {
        reason = answer;
        return false;
      }
      found = answer;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
  if (found === undefined) throw notActionable(`the element cannot take the action: ${reason}`);
  return found;
}

async function aimInPage(target: NodeTarget, offset: ViewportPoint, pageOnly: boolean): Promise<ReturnType<NodeOps['aimWithin']>> {
  const view = await target.page.viewportSize();
  return op(target, 'aimWithin', -offset.x, -offset.y, view.width - offset.x, view.height - offset.y, pageOnly);
}

async function aimFrameInPage(target: NodeTarget, probed: ReturnType<NodeOps['aimWithin']>): Promise<{ readonly point: ViewportPoint; readonly ownBox: Box | null } | undefined> {
  if (target.frameId === target.page.mainFrame || probed.turned !== undefined) return undefined;
  if (!probed.ok && probed.covered !== true) return undefined;
  const offset = await target.page.frameOffset(target.frameId);
  if (offset === undefined) throw stale('the frame the element is in went away');
  if (offset.scaled) return undefined;
  const aimed = await aimInPage(target, offset, true);
  if (!aimed.ok) return undefined;
  const shown = await toPage(target.page, target.frameId, aimed.point);
  return shown.hit ? aimed : undefined;
}

async function aimInPageView(target: NodeTarget, local: ViewportPoint, placed: ViewportPoint): Promise<{ readonly local: ViewportPoint; readonly ownBox: Box | null; readonly placed: PlacedPoint } | undefined> {
  const aimed = await aimInPage(target, { x: placed.x - local.x, y: placed.y - local.y }, false);
  if (!aimed.ok || (aimed.point.x === local.x && aimed.point.y === local.y)) return undefined;
  const shown = await toPage(target.page, target.frameId, aimed.point);
  return shown.hit ? { local: aimed.point, ownBox: aimed.ownBox, placed: shown } : undefined;
}

async function scrollIntoFrameView(target: NodeTarget): Promise<void> {
  const frame = target.page.frame(target.frameId);
  if (frame === undefined) return;
  const objectGroup = newObjectGroup();
  try {
    const objectId = await target.page.resolveRegistryId(target.frameId, target.registryId, objectGroup);
    if (target.call.signal.aborted || target.deadline.expired()) return;
    await frame.session.send('DOM.scrollIntoViewIfNeeded', { objectId });
  } catch {
  } finally {
    target.page.releaseGroup(target.frameId, objectGroup);
  }
}

async function aimAtQuads(target: NodeTarget, view: { readonly width: number; readonly height: number }): Promise<{ readonly point: ViewportPoint; readonly ownBox: Box | null } | string | undefined> {
  for (const quad of await target.page.contentQuads(target.frameId, target.registryId)) {
    const shown = clipToView(quad, view);
    if (polygonArea(shown) <= 0.99) continue;
    const point = hundredths({ x: shown.reduce((sum, { x }) => sum + x, 0) / shown.length, y: shown.reduce((sum, { y }) => sum + y, 0) / shown.length });
    const hit = await op(target, 'hitTest', point.x, point.y);
    if (!hit.ok) return hit.reason;
    return { point, ownBox: await op(target, 'box') };
  }
  return undefined;
}

function clipToView(quad: readonly number[], view: { readonly width: number; readonly height: number }): ViewportPoint[] {
  let polygon: ViewportPoint[] = [];
  for (let index = 0; index + 1 < quad.length; index += 2) polygon.push({ x: quad[index]!, y: quad[index + 1]! });
  const edges = [['x', 0, 1], ['x', view.width, -1], ['y', 0, 1], ['y', view.height, -1]] as const;
  for (const [axis, edge, inward] of edges) {
    const input = polygon;
    polygon = [];
    for (let index = 0; index < input.length; index += 1) {
      const a = input[index]!;
      const b = input[(index + 1) % input.length]!;
      const aInside = inward * (a[axis] - edge) >= 0;
      const bInside = inward * (b[axis] - edge) >= 0;
      if (aInside !== bInside) {
        const t = (edge - a[axis]) / (b[axis] - a[axis]);
        polygon.push(axis === 'x' ? { x: edge, y: a.y + t * (b.y - a.y) } : { x: a.x + t * (b.x - a.x), y: edge });
      }
      if (bInside) polygon.push(b);
    }
  }
  return polygon;
}

function polygonArea(polygon: readonly ViewportPoint[]): number {
  let twice = 0;
  for (let index = 0; index < polygon.length; index += 1) {
    const a = polygon[index]!;
    const b = polygon[(index + 1) % polygon.length]!;
    twice += a.x * b.y - b.x * a.y;
  }
  return Math.abs(twice) / 2;
}

export async function confirmUnderPointer(target: NodeTarget, found: ActionableTarget, enabled = true, followFrame = false): Promise<void> {
  const missed = await missedUnderPointer(target, found, enabled, followFrame);
  if (missed !== undefined) throw stale(missed);
}

export async function missedUnderPointer(target: NodeTarget, found: ActionableTarget, enabled = true, followFrame = false): Promise<string | undefined> {
  if (target.frameId === target.page.mainFrame) {
    const pressable = await target.page.checkPressable(target.frameId, target.registryId, found.point.x, found.point.y, enabled);
    return pressable.ok ? undefined : `the element moved, was covered, or stopped taking the action as the pointer reached it: ${pressable.reason}`;
  }
  const placed = await toPage(target.page, target.frameId, found.local);
  const now = hundredths(placed.point);
  const moved = now.x !== found.point.x || now.y !== found.point.y;
  if (moved && !followFrame) return 'the frame the element is in moved or was covered as the pointer reached it';
  const local = { x: found.local.x + (found.point.x - placed.point.x), y: found.local.y + (found.point.y - placed.point.y) };
  const pressed = moved ? await toPage(target.page, target.frameId, local) : placed;
  const strays = Math.abs(pressed.point.x - found.point.x) >= 0.01 || Math.abs(pressed.point.y - found.point.y) >= 0.01;
  if (!pressed.hit || strays) return 'the frame the element is in moved or was covered as the pointer reached it';
  const pressable = await target.page.checkPressable(target.frameId, target.registryId, local.x, local.y, enabled);
  return pressable.ok ? undefined : `the element moved, was covered, or stopped taking the action as the pointer reached it: ${pressable.reason}`;
}

const FOCUSED = `function () {
  if (!document.hasFocus()) return undefined;
  const activeUnder = ${activeUnder.toString()};
  const active = activeUnder(document);
  if (active === null) return undefined;
  // Keys to the page itself are lost, unless the page is being edited: the body of an iframe editor is its editing host.
  if ((active === document.body || active === document.documentElement) && active.isContentEditable !== true) return undefined;
  if (active.tagName === 'IFRAME' || active.tagName === 'FRAME') return undefined;
  return active;
}`;

interface FocusedHandle {
  readonly frameId: string;
  readonly objectId: string;
}

async function focusedElement(page: CdpPage, objectGroup: string): Promise<FocusedHandle | undefined> {
  const answers = await Promise.all(
    page
      .frames()
      .filter((frame) => frame.mainWorldId !== undefined)
      .map(async (frame) => {
        try {
          const result = await page.callFunction(frame.frameId, FOCUSED, [], { returnByValue: false, objectGroup });
          return result.objectId === undefined ? undefined : { frameId: frame.frameId, session: frame.session, objectId: result.objectId };
        } catch {
          return undefined;
        }
      }),
  );
  const found = answers.find((answer) => answer !== undefined);
  for (const answer of answers) if (answer !== undefined && answer !== found) page.releaseObject(answer.session, answer.objectId);
  return found === undefined ? undefined : { frameId: found.frameId, objectId: found.objectId };
}

const FOCUS_READS = 3;

export async function requireEditableFocus(page: CdpPage, objectGroup: string, replacing: boolean): Promise<FocusedHandle> {
  for (let read = 1; ; read += 1) {
    const focused = await focusedElement(page, objectGroup);
    if (focused === undefined) throw noEditableFocus();
    let takesText: boolean;
    try {
      takesText = await page.callNodeOp(focused.frameId, focused.objectId, 'takesText', [replacing]);
    } catch (cause) {
      page.releaseGroup(focused.frameId, objectGroup);
      if (read < FOCUS_READS && isPreMutationDetached(cause)) continue;
      throw cause;
    }
    if (takesText) return focused;
    page.releaseGroup(focused.frameId, objectGroup);
    throw noEditableFocus();
  }
}

function noEditableFocus(): EngineError {
  return new EngineError('NOT_ACTIONABLE', 'nothing that takes keystrokes has focus: the typed text would reach no field. Tap the field first, or type into a listed input by id.', { retryable: false });
}
