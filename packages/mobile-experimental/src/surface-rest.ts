import { EngineError, raceAbort, SCROLL_STEP, type EngineCall, type LocatorAction, type PointerAction } from '@e2e-dev/core/engine';
import { cancelled, driverFailure } from './errors.ts';
import type { ProjectedNode } from './nodes.ts';
import type { MobileOptions } from './options.ts';
import {
  bindNode,
  refind,
  sameInputPolicy,
  samePlace,
  stageChange,
  type NodeBinding,
  type Screen,
  type ScreenRead,
  type Stage,
  type StageChange,
} from './screen.ts';
import { InputBudget, sameRect, sleep, type Operation } from './support.ts';
import type { DriverLink } from './surface-link.ts';
import type { SurfaceSettings } from './surface-settings.ts';

const SAME_SCREEN_READ_MS = 100;

const STEADY_MS = 2_000;

const POLL_MS = 100;

const STEADY_REST_MS = 500;

const CAPTURE_REUSE_MS = 500;

interface RestTiming {
  readonly control: number;
  readonly launch: number;
  readonly inPlace: number;
  readonly afterInPlace: number;
  readonly still: number;
  readonly screen: number;
  readonly scroll: number;
  readonly gesture: number;
  readonly edge: number;
  readonly afterChange: number;
  readonly pollMs: number;
}

const REST_TIMING: Readonly<Record<MobileOptions['platform'], RestTiming>> = {
  ios: { control: 150, launch: 100, inPlace: 100, afterInPlace: 0, still: 300, screen: 500, scroll: 100, gesture: 50, edge: 100, afterChange: 650, pollMs: POLL_MS },
  android: { control: 150, launch: 100, inPlace: 100, afterInPlace: 50, still: 300, screen: 150, scroll: 100, gesture: 50, edge: 300, afterChange: 300, pollMs: 50 },
};

interface RestCondition {
  readonly quietMs: number;
  readonly notBefore: number;
}

const PRESENTING_POLL_MS = 50;

const PUSH_MS = 800;

const SETTLE_CAP_MS = 3_000;

type PickNode = (index: readonly ProjectedNode[]) => ProjectedNode | undefined;

type ReadScreen = (operation: Operation, input: InputBudget) => Promise<Screen>;

export interface SurfaceHost {
  readonly options: MobileOptions;
  readonly settings: SurfaceSettings;
  readonly link: DriverLink;
  readonly rest: ScreenRest;
  readonly readScreen: ReadScreen;
  readonly checkKeyboard: ReadScreen;
}

export class ScreenRest {
  private lastActionAt = 0;
  private actions = 0;
  private lastGestureAt = 0;
  private gestureAction: number | undefined;
  private followsGesture = false;
  private screenBeforeAction: Screen | undefined;
  private latestScreen: Screen | undefined;
  private screenReadAction: number | undefined;
  private unchangedScreen: { readonly screen: Screen; readonly at: number } | undefined;
  private rest: { readonly action: number; readonly quietSince: number; read?: ScreenRead } | undefined;
  private layoutChangedAt: number | undefined;
  private stageBefore: Stage | undefined;
  private replaced: StageChange = 'unknown';
  private launchAction: number | undefined;
  private launchRestUntil: number | undefined;
  private readonly timing: RestTiming;

  constructor(
    private readonly platform: MobileOptions['platform'],
    private readonly settings: SurfaceSettings,
    private readonly link: DriverLink,
    private readonly readScreen: ReadScreen,
  ) {
    this.timing = REST_TIMING[platform];
  }

  get action(): number {
    return this.actions;
  }

  get latest(): Screen | undefined {
    return this.latestScreen;
  }

  get unchanged(): Screen | undefined {
    return this.unchangedScreen?.screen;
  }

  get reusable(): Screen | undefined {
    const latest = this.unchangedScreen;
    return latest !== undefined && Date.now() - latest.at <= CAPTURE_REUSE_MS ? latest.screen : undefined;
  }

  get wasReadSinceAction(): boolean {
    return this.screenReadAction === this.actions;
  }

  get isInTransition(): boolean {
    return Date.now() - this.lastActionAt < this.settings.transitionMs;
  }

  get continuesSwipe(): boolean {
    return this.gestureAction === this.actions && !this.hasNewDialog;
  }

  private get hasNewDialog(): boolean {
    const { stageBefore: before, latestScreen } = this;
    const now = latestScreen?.read.stage;
    if (now?.presented !== true) return false;
    if (before === undefined) return this.wasReadSinceAction;
    return !before.presented || before.controllers !== now.controllers;
  }

  private get scrolledInPlace(): boolean {
    return this.link.seesFrames && this.continuesSwipe && this.replaced === 'nothing';
  }

  private stopsSoftly(durationMs: number): boolean {
    return this.platform === 'android' ? durationMs === SCROLL_STEP.durationMs : durationMs >= SCROLL_STEP.durationMs;
  }

  swipesStraightOn(action: LocatorAction, read = this.reusable?.read): boolean {
    if (action.kind !== 'swipe' || action.continuation !== true || !this.stopsSoftly(action.durationMs)) return false;
    return this.scrolledInPlace && read !== undefined && read === this.reusable?.read && read.action === this.actions && read.complete;
  }

  get pollMs(): number {
    return this.link.seesFrames ? this.timing.pollMs : POLL_MS;
  }

  focusRead(startedAt: number, action: number): 'transition' | 'settled' {
    return startedAt - this.lastActionAt < this.settings.transitionMs && this.rest?.action !== action ? 'transition' : 'settled';
  }

  inputBudget(label: string, operation: Operation): InputBudget {
    return new InputBudget(label, operation.timeoutMs, (pending, kind) => {
      if (kind !== 'read') {
        void this.link.timed(kind, pending);
        this.forgetUnchanged();
      }
      return this.link.track(pending);
    }, operation.signal);
  }

  forgetUnchanged(): void {
    this.unchangedScreen = undefined;
  }

  noteScreen(screen: Screen, keyboardCheck: boolean): void {
    if (this.changesLayout(screen)) this.layoutChangedAt = screen.capture.startedAt;
    this.noteStage(screen);
    this.latestScreen = screen;
    if (!keyboardCheck) this.screenReadAction = screen.capture.action;
    this.unchangedScreen = { screen, at: Date.now() };
  }

  private noteStage({ read, viewport }: Screen): void {
    if (this.replaced === 'unknown') return;
    const change = stageChange(this.stageBefore, read.stage, viewport);
    if (change !== 'nothing') this.replaced = change;
  }

  noteGesture(operation: EngineCall): void {
    if (operation.origin !== 'test') return;
    this.lastGestureAt = Date.now();
    this.followsGesture ||= this.continuesSwipe;
    this.gestureAction = this.actions + 1;
  }

  forgetGesture(): void {
    this.lastGestureAt = 0;
  }

  noteOpened(): void {
    this.launchRestUntil = this.platform === 'android' ? Number.POSITIVE_INFINITY : undefined;
  }

  noteRelaunch(): void {
    this.launchAction = this.actions;
  }

  markAction(before: Screen | undefined): void {
    const seen = before !== undefined && (this.readsLastAction(before.read) || (this.link.seesFrames && this.followsGesture && before.read.action === this.actions));
    this.screenBeforeAction = seen ? before : undefined;
    this.followsGesture = false;
    this.stageBefore = this.screenBeforeAction?.read.stage;
    this.replaced = this.stageBefore === undefined || this.stageBefore.changing ? 'unknown' : 'nothing';
    this.actions += 1;
    this.lastActionAt = Date.now();
    this.rest = undefined;
    this.layoutChangedAt = undefined;
    this.unchangedScreen = undefined;
    this.launchRestUntil = undefined;
  }

  async changing<T>(work: () => Promise<T>): Promise<T> {
    const before = this.latestScreen;
    this.unchangedScreen = undefined;
    try {
      const result = await work();
      this.markAction(before);
      return result;
    } catch (cause) {
      if (driverFailure(cause)?.delivered !== false) this.markAction(before);
      throw cause;
    }
  }

  private get isPresenting(): boolean {
    const stage = this.latestScreen?.read.stage;
    if (this.replaced !== 'screen' || stage === undefined) return false;
    return stage.changing || (stage.presented && Date.now() < (this.layoutChangedAt ?? 0) + this.timing.afterChange);
  }

  private changesLayout(screen: Screen): boolean {
    const known = this.layoutChangedAt === undefined ? this.screenBeforeAction : this.latestScreen;
    if (known?.read.layout !== screen.read.layout) return true;
    return this.platform === 'android' && known.read.keyboardVisible !== screen.read.keyboardVisible;
  }

  pushedAway({ stage }: ScreenRead): Screen | undefined {
    const before = this.stageBefore;
    const pushes = stage?.changing === true && before?.windows === stage.windows && before.controllers !== stage.controllers;
    return pushes && this.link.seesFrames && Date.now() - this.lastActionAt < PUSH_MS ? this.screenBeforeAction : undefined;
  }

  private readsLastAction(read: ScreenRead): boolean {
    return read.action === this.actions && read.startedAt - this.lastActionAt >= SAME_SCREEN_READ_MS;
  }

  afterChange(): RestCondition {
    const { control, launch, inPlace, afterInPlace, afterChange } = this.timing;
    if (this.launchAction === this.actions) return { quietMs: launch, notBefore: 0 };
    if (this.replaced !== 'unknown') return { quietMs: inPlace, notBefore: this.isPresenting ? Date.now() + PRESENTING_POLL_MS : (this.layoutChangedAt ?? 0) + afterInPlace };
    return { quietMs: control, notBefore: this.layoutChangedAt === undefined ? 0 : this.layoutChangedAt + afterChange };
  }

  beforeScreenAction(action: LocatorAction | PointerAction): RestCondition {
    const { gesture, scroll, still, screen, afterChange } = this.timing;
    if (action.kind === 'swipe' && 'continuation' in action && action.continuation) return { quietMs: gesture, notBefore: 0 };
    if ((action.kind === 'swipe' || action.kind === 'swipeTo') && this.continuesSwipe) return { quietMs: scroll, notBefore: 0 };
    const latest = this.latestScreen?.read;
    if (this.replaced !== 'unknown' && latest !== undefined && !this.isPresenting && this.readsLastAction(latest)) return { quietMs: still, notBefore: 0 };
    const changedBy = Math.max(this.layoutChangedAt ?? 0, this.lastActionAt + SAME_SCREEN_READ_MS);
    return { quietMs: screen, notBefore: changedBy + afterChange };
  }

  private lateDialogWait(inDialog: boolean): number {
    const dropsTouches = this.platform === 'ios' && this.link.seesFrames && this.settings.transitionMs > 0;
    if (!dropsTouches || !inDialog || this.layoutChangedAt === undefined) return 0;
    const takesTouchesAt = this.layoutChangedAt + this.timing.afterChange;
    return Date.now() < takesTouchesAt ? takesTouchesAt - this.lastActionAt : 0;
  }

  get swipeWait(): number {
    return Math.max(this.settings.transitionMs, this.lateDialogWait(this.hasNewDialog));
  }

  pointWait(action: PointerAction): number {
    return action.kind === 'swipeTo' ? this.swipeWait : this.lateDialogWait(this.hasNewDialog);
  }

  private transitionWait(entry: NodeBinding): number {
    const { transitionMs } = this.settings;
    if (this.rest?.read === entry.read) return 0;
    if (!this.isInTransition) return this.lateDialogWait(entry.inDialog);
    const before = this.screenBeforeAction;
    if (before === undefined) return transitionMs;
    if (!this.readsLastAction(entry.read)) return this.scrolledInPlace ? transitionMs : Math.min(SAME_SCREEN_READ_MS, transitionMs);
    const unchanged =
      before.read.complete &&
      entry.read.complete &&
      before.read.keyboardVisible === entry.read.keyboardVisible &&
      before.read.layout === entry.read.layout &&
      samePlace(entry, before.index) !== undefined;
    return unchanged ? 0 : transitionMs;
  }

  async waitOutTransition(operation: EngineCall, budget: InputBudget, interval = this.settings.transitionMs, rest?: RestCondition): Promise<void> {
    await raceAbort(async () => {
      const remaining = interval - (Date.now() - this.lastActionAt);
      if (remaining <= 0) return;
      this.unchangedScreen = undefined;
      const available = budget.remainingMs();
      const waitMs = Math.min(remaining, available);
      if (waitMs > 0) {
        const endsAt = Date.now() + waitMs;
        const wait = async (): Promise<boolean> => {
          if (rest !== undefined && this.link.seesFrames && rest.notBefore < endsAt) {
            const early = rest.notBefore - Date.now();
            if (early > 0) await sleep(early, operation.signal);
            if (await this.cameToRest(rest.quietMs, endsAt - Date.now(), budget)) return true;
          }
          const left = endsAt - Date.now();
          if (left > 0) await sleep(left, operation.signal);
          return false;
        };
        if (await this.link.timed('wait.transition', wait())) return;
      }
      if (available < remaining) {
        throw new EngineError('OPERATION_TIMEOUT', 'transition could not finish within the action budget', { retryable: false });
      }
    }, operation.signal, 'transition wait');
  }

  private async cameToRest(quietMs: number, limitMs: number, budget: InputBudget): Promise<boolean> {
    if (!this.link.seesFrames || limitMs <= quietMs) return false;
    const { actions: action } = this;
    const { settled } = await budget.read((call) => this.link.requireDriver().settle({ quietMs, timeoutMs: Math.floor(limitMs) }, call)).catch(() => ({ settled: false }));
    if (settled) this.rest = { action, quietSince: Date.now() - quietMs };
    return settled;
  }

  cameToRestAtEdge(limitMs: number, budget: InputBudget): Promise<boolean> {
    return this.cameToRest(this.timing.edge, limitMs, budget);
  }

  async settleScreen(input: InputBudget, signal: AbortSignal): Promise<void> {
    const quietMs = this.settings.settleQuietMs;
    const timeoutMs = Math.floor(Math.min(SETTLE_CAP_MS, input.remainingMs()));
    if (quietMs === undefined || timeoutMs <= 0 || signal.aborted) return;
    const driver = this.link.requireDriver();
    try {
      await input.read((call) => driver.settle({ quietMs, timeoutMs }, call));
    } catch {
    }
  }

  steadyUntil(filling: boolean): number {
    if (this.launchRestUntil !== undefined && !filling) this.launchRestUntil = Math.min(this.launchRestUntil, Date.now() + STEADY_MS);
    const afterGesture = this.lastGestureAt === 0 ? 0 : this.lastGestureAt + STEADY_MS;
    return Math.max(afterGesture, filling ? 0 : this.launchRestUntil ?? 0);
  }

  async settled(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input: boolean,
    read: boolean,
    pick?: PickNode,
    swipesOn = false,
  ): Promise<NodeBinding> {
    let current = entry;
    let fresh = !read;
    for (;;) {
      const wait = this.transitionWait(current);
      if (wait === 0 && fresh) return current;
      const rest = swipesOn ? { quietMs: this.timing.scroll, notBefore: 0 } : this.afterChange();
      await this.waitOutTransition(operation, budget, wait, wait < this.settings.transitionMs ? undefined : rest);
      current = await this.relocated(current, operation, budget, input, pick);
      fresh = true;
    }
  }

  async steadied(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input: boolean,
    deadline: number,
    pick?: PickNode,
  ): Promise<NodeBinding> {
    let current = entry;
    if (this.rest?.read === entry.read) return entry;
    if (this.link.seesFrames && deadline > Date.now()) {
      const limitMs = Math.min(STEADY_REST_MS, deadline - Date.now(), budget.remainingMs());
      if (await this.link.timed('wait.stability', this.cameToRest(this.timing.control, limitMs, budget))) return this.relocated(entry, operation, budget, input, pick);
    }
    for (;;) {
      const startsAt = Date.now() + this.pollMs;
      if (startsAt >= deadline) return current;
      if (startsAt + current.read.durationMs >= Date.now() + budget.remainingMs()) {
        throw new EngineError('OPERATION_TIMEOUT', 'the action budget cannot fit the check that the screen stopped moving', { retryable: false });
      }
      await this.link.timed('wait.stability', sleep(this.pollMs, operation.signal));
      if (operation.signal.aborted) throw cancelled('stability wait cancelled');
      const next = await this.relocated(current, operation, budget, input, pick);
      const steady =
        current.read.complete &&
        next.read.complete &&
        next.read.layout === current.read.layout &&
        sameRect(current.node.rect, next.node.rect);
      current = next;
      if (steady) return current;
    }
  }

  relocated(
    entry: NodeBinding,
    operation: EngineCall,
    budget: InputBudget,
    input = false,
    pick: PickNode = (index) => refind(entry, index),
  ): Promise<NodeBinding> {
    return this.link.timed('relocate', (async () => {
      const { rest } = this;
      const before = this.latestScreen?.read.stage;
      const screen = await this.readScreen(operation, budget);
      if (rest?.action === this.actions && rest.read === undefined) this.noteReadAtRest(rest, screen.read, before);
      const found = pick(screen.index);
      if (input && (!screen.read.complete || found === undefined || !sameInputPolicy(entry.node, found.node))) {
        throw new EngineError('NODE_STALE', `input node ${entry.id} changed before mutation; observe and authorize it again`, { retryable: true });
      }
      if (found === undefined) {
        throw new EngineError('NODE_STALE', `node ${entry.id} changed during transition; re-resolve`, { retryable: true });
      }
      return bindNode(found, screen, entry.locatedBy);
    })());
  }

  private noteReadAtRest(rest: NonNullable<ScreenRest['rest']>, read: ScreenRead, before: Stage | undefined): void {
    const { stage, startedAt } = read;
    const changed = this.layoutChangedAt === startedAt;
    if (changed || this.isPresenting) this.rest = undefined;
    else rest.read = read;
    if (changed && stage?.views !== undefined && stage.windows === before?.windows) this.layoutChangedAt = rest.quietSince;
  }
}
