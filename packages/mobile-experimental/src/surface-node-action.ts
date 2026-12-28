import {
  EngineError,
  isTimeoutReason,
  raceAbort,
  type EngineCall,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
} from '@e2e-dev/core/engine';
import { DEFAULT_LONG_PRESS_MS } from './actions.ts';
import type { OpenMobileDriver } from './driver.ts';
import { afterCover, covered as coveredRefusal, isCoveredRefusal, isUnreadableScreen, staleOr } from './errors.ts';
import { typesIntoNode } from './keyboard.ts';
import { resolveExpression } from './locate.ts';
import { mayTakeText, type ProjectedNode } from './nodes.ts';
import { bindNode, samePlace, type Aim, type NodeBinding, type Screen } from './screen.ts';
import { notActionable, sleep, underKeyboard, unsupported, type InputBudget } from './support.ts';
import { confirmChecked } from './surface-checked.ts';
import { pressKey, type Reached } from './surface-press.ts';
import type { SurfaceHost } from './surface-rest.ts';
import type { SurfaceScroll } from './surface-scroll.ts';
import type { FillParams } from './wire.ts';

const IOS_DIGIT_DELAY_MS = 80;

const COVER_READ_MAX_AGE_MS = 1_000;

const DRAG_HOLD_MS = 600;
const DRAG_MS = 500;
const DRAG_REST_MS = 100;

export function refuseFill(binding: NodeBinding, kind: LocatorAction['kind']): EngineError {
  return unsupported(`only editable fields take ${kind}; node ${binding.id} is ${binding.node.role ?? 'unknown'}`);
}

function coverMoved(entry: NodeBinding): EngineError {
  return new EngineError('NODE_STALE', `node ${entry.id} changed while the action waited for its cover to go; re-resolve`, { retryable: true });
}

export class NodeAction {
  private readonly driver: OpenMobileDriver;
  private readonly deterministic: boolean;
  private readonly filling: boolean;
  private readonly label: string;
  private before: Screen | undefined;
  private covered: { readonly cause: unknown; readonly locatedBy: LocatorExpression } | undefined;
  private tryStartedAt = 0;
  private steadyUntil = 0;

  constructor(
    private readonly host: SurfaceHost,
    private readonly scroll: SurfaceScroll,
    private readonly resolveRef: (ref: NodeRef) => NodeBinding,
    private readonly entry: NodeBinding,
    private readonly action: LocatorAction,
    private readonly operation: EngineCall,
    private readonly input: InputBudget,
  ) {
    this.driver = host.link.requireDriver();
    this.deterministic = operation.origin === 'test';
    this.filling = action.kind === 'fill' || action.kind === 'clear';
    this.label = `perform ${action.kind}`;
    this.before = host.rest.latest;
  }

  async perform(): Promise<void> {
    const { action: { kind }, entry, host: { link, rest }, input, operation: { signal } } = this;
    if ((kind === 'check' || kind === 'uncheck') && !this.isOutdated && entry.node.states?.checked === (kind === 'check')) return;
    await link.track(this.untilUncovered());
    if (kind === 'check' || kind === 'uncheck' || !input.hasSent) return;
    const settles = !this.deterministic && kind !== 'hover' && kind !== 'scrollTo' && kind !== 'scrollIntoView';
    if (settles) await raceAbort(() => rest.settleScreen(input, signal), signal, this.label);
    rest.markAction(this.before);
  }

  private get isOutdated(): boolean {
    return this.entry.read.action !== this.host.rest.action;
  }

  private async untilUncovered(): Promise<void> {
    const { host: { link, rest }, operation: { signal } } = this;
    for (;;) {
      this.tryStartedAt = Date.now();
      try {
        await raceAbort(() => link.track(this.attempt()), signal, this.label);
        return;
      } catch (cause) {
        this.covered = this.retryAfter(cause);
      }
      await sleep(rest.pollMs, signal);
    }
  }

  private retryAfter(cause: unknown): NonNullable<NodeAction['covered']> {
    const { action: { kind }, covered, entry: { locatedBy }, host: { link: { where }, rest }, input, label } = this;
    if (covered !== undefined && !input.hasSent && isTimeoutReason(cause)) throw covered.cause;
    const refusal = covered !== undefined && !input.hasSent && isUnreadableScreen(cause) ? covered.cause : cause;
    if (locatedBy !== undefined && this.waitsForCover(refusal)) return { cause: refusal, locatedBy };
    if (input.hasSent) {
      if (kind === 'swipe' || kind === 'scrollIntoView') rest.noteGesture(this.operation);
      rest.markAction(this.before);
    }
    if (covered === undefined || !input.hasSent) throw staleOr(refusal, label, where);
    throw afterCover(staleOr(input.settle(refusal), label, where), staleOr(covered.cause, label, where));
  }

  private waitsForCover(cause: unknown): boolean {
    if (!this.deterministic || !isCoveredRefusal(cause) || this.input.hasSent) return false;
    return this.input.remainingMs() > this.host.rest.pollMs + (Date.now() - this.tryStartedAt);
  }

  private async attempt(): Promise<unknown> {
    const target = this.covered === undefined ? await this.aimed() : await this.retargeted(this.covered.locatedBy);
    this.before = this.host.rest.latest;
    return this.send(target);
  }

  private async send(target: NodeBinding): Promise<unknown> {
    const { action, driver, host: { rest }, input, operation, scroll } = this;
    switch (action.kind) {
      case 'tap':
        return this.tap(target, true);
      case 'focus':
        return this.focus(target);
      case 'doubleTap':
        return this.multiTap(target, 2);
      case 'multiTap':
        return this.multiTap(target, action.count);
      case 'longPress':
        return this.longPress(target, action.durationMs ?? DEFAULT_LONG_PRESS_MS);
      case 'hover': {
        const { aim } = target;
        if (aim === undefined) throw notActionable(`node ${target.id} has no bounds to hover over`);
        return input.send((call) => driver.hover(aim.point, call));
      }
      case 'fill':
      case 'clear':
        return this.fill(target, action.kind === 'fill' ? action.value : '', action.kind === 'fill' && action.sensitive === true);
      case 'check':
      case 'uncheck':
        return this.check(target, action.kind);
      case 'press':
        return pressKey({ host: this.host, scroll, entry: target, operation, input, reach: () => this.reach(target) }, action.key);
      case 'swipe':
        await scroll.swipeNode(target, action, input, operation.signal);
        return rest.noteGesture(operation);
      case 'scrollIntoView':
        return scroll.centre(target, operation, input);
      case 'scrollTo':
        return scroll.toEdge(target, action.edge, operation, input, this.deterministic && rest.isInTransition);
      case 'dragTo':
        return this.drag(target, action.target);
      case 'selectOption':
      case 'setInputFiles':
      case 'setInputFilePayloads':
      case 'secondaryTap':
      case 'blur':
        throw unsupported(`a device surface cannot perform "${action.kind}"`);
    }
  }

  private async tap(target: NodeBinding, control = false): Promise<unknown> {
    const aim = await this.reach(target, control);
    return this.input.send((call) => this.driver.tap(aim, call));
  }

  private async focus(target: NodeBinding): Promise<unknown> {
    if (target.node.role !== 'textbox') throw unsupported(`only editable fields take focus; node ${target.id} is ${target.node.role ?? 'unknown'}`);
    if (this.deterministic && this.fieldFocus(target) === 'confirmed') return undefined;
    return this.tap(target);
  }

  private async multiTap(target: NodeBinding, count: number): Promise<unknown> {
    const aim = await this.reach(target);
    return this.input.send((call) => this.driver.multiTap({ ...aim, count }, call));
  }

  private async longPress(target: NodeBinding, durationMs: number): Promise<unknown> {
    const aim = await this.reach(target);
    return this.input.send((call) => this.driver.longPress({ ...aim, durationMs }, call), durationMs);
  }

  private async fill(target: NodeBinding, text: string, marked: boolean): Promise<unknown> {
    const sensitive = target.node.states?.secure === true || marked;
    const paced = this.host.options.platform === 'ios' && !sensitive && /^\d{2,}$/.test(text);
    const aim = await this.reach(target);
    const params: FillParams = { point: aim.point, target: target.hidesText ? { ...aim.target, secure: true } : aim.target, text, sensitive, ...(paced ? { keyDelayMs: IOS_DIGIT_DELAY_MS } : {}) };
    // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- `driver.fill` types into a field, it is no array
    return this.input.send((call) => this.driver.fill(params, call), paced ? (text.length - 1) * IOS_DIGIT_DELAY_MS : 0);
  }

  private async check(target: NodeBinding, kind: 'check' | 'uncheck'): Promise<void> {
    const { host, input, operation } = this;
    const wanted = kind === 'check';
    const checked = target.node.states?.checked;
    if (checked === undefined) throw unsupported(`the device does not say whether node ${target.id} is checked; tap it instead`);
    if (checked === wanted) return;
    if (!wanted && target.node.role === 'radio') {
      throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
    }
    const aim = await this.reach(target, true);
    const pressed = host.rest.latest;
    await input.send((call) => this.driver.tap(aim, call));
    if (!this.deterministic) await host.rest.settleScreen(input, operation.signal);
    host.rest.markAction(this.before);
    await confirmChecked(host.readScreen, target, wanted, pressed, operation, input);
  }

  private async drag(target: NodeBinding, ref: NodeRef): Promise<unknown> {
    const from = await this.reach(this.current(target));
    const { aim: to } = this.dropTarget(ref);
    if (to === undefined) throw notActionable(`node ${ref.id} has no bounds to drop on`);
    return this.input.send((call) => this.driver.drag({ from: from.point, to: to.point, target: from.target, holdMs: DRAG_HOLD_MS, durationMs: DRAG_MS }, call), DRAG_HOLD_MS + DRAG_MS + DRAG_REST_MS);
  }

  private async aimed(): Promise<NodeBinding> {
    const { action, action: { kind }, deterministic, filling, host: { rest }, input, operation } = this;
    if (deterministic && rest.swipesStraightOn(action, this.entry.read)) return this.entry;
    const reads = filling || kind === 'swipe' || ((kind === 'check' || kind === 'uncheck') && this.isOutdated);
    let target = kind === 'dragTo' ? this.current(this.entry) : this.entry;
    if (deterministic && kind === 'focus' && this.fieldFocus(target) === 'pending') {
      await rest.waitOutTransition(operation, input, undefined, rest.afterChange());
      throw new EngineError('NODE_STALE', `recheck focus on node ${target.id} after the transition`, { retryable: true });
    }
    const swipesOn = kind === 'swipe' && rest.continuesSwipe;
    if (deterministic) target = await rest.settled(target, operation, input, filling, reads, undefined, swipesOn);
    else if (reads) target = await rest.relocated(target, operation, input, filling);
    this.requireField(target);
    if (deterministic) {
      this.steadyUntil = rest.steadyUntil(filling);
      target = await this.steadied(target);
      this.requireField(target);
      rest.forgetGesture();
    }
    this.tryStartedAt = Date.now() - target.read.durationMs;
    return target;
  }

  private async retargeted(locatedBy: LocatorExpression): Promise<NodeBinding> {
    const { entry, filling, host: { rest }, input, operation } = this;
    const pick = (index: readonly ProjectedNode[]): ProjectedNode => this.onlyMatch(locatedBy, entry, index, this.action.kind === 'press');
    let target = await rest.relocated(entry, operation, input, filling, pick);
    const waitingFrom = Date.now();
    try {
      target = await this.steadied(await rest.settled(target, operation, input, filling, false, pick), pick);
    } finally {
      this.tryStartedAt += Date.now() - waitingFrom;
    }
    this.requireField(target);
    return target;
  }

  private async steadied(target: NodeBinding, pick?: (index: readonly ProjectedNode[]) => ProjectedNode): Promise<NodeBinding> {
    const { filling, host: { rest }, input, operation, steadyUntil } = this;
    if (steadyUntil <= Date.now()) return target;
    return rest.settled(await rest.steadied(target, operation, input, filling, steadyUntil, pick), operation, input, filling, false, pick);
  }

  private requireField(target: NodeBinding): void {
    if (this.filling && !target.takesText) throw refuseFill(target, this.action.kind);
  }

  private async reach(target: NodeBinding, control = false): Promise<Reached> {
    const reread = this.covered === undefined && !(this.deterministic && this.entry.locatedBy !== undefined);
    const { point, target: node } = await this.reachable(target, control, reread);
    this.before = this.host.rest.latest;
    return { point, target: node };
  }

  private async reachable(entry: NodeBinding, control: boolean, reread: boolean): Promise<Aim> {
    const { action: { kind }, filling, host: { options, rest }, input, operation } = this;
    const menuGesture = kind === 'doubleTap' || kind === 'multiTap' || kind === 'longPress';
    const aimAt = (binding: NodeBinding): Aim => {
      const aim = control || (menuGesture && binding.controlAim?.target.parent !== undefined) ? binding.controlAim : binding.aim;
      if (aim === undefined) throw notActionable(`node ${entry.id} has no bounds on the screen to act on; nothing was sent`);
      return aim;
    };
    let found = entry;
    let aim = aimAt(found);
    const aged = operation.origin === 'agent' && Date.now() - entry.read.startedAt > COVER_READ_MAX_AGE_MS;
    if (reread && (aim.blocked !== undefined || aged)) {
      try {
        found = await rest.relocated(entry, operation, input, filling);
        aim = aimAt(found);
      } catch (cause) {
        const gone = cause instanceof EngineError && cause.code === 'NODE_STALE';
        if (!gone || filling || aim.blocked !== undefined) throw cause;
      }
    }
    if (aim.blocked === 'scrolled away') throw notActionable(`node ${entry.id} is off screen; scroll it into view first. Nothing was sent.`);
    if (aim.blocked === 'off screen') throw coveredRefusal(`node ${entry.id} is off screen, and nothing it is in scrolls it into view. Nothing was sent.`);
    if (aim.blocked === 'under the keyboard' && filling && options.platform === 'android' && found.node.states?.focused === true) return aim;
    if (aim.blocked === 'under the keyboard') throw coveredRefusal(underKeyboard(`node ${entry.id}`));
    if (aim.blocked === 'covered') throw coveredRefusal(`node ${entry.id} is covered where a tap would land, or scrolled out of view. Nothing was sent.`);
    return aim;
  }

  private fieldFocus(field: NodeBinding): 'pending' | 'confirmed' | undefined {
    const screen = this.host.rest.unchanged;
    const { role, states } = field.node;
    if (screen?.capture.focusRead === undefined || !screen.read.complete || field.aim === undefined || role !== 'textbox') return undefined;
    if (states?.disabled || states?.hidden || states?.secure || states?.readonly) return undefined;
    const { index } = screen;
    if (!index.some((entry) => entry.id === field.id)) return undefined;
    if (index.some((entry) => entry.id !== field.id && entry.node.states?.focused)) return undefined;
    if (screen.capture.focusRead === 'transition') return 'pending';
    return states?.focused ? 'confirmed' : undefined;
  }

  private current(entry: NodeBinding): NodeBinding {
    const { latest } = this.host.rest;
    if (latest === undefined || entry.read === latest.read) return entry;
    const found = samePlace(entry, latest.index);
    if (found === undefined) {
      throw new EngineError('NODE_STALE', `node ${entry.id} changed since it was located; re-resolve`, { retryable: true });
    }
    return bindNode(found, latest, entry.locatedBy);
  }

  private dropTarget(ref: NodeRef): NodeBinding {
    const entry = this.resolveRef(ref);
    if (this.covered === undefined) return this.current(entry);
    const { latest } = this.host.rest;
    if (latest === undefined || entry.locatedBy === undefined) throw coverMoved(entry);
    return bindNode(this.onlyMatch(entry.locatedBy, entry, latest.index, false), latest, entry.locatedBy);
  }

  private onlyMatch(locatedBy: LocatorExpression, original: NodeBinding, index: readonly ProjectedNode[], keyed: boolean): ProjectedNode {
    const matches = resolveExpression(locatedBy, index, this.host.options.platform);
    const [found] = matches;
    if (matches.length !== 1 || found === undefined) throw coverMoved(original);
    if (keyed && !typesIntoNode({ node: found.node, takesText: mayTakeText(found.node) })) {
      throw notActionable(`node ${original.id} stopped taking keys while it waited for its cover to go, so the key would reach whichever field has focus; nothing was sent`);
    }
    if (found.node.role !== original.node.role) throw coverMoved(original);
    return found;
  }
}
