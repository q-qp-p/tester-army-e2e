import { EngineError, SCROLL_STEP, type EngineCall, type LocatorAction, type ScrollEdge, type ViewportSize } from '@e2e-dev/core/engine';
import { cancelled } from './errors.ts';
import { picksByPosition, resolveExpression } from './locate.ts';
import { scrollBoxAt, scrollBoxOf, scrollerBeside, startClear, type ProjectedNode } from './nodes.ts';
import type { MobileOptions } from './options.ts';
import { bindNode, looksLike, refind, scrolledTo, type NodeBinding, type Screen, type ScreenRead } from './screen.ts';
import { above, clipTo, dragToEdge, EDGE_DIRECTION, regionSignature, showsEdge } from './scroll-to.ts';
import { centreOf, centringDrags, dragWithin, measuresInDp, notActionable, sameRect, sleep, swipeDrags, underKeyboard, type Drag, type InputBudget } from './support.ts';
import type { SurfaceHost } from './surface-rest.ts';
import type { Rect } from './wire.ts';

const LEAST_PROGRESS = 0.05;

export type SwipeAction = Extract<LocatorAction, { kind: 'swipe' }>;

interface EdgeDrag {
  readonly durationMs: number;
  readonly gapMs: number;
}

const SLOW_EDGE_DRAG: EdgeDrag = { durationMs: 300, gapMs: 0 };

const EDGE_DRAG: Readonly<Record<MobileOptions['platform'], EdgeDrag>> = {
  ios: { durationMs: 60, gapMs: 150 },
  android: { durationMs: 32, gapMs: 0 },
};

function goneFromScreen(entry: NodeBinding): EngineError {
  return new EngineError('NODE_STALE', `node ${entry.id} is gone from the screen; re-resolve`, { retryable: true });
}

function scrollRegion(bounds: Rect | undefined, viewport: ViewportSize, read: ScreenRead, target: string): Rect {
  const rect = bounds === undefined ? undefined : clipTo(bounds, viewport);
  if (rect === undefined || rect.width < 1 || rect.height < 1) throw notActionable(`${target} has no bounds on screen to scroll within`);
  const region = above(rect, read.keyboardTop);
  if (region.height < 1) throw notActionable(`the soft keyboard covers ${target}; dismiss it first`);
  return region;
}

function edgeBounds(entry: NodeBinding, { index, read }: Screen, recheck: boolean): Rect | undefined {
  const found = refind(entry, index);
  if (found === undefined) throw goneFromScreen(entry);
  const unchanged = read.complete && read.layout === entry.read.layout && read.keyboardVisible === entry.read.keyboardVisible && sameRect(found.node.rect, entry.node.rect);
  if (recheck && !unchanged) {
    throw new EngineError('NODE_STALE', 'the screen changed after the transition check; re-resolve', { retryable: true });
  }
  return found.node.rect;
}

interface Centring {
  readonly region: Rect;
  readonly drags: readonly Drag[];
}

function isInView({ node: { rect } }: ProjectedNode, region: Rect): boolean {
  return rect !== undefined && rect.y + rect.height > region.y && rect.y < region.y + region.height;
}

function clearOfKeyboard(box: Rect, target: Rect, viewport: ViewportSize, keyboard: Rect | undefined, keyboardTop: number | undefined): Rect {
  const shown = clipTo(target, viewport);
  if (keyboard !== undefined && shown.width > 0) {
    if (shown.x + shown.width <= keyboard.x) {
      const width = Math.min(box.x + box.width, keyboard.x) - box.x;
      if (width >= 1) return { ...box, width };
    }
    if (keyboard.x + keyboard.width <= shown.x) {
      const left = Math.max(box.x, keyboard.x + keyboard.width);
      const width = box.x + box.width - left;
      if (width >= 1) return { ...box, x: left, width };
    }
  }
  return above(box, keyboardTop);
}

export class SurfaceScroll {
  constructor(private readonly host: SurfaceHost) {}

  async fullScreen(operation: EngineCall, input: InputBudget): Promise<Screen> {
    const latest = this.host.settings.interactiveSnapshots ? undefined : this.host.rest.reusable;
    return latest ?? this.host.readScreen(operation, input);
  }

  screenDrags(screen: Screen, action: SwipeAction): Drag[] {
    const bounds = { x: 0, y: 0, ...screen.viewport };
    const container = scrollBoxAt(screen.index, { x: bounds.width / 2, y: bounds.height / 2 }, action.direction);
    const region = scrollRegion(container ?? bounds, screen.viewport, screen.read, 'the screen');
    const drags = swipeDrags(region, action.direction, action.distance);
    return container === undefined ? drags : drags.flatMap((drag) => startClear(drag, region, container.entry, screen.index));
  }

  async swipeNode(target: NodeBinding, action: SwipeAction, input: InputBudget, signal: AbortSignal): Promise<void> {
    const { rect } = target.node;
    if (rect === undefined) throw notActionable(`node ${target.id} has no bounds to swipe within`);
    const region = scrollRegion(rect, target.viewport, target.read, `node ${target.id}`);
    const index = this.host.rest.reusable?.index;
    const scroller = index === undefined ? undefined : refind(target, index);
    const drags = swipeDrags(region, action.direction, action.distance);
    const clear = index === undefined || scroller === undefined ? drags : drags.flatMap((drag) => startClear(drag, region, scroller, index));
    await this.pan(clear, action.durationMs, input, signal);
  }

  async pan(drags: readonly Drag[], durationMs: number, input: InputBudget, signal: AbortSignal): Promise<void> {
    const driver = this.host.link.requireDriver();
    const needed = drags.length * durationMs;
    const remaining = input.remainingMs();
    if (!input.hasSent && needed >= remaining) {
      const short = new EngineError('OPERATION_TIMEOUT', `the swipe's drags take ${needed} ms, but only ${Math.max(0, Math.floor(remaining))} ms of its timeout remain`, { retryable: false });
      throw new EngineError('OPERATION_TIMEOUT', `${short.message}. Nothing was sent.`, { retryable: false, cause: short });
    }
    for (const { x, y, dx, dy } of drags) {
      if (signal.aborted) throw cancelled('swipe cancelled');
      await input.swipe((call) => driver.swipe({ from: { x, y }, to: { x: x + dx, y: y + dy }, durationMs }, call), durationMs);
    }
  }

  async centre(target: NodeBinding, operation: EngineCall, input: InputBudget): Promise<void> {
    await this.centreDown(target, operation, input);
    await this.centreAcross(target, operation, input);
  }

  private async centreAcross(target: NodeBinding, operation: EngineCall, input: InputBudget): Promise<void> {
    const { rest } = this.host;
    let last = Infinity;
    for (;;) {
      const screen = await this.fullScreen(operation, input);
      const [found] = this.placesOf(target, screen);
      if (found?.node.rect === undefined) return;
      const point = centreOf(found.node.rect);
      const scroller = scrollerBeside(point, found, screen.viewport.width, screen.keyboard);
      if (scroller !== undefined && bindNode(scroller, screen).aim?.blocked === 'covered') return;
      const box = scroller?.node.rect;
      const region = box === undefined ? undefined : above(clipTo(box, screen.viewport), screen.read.keyboardTop);
      if (region === undefined || region.width < 1 || region.height < 1) return;
      const offset = point.x - (region.x + region.width / 2);
      if (last - Math.abs(offset) < region.width * LEAST_PROGRESS) return;
      last = Math.abs(offset);
      await this.pan(swipeDrags(region, offset > 0 ? 'right' : 'left', Math.min(last / region.width, 1)), SCROLL_STEP.durationMs, input, operation.signal);
      rest.noteGesture(operation);
      await rest.settleScreen(input, operation.signal);
    }
  }

  private async centreDown(target: NodeBinding, operation: EngineCall, input: InputBudget): Promise<void> {
    const { rest } = this.host;
    let screen = await this.fullScreen(operation, input);
    let found = refind(target, screen.index);
    if (found === undefined) throw goneFromScreen(target);
    const entry = bindNode(found, screen, target.locatedBy);
    let centring = this.centring(found, screen);
    if (centring === undefined) {
      if (this.host.options.platform === 'ios' && found.behindKeyboard) throw notActionable(underKeyboard(`node ${target.id}`));
      return;
    }
    if (centring.drags.length === 0 && isInView(found, centring.region)) return;
    for (;;) {
      const { region, drags } = centring;
      const before = regionSignature(screen.index, region);
      if (drags.length > 0) {
        await this.pan(drags, SCROLL_STEP.durationMs, input, operation.signal);
        rest.noteGesture(operation);
        await rest.settleScreen(input, operation.signal);
        screen = await this.fullScreen(operation, input);
      }
      const places = this.placesOf(entry, screen);
      if (places.some((place) => isInView(place, region))) return;
      [found] = places;
      if (found === undefined && !screen.read.complete) return;
      centring = found === undefined ? undefined : this.centring(found, screen);
      if (centring === undefined && found?.node.rect !== undefined && scrollBoxOf(found, screen.viewport.height, screen.keyboard) === undefined) {
        if (this.host.options.platform === 'ios' && found.behindKeyboard) throw notActionable(underKeyboard(`node ${target.id}`));
        return;
      }
      if (centring === undefined || regionSignature(screen.index, region) === before) {
        throw notActionable(`node ${target.id} is still out of view after its container was scrolled`);
      }
    }
  }

  private placesOf(entry: NodeBinding, { index }: Screen): readonly ProjectedNode[] {
    const { locatedBy } = entry;
    if (locatedBy === undefined || picksByPosition(locatedBy)) return scrolledTo(entry, index, () => true);
    const matches = resolveExpression(locatedBy, index, this.host.options.platform);
    const [match] = matches.length === 1 ? matches : [];
    if (match !== undefined && looksLike(entry, match)) return matches;
    const places = scrolledTo(entry, index, (survivor) => matches.includes(survivor));
    return places.length === 0 && match !== undefined ? matches : places;
  }

  private centring(found: ProjectedNode, screen: Screen): Centring | undefined {
    const { options } = this.host;
    const { rect } = found.node;
    if (rect === undefined) return undefined;
    const container = scrollBoxOf(found, screen.viewport.height, screen.keyboard);
    if (container === undefined) return undefined;
    const region = clearOfKeyboard(clipTo(container, screen.viewport), rect, screen.viewport, screen.keyboard, screen.read.keyboardTop);
    if (region.width < 1 || region.height < 1) return undefined;
    const visible = {
      ...region,
      hiddenAbove: container.hiddenAbove || region.y > container.y + 1,
      hiddenBelow: container.hiddenBelow || region.y + region.height < container.y + container.height - 1,
    };
    const androidUnit = measuresInDp(options) ? 'dp' : 'px';
    const covered = container.hittable && bindNode(found, screen).aim?.blocked === 'covered';
    const drags = centringDrags(rect, visible, options.platform === 'ios' ? 'points' : androidUnit, covered);
    return { region, drags: drags.flatMap((drag) => startClear(drag, region, container.entry, screen.index)) };
  }

  async toEdge(entry: NodeBinding | undefined, edge: ScrollEdge, operation: EngineCall, input: InputBudget, recheck = false): Promise<void> {
    const { options: { platform }, link, rest } = this.host;
    const { signal } = operation;
    const driver = link.requireDriver();
    const first = await this.host.readScreen(operation, input);
    const bounds = entry === undefined ? { x: 0, y: 0, ...first.viewport } : edgeBounds(entry, first, recheck);
    const region = scrollRegion(bounds, first.viewport, first.read, entry === undefined ? 'the screen' : `node ${entry.id}`);
    const signature = ({ index, read }: Screen): string | undefined => (read.complete ? regionSignature(index, region) : undefined);
    const direction = EDGE_DIRECTION[edge];
    const drag = dragWithin(region, direction, 0.5);
    const scroller = entry === undefined ? scrollBoxAt(first.index, drag, direction)?.entry : refind(entry, first.index);
    const shownPart = scroller?.node.rect === undefined ? region : above(clipTo(scroller.node.rect, first.viewport), first.read.keyboardTop);
    const [clear = drag] = scroller === undefined ? [] : startClear(drag, shownPart, scroller, first.index);
    const { x, y, dx, dy } = clear;
    const { seesFrames } = link;
    const { durationMs, gapMs } = seesFrames ? EDGE_DRAG[platform] : SLOW_EDGE_DRAG;
    const swipe = { from: { x, y }, to: { x: x + dx, y: y + dy }, durationMs };
    let shown = first;
    const frames = {
      cameToRest: (limitMs: number) => rest.cameToRestAtEdge(limitMs, input),
      showsEdge: () => showsEdge(shown.index, region, edge),
    };
    await dragToEdge({
      holdMs: durationMs + gapMs,
      dragLength: Math.max(Math.abs(dx), Math.abs(dy)),
      springs: platform === 'ios',
      drag: async (count) => {
        for (let sent = 0; sent < count; sent += 1) {
          if (signal.aborted) throw cancelled('scrollTo cancelled');
          await input.swipe((call) => driver.swipe(swipe, call), durationMs);
          if (gapMs > 0) await sleep(gapMs, signal);
        }
      },
      read: async () => {
        shown = await this.host.readScreen(operation, input);
        return signature(shown);
      },
      ...(seesFrames ? { frames } : {}),
      remainingMs: () => input.remainingMs(),
      wait: (ms) => sleep(ms, signal),
    }, signature(first));
  }
}
