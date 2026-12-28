import { raceAbort, type EngineCall, type LocatorAction, type NodeRef, type PointerAction, type ViewportPoint } from '@e2e-dev/core/engine';
import { MAX_TAP_COUNT, pointerInteraction } from './actions.ts';
import type { OpenMobileDriver } from './driver.ts';
import { staleOr } from './errors.ts';
import { sendSoftKey, softKey } from './keyboard.ts';
import type { NodeBinding, Screen } from './screen.ts';
import { contains, notActionable, shownViewport, underKeyboard, unsupported, type InputBudget } from './support.ts';
import { NodeAction, refuseFill } from './surface-node-action.ts';
import type { SurfaceHost } from './surface-rest.ts';
import { SurfaceScroll, type SwipeAction } from './surface-scroll.ts';
import { DEFAULT_TRANSITION_MS } from './surface-settings.ts';

const KEYBOARD_GUARDED: ReadonlySet<PointerAction['kind']> = new Set(['tap', 'doubleTap', 'longPress']);

type ScreenAction = SwipeAction | Extract<LocatorAction, { kind: 'scrollTo' }>;

function refuseKeyboard(what: string, point: ViewportPoint, { capture: { raw }, keyboard, viewport }: Screen): void {
  const placed = keyboard !== undefined && keyboard.width > 0 && keyboard.height > 0;
  if (placed && contains(keyboard, point)) throw notActionable(underKeyboard(what));
  if (raw.keyboard.state === 'unknown') {
    throw notActionable(`${what} may be under the soft keyboard: the screen was read with nodes left out (the tree was cut), so the keyboard cannot be placed. Act on a listed node instead. Nothing was sent.`);
  }
  if (!placed) {
    if (raw.keyboard.state === 'visible') throw notActionable(`${what} may be under the soft keyboard: its position is unknown. Nothing was sent.`);
    return;
  }
  const bottom = keyboard.y + keyboard.height;
  const gap = viewport.height - bottom;
  const width = Math.min(viewport.width, keyboard.x + keyboard.width) - Math.max(0, keyboard.x);
  const onCompactDock = Math.min(viewport.width, viewport.height) < 600
    && width >= viewport.width * 0.95 && gap > 0 && gap <= 60 && point.y >= bottom;
  const onAccessory = raw.nodes.some(({ onKeyboard, invisible, role, rect }) =>
    onKeyboard && !invisible && role !== 'Other' && role !== 'Window'
    && rect.width > 0 && rect.height > 0 && rect.height < viewport.height * 0.4 && contains(rect, point));
  if (onCompactDock || onAccessory) throw notActionable(underKeyboard(what));
}

export class SurfaceActions {
  private readonly scroll: SurfaceScroll;

  constructor(
    private readonly host: SurfaceHost,
    private readonly resolveRef: (ref: NodeRef) => NodeBinding,
  ) {
    this.scroll = new SurfaceScroll(host);
  }

  async onNode(ref: NodeRef, action: LocatorAction, operation: EngineCall, input: InputBudget): Promise<void> {
    const entry = this.resolveRef(ref);
    if ((action.kind === 'fill' || action.kind === 'clear') && !entry.takesText) throw refuseFill(entry, action.kind);
    if (action.kind === 'multiTap' && action.count > MAX_TAP_COUNT) {
      throw unsupported(`a device surface taps at most ${MAX_TAP_COUNT} times in a row; got a count of ${action.count}`);
    }
    await new NodeAction(this.host, this.scroll, this.resolveRef, entry, action, operation, input).perform();
  }

  async onScreen(action: LocatorAction, operation: EngineCall, input: InputBudget): Promise<void> {
    if (action.kind !== 'swipe' && action.kind !== 'scrollTo') {
      throw notActionable(`the screen root takes swipe and scrollTo only, not ${action.kind}; act on a node`);
    }
    if (operation.origin === 'test') await this.waitBeforeScreenAction(action, operation, input);
    if (action.kind === 'swipe') return this.swipeScreen(action, operation, input);
    const { link, rest } = this.host;
    const before = rest.latest;
    try {
      await raceAbort(() => link.track(this.scroll.toEdge(undefined, action.edge, operation, input)), operation.signal, 'perform scrollTo');
    } catch (cause) {
      throw staleOr(cause, 'perform scrollTo', link.where);
    } finally {
      if (input.hasSent) rest.markAction(before);
    }
  }

  private async waitBeforeScreenAction(action: ScreenAction, operation: EngineCall, input: InputBudget): Promise<void> {
    const { rest, settings: { transitionMs } } = this.host;
    if (rest.swipesStraightOn(action)) return;
    const continues = action.kind === 'swipe' && action.continuation === true;
    const interval = continues ? Math.min(transitionMs, DEFAULT_TRANSITION_MS) : rest.swipeWait;
    await rest.waitOutTransition(operation, input, interval, rest.beforeScreenAction(action));
  }

  private async swipeScreen(action: SwipeAction, operation: EngineCall, input: InputBudget): Promise<void> {
    const { link, rest } = this.host;
    const screen = await this.scroll.fullScreen(operation, input);
    const drags = this.scroll.screenDrags(screen, action);
    try {
      await link.input('swipe', operation, async () => {
        await this.scroll.pan(drags, action.durationMs, input, operation.signal);
        if (operation.origin !== 'test') await rest.settleScreen(input, operation.signal);
      });
    } finally {
      if (input.hasSent) {
        rest.noteGesture(operation);
        rest.markAction(screen);
      }
    }
  }

  async atPoint(point: ViewportPoint, action: PointerAction, operation: EngineCall, input: InputBudget): Promise<void> {
    const { options, rest } = this.host;
    if (operation.origin === 'test') {
      if (!rest.wasReadSinceAction) await rest.waitOutTransition(operation, input);
      else await rest.waitOutTransition(operation, input, rest.pointWait(action), rest.beforeScreenAction(action));
    }
    const label = `${action.kind} at point`;
    const guarded = options.platform === 'ios' && KEYBOARD_GUARDED.has(action.kind);
    const before = guarded ? await this.host.checkKeyboard(operation, input) : rest.latest;
    if (before !== undefined && (guarded || rest.wasReadSinceAction)) {
      const { width, height } = shownViewport(before.viewport, options.platform);
      const outside = [point, ...(action.kind === 'swipeTo' ? [action.target] : [])].find((at) => !contains({ x: 0, y: 0, width, height }, at));
      if (outside !== undefined) {
        throw notActionable(`${label} failed: point (${outside.x}, ${outside.y}) is outside the ${width}x${height} screen. Nothing was sent.`);
      }
    }
    if (before !== undefined && guarded) refuseKeyboard(`${label} failed: point (${point.x}, ${point.y})`, point, before);
    await this.send(label, before, operation, input, async (driver) => {
      await pointerInteraction(driver, point, action, input);
      if (action.kind === 'swipeTo') rest.noteGesture(operation);
    });
  }

  private async send(label: string, before: Screen | undefined, operation: EngineCall, input: InputBudget, work: (driver: OpenMobileDriver) => Promise<unknown>, settles = true): Promise<void> {
    const { link, rest } = this.host;
    try {
      await link.input(label, operation, async (driver) => {
        await work(driver);
        if (settles && operation.origin === 'agent') await rest.settleScreen(input, operation.signal);
      });
    } finally {
      if (input.hasSent) rest.markAction(before);
    }
  }

  async typeText(text: string, options: { readonly replace: boolean }, operation: EngineCall, input: InputBudget): Promise<void> {
    if (options.replace) {
      throw unsupported('the focused field cannot be cleared without a node; type into a listed field by id to replace its value');
    }
    await this.send('keyboard.type', this.host.rest.latest, operation, input, (driver) => input.send((call) => driver.typeText({ text, sensitive: false }, call)), false);
  }

  async pressFocusedKey(key: string, operation: EngineCall, input: InputBudget): Promise<void> {
    const sent = softKey(key);
    await this.send('keyboard.press', this.host.rest.latest, operation, input, (driver) => input.send((call) => sendSoftKey(driver, sent, call)), false);
  }

  async dismissKeyboard(operation: EngineCall, input: InputBudget): Promise<void> {
    await this.send('keyboard.dismiss', this.host.rest.latest, operation, input, (driver) => input.send((call) => driver.dismissKeyboard(call)), false);
  }

  async back(operation: EngineCall, input: InputBudget): Promise<void> {
    await this.send('back', this.host.rest.latest, operation, input, (driver) => input.send((call) => driver.back(call)));
  }
}
