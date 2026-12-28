import { isKeyModifier, KEY_MODIFIERS, SCROLL_STEP, type KeyModifier } from '../engine/contract.ts';
import type { LocatorAction, LocatorActionKind, SemanticNode, ViewportPoint, ViewportSize } from '../engine/surface.ts';
import { asEngineError, ConfigurationError, hasCause, MAX_STALE_RELOCATIONS, TestError } from '../internal/errors.ts';
import { requireKey } from '../internal/keys.ts';
import { SCROLL_INTO_VIEW_LIMIT_MS, scrollIntoViewGaveUp, SWIPE } from '../internal/swipe.ts';
import { sleep } from '../internal/time.ts';
import { clampToViewport, requireFinitePoint, requireViewportSize, viewportShare } from '../internal/geometry.ts';
import type { ActionEvent, ActionHook, BeforeActionHook, ClickOptions, JsonValue, ScrollDirection, Secret } from '../types.ts';
import { PROJECT_TOOL_EVENT_PREFIX, READ_ONLY_GRAMMAR, type GrammarActionName } from './action-names.ts';
import { actionEvent, containerKey, describeAction, describeTarget, type FillSource, type PlacedPoint, type Placement, type RecordableAction } from './actions.ts';
import { describePosition, hasTwinsWithoutTestId, matchedTierRank, recordingIdScope, relocateDescriptor } from '../cache/relocate.ts';
import type { CompletedToolCall } from '../cache/recorder.ts';
import { jsonWords, plainToolOutput, sanitizeToolInput } from '../cache/tool-call.ts';
import type { ParamTemplate } from '../cache/template.ts';
import { appNavigation } from '../cache/route.ts';
import { isTapActionName, type DerivedReason, type NodeActionName, type PointActionName, type PointPathActionName, type RecordedAction } from '../cache/trace.ts';
import { derivedJoinReason, derivedReason } from './derived.ts';
import { ActionHookError, AgentError, toAgentError } from './error.ts';
import {
  RUNTIME_CODES,
  type ExecutorActions,
  type ExecutorTarget,
  type PointDragResult,
  type PointHit,
  type PointTapResult,
} from './executor.ts';
import type { AgentContext } from './invocation.ts';
import type { ObservationFeed, Resolved } from './observation-feed.ts';
import { ReplayTarget } from './replay.ts';
import { resolveScrollTarget } from './scroll-target.ts';
import type { OperationQueue } from '../internal/operation-queue.ts';
import { instrumentPhase, recordPolicyEvent } from './phases.ts';
import { describePointAction, describePointDrag, describePointHit, hitTest, POINT_VERBS } from './point-tap.ts';
import { nodeReading, normalizeReading, pageLanded, pageMoved, readPage, type PageReading } from './reading.ts';
import { isTransitionalObservation, SETTLE_POLL_MS, type AgentObservation, type ConfirmsChange, type RedactedNode, type SemanticAgentObservation } from './observation.ts';
import { fillWithKeyboardRecovery } from './fill.ts';
import { authorizeSecretFill } from './secrets.ts';
import { changeWaitAfter, HELD_STILL_MS, SETTLE_AFTER, type SettleMode } from './settle-policy.ts';
import type { StepAccounting } from './step-accounting.ts';
import type { StepTraceSession } from './step-cache.ts';
import { authorizeUploadPaths } from './upload-paths.ts';

const ASSERTION_ACTIONS = new Set<string>(Object.values(READ_ONLY_GRAMMAR).flat());

export type ToolReplay = {
  readonly input: unknown;
  readonly replayable: (stored: JsonValue) => Promise<boolean>;
};

const CREDENTIAL_PROBE_BASE = 'http://navigate.invalid/';

const SMALL_INPUT_NUMBER = 1000;

const MAX_SCROLL_UNTIL_SCREENS = 800;
const MAX_SCROLL_UNTIL_TEXT_CHARS = 200;
const SCROLL_UNTIL_STILL_PAGES = 3;
const SCROLL_UNTIL_WRONG_LIST_PAGES = 2;

const MAX_TYPED_RUN = 12;

interface TypedValue {
  readonly index: number;
  readonly value: string;
}

function keepsTypedRun(action: RecordableAction): boolean {
  if (action.name === 'tap' || action.name === 'tapAt') return true;
  return (action.name === 'press' || action.name === 'pressKey') && action.key === 'Tab';
}

const NODE_ACTION_KINDS = {
  tap: 'tap',
  doubleTap: 'doubleTap',
  longPress: 'longPress',
  secondaryTap: 'secondaryTap',
  hover: 'hover',
  scrollTo: 'scrollIntoView',
} as const satisfies Record<NodeActionName, LocatorActionKind & GrammarActionName>;

function requireClickModifiers(value: readonly KeyModifier[], verb: NodeActionName): readonly KeyModifier[] | undefined {
  if (!Array.isArray(value) || !value.every(isKeyModifier)) {
    throw new TestError('INVALID_ARGUMENT', `${verb}() modifiers must be an array of ${KEY_MODIFIERS.join(', ')}`);
  }
  const modifiers: KeyModifier[] = [];
  for (const modifier of value) {
    if (modifiers.includes(modifier)) throw new TestError('INVALID_ARGUMENT', `${verb}() names a modifier twice`);
    modifiers.push(modifier);
  }
  return modifiers.length === 0 ? undefined : modifiers;
}

function requireScrollDirection(direction: unknown): asserts direction is ScrollDirection {
  if (direction !== 'up' && direction !== 'down' && direction !== 'left' && direction !== 'right') {
    const received = typeof direction === 'string' ? `"${direction}"` : typeof direction;
    throw new TestError('INVALID_ARGUMENT', `invalid scroll direction ${received}`);
  }
}

export interface ActionDispatcherOptions {
  readonly readOnly?: boolean;
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  readonly secrets: ReadonlyMap<string, Secret>;
  readonly templates?: readonly ParamTemplate[];
  readonly trace: () => StepTraceSession | undefined;
  readonly onAction?: ActionHook | undefined;
  readonly onBeforeAction?: BeforeActionHook | undefined;
  readonly replaysTool?: (name: string) => boolean;
}

type QueuedToolCall = {
  readonly name: string;
  readonly trace: StepTraceSession | undefined;
  derived?: DerivedReason;
  ended?: { readonly completed: CompletedToolCall | undefined };
};

export class ActionDispatcher {
  readonly actions: ExecutorActions;
  private actionsRunning = 0;

  private toolCalls: QueuedToolCall[] = [];

  private typedRun: TypedValue[] = [];

  private actedFrom: AgentObservation | undefined;

  constructor(
    private readonly runtime: AgentContext,
    private readonly accounting: StepAccounting,
    private readonly feed: ObservationFeed,
    private readonly queue: OperationQueue,
    private readonly options: ActionDispatcherOptions,
  ) {
    this.actions = {
      tap: (target, click) => this.nodeVerb('tap', target, click),
      doubleTap: (target, click) => this.nodeVerb('doubleTap', target, click),
      longPress: (target) => this.nodeVerb('longPress', target),
      secondaryTap: (target, click) => this.nodeVerb('secondaryTap', target, click),
      hover: (target) => this.nodeVerb('hover', target),
      type: (target, value) => this.fill(target, { kind: 'literal', value }),
      typeParam: (target, path) => this.typeParam(target, path),
      typeSecret: async (target, name) => this.fill(target, { kind: 'secret', secret: this.declaredSecret(name) }),
      press: (target, key) => this.press(target, key),
      select: (target, value) => this.select(target, value),
      check: (target, checked) => this.check(target, checked),
      drag: (source, destination) => this.drag(source, destination),
      scrollTo: (target) => this.nodeVerb('scrollTo', target),
      upload: (target, paths) => this.upload(target, paths),
      scroll: (direction, target) => this.scroll(direction, target),
      scrollUntil: (text, direction, list) => this.scrollUntil(text, direction, list),
      navigate: (url) => this.navigate(url),
      back: () => this.back(),
      resize: (size) => this.resize(size),
      switchTab: (tab) => this.switchTab(tab),
      closeTab: (tab) => this.closeTab(tab),
      tapAt: (point) => this.pointVerb('tapAt', point),
      hoverAt: (point) => this.pointVerb('hoverAt', point),
      dragAt: (from, to) => this.pointPath('dragAt', from, to),
      swipeAt: (from, to) => this.pointPath('swipeAt', from, to),
      hitTest: (point) => this.hitTest(point),
      typeText: (value, typing) => this.typeText(value, typing?.replace === true),
      pressKey: (key) => this.pressKey(key),
      dismissKeyboard: () => this.dismissKeyboard(),
    };
  }

  private typeText(value: string, replace: boolean): Promise<void> {
    if (typeof value !== 'string') {
      throw new TestError('INVALID_ARGUMENT', 'typeText value must be a string');
    }
    return this.runAction('typeText', async () => {
      await this.session.keyboard.type(value, { replace }, this.accounting.actionOperation());
      return { name: 'typeText', value, replace };
    });
  }

  private pressKey(key: string): Promise<void> {
    requireKey(key);
    return this.runAction('pressKey', async () => {
      await this.session.keyboard.press(key, this.accounting.actionOperation());
      return { name: 'pressKey', key };
    });
  }

  private dismissKeyboard(): Promise<void> {
    return this.runAction('dismissKeyboard', async () => {
      await this.session.keyboard.dismiss(this.accounting.actionOperation());
      return { name: 'dismissKeyboard' };
    });
  }

  hitTest(point: ViewportPoint): Promise<PointHit> {
    requireFinitePoint(point, 'hitTest');
    return this.queue.run(() => {
      const observation = this.feed.requireLatest();
      const clamped = clampToViewport(point, observation.viewport);
      const hit = hitTest(observation, clamped);
      return Promise.resolve({
        point: clamped,
        ...(hit.control === undefined ? {} : { control: { id: hit.control.ref.id } }),
        ...(hit.under === undefined ? {} : { under: { id: hit.under.ref.id } }),
        summary: describePointHit({ point: clamped, control: hit.control, under: hit.under, observation }),
      });
    });
  }

  private nodeVerb(name: NodeActionName, target: ExecutorTarget, options?: Pick<ClickOptions, 'modifiers'>): Promise<void> {
    const modifiers = options?.modifiers === undefined ? undefined : requireClickModifiers(options.modifiers, name);
    return this.commitTargeted(NODE_ACTION_KINDS[name], target, (node) => this.performNode(name, node, modifiers));
  }

  private pointVerb(verb: PointActionName, point: ViewportPoint): Promise<PointTapResult> {
    requireFinitePoint(point, verb);
    const nodeVerb = POINT_VERBS[verb].node;
    return this.queue.run(async () => {
      const observation = this.feed.requireLatest();
      const clamped = clampToViewport(point, observation.viewport);
      const hit = hitTest(observation, clamped);
      const control = hit.control !== undefined && !this.verbs.has(verb) && this.verbs.has(nodeVerb) ? hit.control : undefined;
      const summary = describePointAction({
        verb,
        point: clamped,
        control: hit.control,
        under: hit.under,
        byId: control !== undefined,
        observation,
      });
      if (control !== undefined) {
        const target = { id: control.ref.id };
        await this.runActionNow(nodeVerb, () => this.targeted(target, (node) => this.performNode(nodeVerb, node)));
        return { point: clamped, target, summary };
      }
      if (!this.verbs.has(verb)) {
        throw new TestError(
          'UNSUPPORTED_CAPABILITY',
          `the point (${String(clamped.x)}, ${String(clamped.y)}) is on nothing the screen lists and this engine ${nodeVerb}s listed nodes only; ${nodeVerb} a node by id instead`,
        );
      }
      const handle = this.traceHandle(observation, hit.under);
      await this.runActionNow(verb, async () => {
        await this.session.performAt(clamped, { kind: nodeVerb }, this.accounting.actionOperation());
        return {
          name: verb,
          point: clamped,
          viewport: { width: observation.viewport.width, height: observation.viewport.height },
          ...handle,
        };
      });
      return { point: clamped, ...(hit.control === undefined ? {} : { target: { id: hit.control.ref.id } }), summary };
    });
  }

  private pointPath(verb: PointPathActionName, from: ViewportPoint, to: ViewportPoint): Promise<PointDragResult> {
    requireFinitePoint(from, verb);
    requireFinitePoint(to, verb);
    return this.queue.run(async () => {
      const observation = this.feed.requireLatest();
      const start = clampToViewport(from, observation.viewport);
      const end = clampToViewport(to, observation.viewport);
      const fromHit = hitTest(observation, start);
      const toHit = hitTest(observation, end);
      const byId =
        verb === 'dragAt' &&
        !this.verbs.has('dragAt') &&
        this.verbs.has('drag') &&
        fromHit.control !== undefined &&
        toHit.control !== undefined &&
        fromHit.control.ref.id !== toHit.control.ref.id;
      const summary = describePointDrag({
        did: verb === 'dragAt' ? 'Dragged' : 'Swiped',
        from: start,
        to: end,
        source: fromHit.control,
        destination: toHit.control,
        fromUnder: fromHit.under,
        toUnder: toHit.under,
        byId,
        observation,
      });
      if (byId) {
        const source = { id: fromHit.control.ref.id };
        const destination = { id: toHit.control.ref.id };
        await this.runActionNow('dragTo', () => this.targeted(source, (node) => this.dragOnto(node, destination)));
        return { from: start, to: end, source, destination, summary };
      }
      if (!this.verbs.has(verb)) {
        const path = `from (${String(start.x)}, ${String(start.y)}) to (${String(end.x)}, ${String(end.y)})`;
        throw new TestError(
          'UNSUPPORTED_CAPABILITY',
          verb === 'dragAt'
            ? `the drag ${path} does not join two different controls the screen lists and this engine drags listed nodes only; drag a node onto another by id instead`
            : `this engine takes no swipe between two points, so the swipe ${path} was not sent; scroll the viewport or a listed node instead`,
        );
      }
      const fromHandle = this.traceHandle(observation, fromHit.under);
      const toHandle = this.traceHandle(observation, toHit.under);
      await this.runActionNow(verb, async () => {
        await this.session.performAt(start, { kind: verb === 'dragAt' ? 'dragTo' : 'swipeTo', target: end }, this.accounting.actionOperation());
        return {
          name: verb,
          from: { point: start, ...fromHandle },
          to: { point: end, ...toHandle },
          viewport: { width: observation.viewport.width, height: observation.viewport.height },
        };
      });
      return {
        from: start,
        to: end,
        ...(fromHit.control === undefined ? {} : { source: { id: fromHit.control.ref.id } }),
        ...(toHit.control === undefined ? {} : { destination: { id: toHit.control.ref.id } }),
        summary,
      };
    });
  }

  runTool<T>(
    call: { name: string; mutates: boolean; replay?: ToolReplay },
    body: () => Promise<T>,
  ): Promise<T> {
    const run = async (): Promise<T> => {
      this.accounting.checkpoint();
      if (this.accounting.closed) throw new AgentError('CANCELLED', 'the step has ended');
      if (call.mutates) {
        this.assertAllowed('tool');
        this.accounting.reserveAction();
        await this.before();
        this.assertAllowed('tool');
        this.typedRun = [];
      }
      const trace = this.accounting.replayingTrace ? undefined : this.options.trace();
      const redact = this.runtime.redact;
      const queued: QueuedToolCall | undefined = call.mutates ? undefined : { name: call.name, trace };
      if (queued !== undefined) this.toolCalls.push(queued);
      if (call.mutates) {
        this.cutToolCalls();
        trace?.recordGap(call.name);
      }
      const replay = !call.mutates && trace?.recording === true && call.replay !== undefined && this.options.replaysTool?.(call.name) === true ? call.replay : undefined;
      const name = `${PROJECT_TOOL_EVENT_PREFIX}${call.name}`;
      let completed: CompletedToolCall | undefined;
      try {
        let input: JsonValue | undefined;
        if (replay !== undefined) {
          const snapshot = sanitizeToolInput(replay.input, redact);
          const derived = snapshot === undefined ? undefined : this.derivedInput(snapshot);
          if (queued !== undefined && derived !== undefined) queued.derived = derived;
          if (snapshot !== undefined && derived === undefined && (await replay.replayable(snapshot))) input = snapshot;
        }
        const overlapped = this.actionsRunning > 0;
        const timed = () => instrumentPhase(this.runtime, { api: this.accounting.api, kind: 'engine', phase: 'agent.action', name }, body);
        const value = call.mutates ? await this.inFlight(timed) : await timed();
        const output = input === undefined || overlapped ? undefined : plainToolOutput(value, redact);
        if (input !== undefined && output !== undefined) completed = { tool: call.name, input, output };
        if (call.mutates) {
          this.armAfter({ name: 'tool' });
          await this.notify('tool', (fields) => ({ ...fields, action: `${PROJECT_TOOL_EVENT_PREFIX}${call.name}`, summary: `ran ${call.name}` }));
        }
        return value;
      } finally {
        if (queued !== undefined) {
          queued.ended = { completed };
          this.recordToolCalls();
        }
      }
    };
    return call.mutates ? this.queue.run(run) : run();
  }

  private recordToolCalls(): void {
    let head = this.toolCalls[0];
    while (head?.ended !== undefined) {
      this.toolCalls.shift();
      head.trace?.recordToolCall(head.name, head.ended.completed, head.derived);
      head = this.toolCalls[0];
    }
  }

  cutToolCalls(): void {
    this.recordToolCalls();
    const cut = this.toolCalls;
    this.toolCalls = [];
    for (const call of cut) call.trace?.recordToolCall(call.name, undefined, call.derived);
  }

  private async inFlight<T>(body: () => Promise<T>): Promise<T> {
    this.cutToolCalls();
    this.actionsRunning += 1;
    try {
      return await body();
    } finally {
      this.actionsRunning -= 1;
    }
  }

  private get session() {
    this.assertMutable('input');
    return this.runtime.engine.session;
  }

  private get verbs() {
    return this.runtime.target.verbs;
  }

  private async performNode(name: NodeActionName, node: RedactedNode, modifiers?: readonly KeyModifier[]): Promise<RecordableAction> {
    const kind = NODE_ACTION_KINDS[name];
    const action: LocatorAction = modifiers !== undefined && isTapActionName(kind) ? { kind, modifiers } : { kind };
    await this.session.perform(node.ref, action, this.accounting.actionOperation());
    return { name, node, ...(modifiers === undefined ? {} : { modifiers }) };
  }

  private check(target: ExecutorTarget, checked: boolean): Promise<void> {
    if (typeof checked !== 'boolean') {
      throw new TestError('INVALID_ARGUMENT', 'check requires checked to be a boolean');
    }
    const kind = checked ? 'check' : 'uncheck';
    return this.commitTargeted(kind, target, async (node) => {
      await this.session.perform(node.ref, { kind }, this.accounting.actionOperation());
      return { name: 'check', node, checked };
    });
  }

  private drag(source: ExecutorTarget, destination: ExecutorTarget): Promise<void> {
    return this.commitTargeted('dragTo', source, (node) => this.dragOnto(node, destination));
  }

  private async dragOnto(node: RedactedNode, destination: ExecutorTarget): Promise<RecordableAction> {
    const dropped = this.feed.resolve(destination);
    await this.session.perform(node.ref, { kind: 'dragTo', target: dropped.node.ref }, this.accounting.actionOperation());
    return { name: 'drag', node, destination: { node: dropped.node, ...this.placementOf(dropped) } };
  }

  private upload(target: ExecutorTarget, paths: readonly string[]): Promise<void> {
    const authorized = authorizeUploadPaths(this.policyHost(), paths, this.runtime.config.projectRoot);
    return this.commitTargeted('setInputFiles', target, async (node) => {
      await this.session.perform(node.ref, { kind: 'setInputFiles', paths: authorized.resolved }, this.accounting.actionOperation());
      return { name: 'upload', node, paths: authorized.given };
    });
  }

  private back(): Promise<void> {
    return this.runAction('back', async () => {
      await this.session.app.back(this.accounting.operation());
      return { name: 'back' };
    });
  }

  private async resize(size: ViewportSize): Promise<void> {
    const { width, height } = requireViewportSize(size);
    await this.runAction('resize', async () => {
      await this.session.app.resize({ width, height }, this.accounting.operation());
      this.runtime.steps.attachViewport({ width, height, scale: 1 });
      return { name: 'resize', size: { width, height } };
    });
  }

  private async switchTab(tab: number): Promise<void> {
    if (!Number.isSafeInteger(tab) || tab < 1) {
      throw new TestError('INVALID_ARGUMENT', 'switchTab requires a tab number from 1');
    }
    await this.runAction('switchTab', async () => {
      await this.session.app.switchTab(tab - 1, this.accounting.operation());
      return { name: 'switchTab', tab: tab - 1 };
    });
  }

  private async closeTab(tab: number): Promise<void> {
    if (!Number.isSafeInteger(tab) || tab < 1) {
      throw new TestError('INVALID_ARGUMENT', 'closeTab requires a tab number from 1');
    }
    await this.runAction('closeTab', async () => {
      await this.session.app.closeTab(tab - 1, this.accounting.operation());
      return { name: 'closeTab', tab: tab - 1 };
    });
  }

  private typeParam(target: ExecutorTarget, path: string): Promise<'filled' | 'keyboard'> {
    const input = this.options.templates?.find(({ pointer }) => pointer === path);
    if (input === undefined) throw new TestError('INVALID_ARGUMENT', 'typeParam requires a JSON Pointer listed in step.inputParams');
    return fillWithKeyboardRecovery(
      () => this.fill(target, { kind: 'param', ...input }),
      this.actions, target, input.value, !this.accounting.replayingTrace && this.verbs.has('typeText'),
    );
  }

  private fill(target: ExecutorTarget, source: FillSource): Promise<void> {
    if (source.kind === 'literal' && typeof source.value !== 'string') {
      throw new TestError('INVALID_ARGUMENT', 'type value must be a string');
    }
    const name = source.kind === 'secret' ? 'typeSecret' : 'type';
    return this.commitTargeted(name, target, async (node) => {
      const value = source.kind === 'secret' ? await authorizeSecretFill(this.policyHost(), this.runtime, source.secret, node) : source.value;
      await this.session.perform(node.ref, { kind: 'fill', value, sensitive: source.kind === 'secret' }, this.accounting.actionOperation());
      return source.kind === 'secret' ? { name: 'typeSecret', node, secret: source.secret.name } : { name: 'type', node, source };
    });
  }

  private press(target: ExecutorTarget, key: string): Promise<void> {
    requireKey(key);
    return this.commitTargeted('press', target, async (node) => {
      await this.session.perform(node.ref, { kind: 'press', key }, this.accounting.actionOperation());
      return { name: 'press', node, key };
    });
  }

  private select(target: ExecutorTarget, value: string): Promise<void> {
    if (typeof value !== 'string' || value === '') {
      throw new TestError('INVALID_ARGUMENT', 'select value must be a non-empty option label');
    }
    return this.commitTargeted('selectOption', target, async (node) => {
      await this.session.perform(node.ref, { kind: 'selectOption', value }, this.accounting.actionOperation());
      return { name: 'select', node, value };
    });
  }

  private async scroll(direction: unknown, target: ExecutorTarget | undefined): Promise<void> {
    requireScrollDirection(direction);
    const viewport = async (): Promise<RecordableAction> => {
      await this.session.swipe({ kind: 'swipe', direction, ...SWIPE }, this.accounting.actionOperation());
      return { name: 'scroll', direction };
    };
    if (target === undefined) return this.runAction('scroll', viewport);
    await this.runAction('scroll', async () => {
      const resolved = target instanceof ReplayTarget ? this.feed.resolve(target) : resolveScrollTarget(this.feed, target);
      if (resolved === undefined) return viewport();
      return this.targeted(target, async (node, observation) => {
        await this.session.perform(
          node.ref,
          { kind: 'swipe', direction, ...SWIPE },
          this.accounting.actionOperation(),
        );
        return {
          name: 'scroll',
          direction,
          node,
          ...(node.rect === undefined ? {} : { spans: viewportShare(node.rect, observation.viewport) }),
        };
      }, resolved);
    });
  }

  private async scrollUntil(text: string, direction: unknown, list: ExecutorTarget | undefined): Promise<void> {
    if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_SCROLL_UNTIL_TEXT_CHARS) {
      throw new TestError('INVALID_ARGUMENT', `scroll to a text requires the text to reach, up to ${String(MAX_SCROLL_UNTIL_TEXT_CHARS)} characters`);
    }
    requireScrollDirection(direction);
    const needle = normalizeReading(text);
    const notFound = (why: string) => new TestError('LOCATOR_NOT_FOUND', `nothing reading ${JSON.stringify(text)} came into view ${why}`);
    await this.runAction('scrollUntil', async () => {
      let observation = this.feed.requireLatest();
      let paged: Pick<Extract<RecordableAction, { name: 'scrollUntil' }>, 'node' | 'spans'> = {};
      let previous: PageReading | undefined;
      let still = 0;
      let stale = 0;
      let intoViewGaveUp = false;
      let within = list;
      let screens = 0;
      const readFound = (seen: AgentObservation) => {
        if (seen.kind !== 'semantic') return undefined;
        const scope = within === undefined ? undefined : this.scrollTargetOrLost(within)?.node;
        return nodeReading(seen, needle, scope);
      };
      for (;;) {
        const found = readFound(observation);
        if (found !== undefined) {
          if (!this.verbs.has('scrollTo') || intoViewGaveUp) {
            if (isInViewport(found.rect, observation.viewport)) return { name: 'scrollUntil', text, direction, screens, ...paged };
          } else {
            const operation = this.accounting.actionOperation();
            try {
              await this.session.perform(found.ref, { kind: 'scrollIntoView' }, { ...operation, timeoutMs: Math.min(operation.timeoutMs, SCROLL_INTO_VIEW_LIMIT_MS) });
            } catch (cause) {
              this.accounting.checkpoint(cause);
              const engineError = asEngineError(cause);
              if (engineError?.code === 'NODE_STALE' && engineError.retryable && stale < MAX_STALE_RELOCATIONS) {
                stale += 1;
                observation = await this.lookInAction('raw');
                continue;
              }
              if (!scrollIntoViewGaveUp(cause)) throw cause;
              intoViewGaveUp = true;
              observation = await this.lookInAction('raw');
              this.accounting.checkpoint();
              continue;
            }
            if (isInViewport(found.rect, observation.viewport)) return { name: 'scrollUntil', text, direction, screens, ...paged };
            observation = await this.lookInAction('raw');
            const again = readFound(observation);
            if (again !== undefined && isInViewport(again.rect, observation.viewport)) return { name: 'scrollUntil', text, direction, screens, ...paged };
          }
        }
        if (screens >= MAX_SCROLL_UNTIL_SCREENS) throw notFound(`within ${String(MAX_SCROLL_UNTIL_SCREENS)} screens ${direction}`);
        const reading = observation.kind === 'semantic' ? readPage(observation) : undefined;
        still = reading !== undefined && previous !== undefined && !pageMoved(previous, reading) ? still + 1 : 0;
        if (still >= SCROLL_UNTIL_STILL_PAGES) throw notFound(`before the screen stopped moving ${direction}, after ${String(screens)} screens`);
        if (still >= SCROLL_UNTIL_WRONG_LIST_PAGES && within !== undefined) {
          within = undefined;
          still = 0;
        }
        const continuation = this.accounting.replayingTrace && list === undefined && found === undefined &&
          observation.kind === 'semantic' && !observation.truncated && previous !== undefined && reading !== undefined && pageLanded(previous, reading);
        previous = reading;
        const turned = await this.page(direction, within, continuation);
        paged = turned.paged;
        within = turned.within;
        observation = await this.readScrolledPage(previous);
        screens += 1;
      }
    });
  }

  private async lookInAction(mode: SettleMode, settledWhen?: (seen: AgentObservation) => boolean): Promise<AgentObservation> {
    const observation = await this.feed.look(mode, settledWhen);
    this.options.trace()?.observedInAction();
    return observation;
  }

  private async readScrolledPage(previous: PageReading | undefined): Promise<AgentObservation> {
    const landed = (seen: AgentObservation): boolean =>
      previous !== undefined && seen.kind === 'semantic' && pageLanded(previous, readPage(seen));
    const stillThere = (seen: AgentObservation): boolean =>
      previous !== undefined && seen.kind === 'semantic' && !pageMoved(previous, readPage(seen));
    let observation = await this.lookInAction('held-still', landed);
    const beatEnds = Date.now() + HELD_STILL_MS;
    while (stillThere(observation) && this.accounting.remainingMs() > SETTLE_POLL_MS) {
      const pause = Math.min(SETTLE_POLL_MS, beatEnds - Date.now());
      if (pause <= 0) break;
      await sleep(pause, this.accounting.signal);
      observation = await this.lookInAction('raw');
    }
    return observation;
  }

  private async page(
    direction: ScrollDirection,
    list: ExecutorTarget | undefined,
    continuation: boolean,
  ): Promise<{ paged: Pick<Extract<RecordableAction, { name: 'scrollUntil' }>, 'node' | 'spans'>; within: ExecutorTarget | undefined }> {
    const resolved = list === undefined ? undefined : this.scrollTargetOrLost(list);
    const swipe = { kind: 'swipe', direction, ...SCROLL_STEP } as const;
    if (resolved === undefined) {
      await this.session.swipe(continuation ? { ...swipe, continuation: true } : swipe, this.accounting.actionOperation());
      return { paged: {}, within: undefined };
    }
    const { node, observation } = resolved;
    await this.session.perform(node.ref, swipe, this.accounting.actionOperation());
    return { paged: { node, ...(node.rect === undefined ? {} : { spans: viewportShare(node.rect, observation.viewport) }) }, within: list };
  }

  private scrollTargetOrLost(list: ExecutorTarget): Resolved | undefined {
    try {
      return resolveScrollTarget(this.feed, list);
    } catch (cause) {
      if (cause instanceof AgentError && cause.code === 'LOCATOR_NOT_FOUND') return undefined;
      throw cause;
    }
  }

  private async navigate(url: string): Promise<void> {
    if (typeof url !== 'string' || url.trim() === '') {
      throw new TestError('INVALID_ARGUMENT', 'navigate requires a URL');
    }
    const trimmed = url.trim();
    if (URL.canParse(trimmed, CREDENTIAL_PROBE_BASE)) {
      const parsed = new URL(trimmed, CREDENTIAL_PROBE_BASE);
      if (parsed.username !== '' || parsed.password !== '') {
        throw new ConfigurationError('POLICY_DENIED', 'navigate refuses a URL with credentials');
      }
    }
    await this.runAction('navigate', async () => {
      await this.session.app.navigate(trimmed, this.accounting.operation());
      return { name: 'navigate', url: appNavigation(trimmed, this.runtime.engine.session.baseUrl?.origin) };
    });
  }

  private declaredSecret(name: string): Secret {
    const secret = this.options.secrets.get(name);
    if (secret === undefined) {
      const declared = [...this.options.secrets.keys()].map((known) => `"${known}"`).join(', ');
      throw new AgentError(
        'POLICY_DENIED',
        `secret "${name}" was not declared in this step's params, which declare ${declared === '' ? 'no secrets' : declared}; ` +
          'type a value the step gives in plain text as ordinary text',
      );
    }
    return secret;
  }

  private runAction(name: GrammarActionName, body: () => Promise<RecordableAction>): Promise<void> {
    return this.queue.run(() => this.runActionNow(name, body));
  }

  private assertMutable(name: string): void {
    if (this.options.trace()?.verifyOnly) {
      throw this.accounting.fatalize(new AgentError('POLICY_DENIED', `replay verification cannot perform ${name}`));
    }
  }

  private assertAllowed(name: string): void {
    this.assertMutable(name);
    if (this.options.readOnly === true && !ASSERTION_ACTIONS.has(name)) {
      throw this.accounting.fatalize(new AgentError('POLICY_DENIED', `agent.assert cannot perform ${name}`));
    }
  }

  private async runActionNow(name: GrammarActionName, body: () => Promise<RecordableAction>): Promise<void> {
    this.assertAllowed(name);
    this.accounting.reserveAction();
    await this.before();
    this.assertAllowed(name);
    this.options.trace()?.beforeDispatch();
    const redaction = { redact: this.runtime.redact, redactCut: this.runtime.redactCut };
    let action: RecordableAction;
    try {
      action = await this.inFlight(() =>
        instrumentPhase(
          this.runtime,
          { api: this.accounting.api, kind: 'engine', phase: 'agent.action', name },
          body,
          (committed) => ({ detail: describeAction(committed, redaction).summary }),
        ),
      );
    } catch (cause) {
      if (hasCause(cause, ({ code }) => code === 'ACTION_MAY_HAVE_COMMITTED' || code === 'ENGINE_FAILURE')) {
        this.options.trace()?.markUnconfirmedAction();
      }
      this.accounting.checkpoint(cause);
      throw cause;
    }
    if (action.name !== 'scrollUntil' || this.verbs.has('scrollTo')) this.actedFrom = this.feed.latest;
    else if (action.screens > 0) this.actedFrom = undefined;
    this.armAfter(action);
    this.recordTrace(action);
    await this.notify(action.name, (fields) => actionEvent(action, { ...fields, summary: describeAction(action, redaction).summary }));
  }

  private recordTrace(action: RecordableAction): void {
    const trace = this.options.trace();
    if (trace === undefined) return;
    let input: string | undefined;
    if (action.name === 'type') input = action.source.value;
    else if (action.name === 'typeText') input = action.value;
    if ((action.name === 'press' || action.name === 'pressKey') && [...action.key].length === 1) input = action.key;
    if (!this.accounting.replayingTrace && input !== undefined) {
      const focusedPurpose = this.feed.oneTimeCodeShown ? 'one-time-code' : undefined;
      const purpose = action.name === 'type' || action.name === 'press' ? action.node.inputPurpose : focusedPurpose;
      const derived = derivedReason(input, this.options.instruction, this.options.params, {
        ...this.feed.evidence(),
        inputPurpose: purpose,
      });
      const index = trace.recordedCount;
      if (derived === undefined) trace.record(action);
      else trace.recordDerivedGap(derived);
      this.joinTyped(trace, index, input);
      return;
    }
    if (!keepsTypedRun(action)) this.typedRun = [];
    trace.record(action);
  }

  private derivedInput(input: JsonValue): DerivedReason | undefined {
    const evidence = this.feed.evidence();
    for (const word of jsonWords(input, { keys: false })) {
      if (typeof word === 'number' && Number.isInteger(word) && Math.abs(word) < SMALL_INPUT_NUMBER) continue;
      const reason = derivedReason(String(word), this.options.instruction, this.options.params, evidence);
      if (reason !== undefined) return reason;
    }
    return undefined;
  }

  private joinTyped(trace: StepTraceSession, index: number | undefined, value: string): void {
    if (index === undefined) return;
    this.typedRun.push({ index, value });
    if (this.typedRun.length > MAX_TYPED_RUN) this.typedRun.shift();
    for (let start = 0; start < this.typedRun.length - 1; start += 1) {
      const joined = this.typedRun.slice(start).map((typed) => typed.value).join('');
      const reason = derivedJoinReason(joined, this.options.instruction, this.options.params, this.feed.evidence());
      if (reason === undefined) continue;
      trace.gapFrom(this.typedRun[start]!.index, reason);
      return;
    }
  }

  private async notify(kind: RecordedAction['name'], event: (fields: Pick<ActionEvent, 'index' | 'source'>) => ActionEvent): Promise<void> {
    const hook = this.options.onAction;
    if (hook === undefined || this.accounting.closed) return;
    await this.invokeHook('onAction', async () => {
      await this.feed.settleNow(SETTLE_AFTER[kind].look);
      this.options.trace()?.observedAfterAction();
      await hook(
        event({
          index: this.accounting.metrics.actionSteps,
          source: this.accounting.replayingTrace ? 'replay' : 'model',
        }),
      );
    });
  }

  private async before(): Promise<void> {
    const hook = this.options.onBeforeAction;
    if (hook === undefined || this.accounting.closed) return;
    await this.invokeHook('onBeforeAction', async () => {
      await hook({
        index: this.accounting.metrics.actionSteps,
        source: this.accounting.replayingTrace ? 'replay' : 'model',
      });
      this.accounting.checkpoint();
    });
  }

  private async invokeHook(name: 'onAction' | 'onBeforeAction', body: () => Promise<void>): Promise<void> {
    try {
      await body();
    } catch (cause) {
      if (cause === this.accounting.hardStop || this.accounting.signal.aborted) throw cause;
      const error = toAgentError(cause);
      const code = RUNTIME_CODES.has(error.code) ? 'ACTION_FAILED' : error.code;
      throw this.accounting.fatalize(new ActionHookError(code, `${this.accounting.api} ${name} failed: ${error.message}`, { cause }));
    }
  }

  private armAfter(action: RecordableAction | { readonly name: 'tool' }): void {
    if (action.name === 'scrollUntil' && !this.verbs.has('scrollTo')) return;
    const replaying = this.options.trace()?.replaying === true;
    const changeWaitMs = changeWaitAfter(action, { replaying });
    if (changeWaitMs === undefined) return;
    const before = this.feed.latest;
    let confirmsChange: ConfirmsChange<AgentObservation> | undefined;
    if (replaying && action.name === 'switchTab' && before?.tabs !== undefined && before.tabs.active !== action.tab + 1) {
      const { count } = before.tabs;
      const onTab = (seen: AgentObservation) => seen.tabs?.active === action.tab + 1 && seen.tabs.count === count;
      confirmsChange = (previous, current) => onTab(previous) && onTab(current);
    } else if (replaying && action.name === 'dismissKeyboard' && keyboardIsHidden(before)) {
      confirmsChange = (previous, current, firstPair) => firstPair && keyboardIsHidden(previous) && keyboardIsHidden(current);
    }
    this.feed.armChange(changeWaitMs, confirmsChange);
  }

  private commitTargeted(
    name: GrammarActionName,
    target: ExecutorTarget,
    perform: (node: RedactedNode) => Promise<RecordableAction>,
  ): Promise<void> {
    return this.runAction(name, () => this.targeted(target, perform));
  }

  private async targeted(
    target: ExecutorTarget,
    perform: (node: RedactedNode, observation: SemanticAgentObservation) => Promise<RecordableAction>,
    resolved = this.feed.resolve(target),
  ): Promise<RecordableAction> {
    let { node, observation } = resolved;
    let sawSemanticTwins = false;
    let sawGlobalAmbiguity = false;
    const otherNodeTestIds = new Set<string>();
    for (let relocations = 0; ; relocations += 1) {
      const placement = this.placementOf({ node, observation });
      sawSemanticTwins ||= placement.twinsWithoutTestId === true || hasTwinsWithoutTestId(node, undefined, observation.nodes);
      for (const candidate of observation.nodes.values()) {
        if (candidate.ref.id === node.ref.id || candidate.testId === undefined) continue;
        const testId = describeTarget(candidate)?.testId;
        if (testId !== undefined) otherNodeTestIds.add(testId);
      }
      const described = describeTarget(node);
      if (
        described !== undefined &&
        described.testId === undefined &&
        !(relocateDescriptor(described, observation.nodes).kind === 'found' && matchedTierRank(described, observation.nodes) === 0)
      ) {
        sawGlobalAmbiguity = true;
      }
      const targetTestId = described?.testId;
      try {
        return { ...(await perform(node, observation)), ...placement };
      } catch (cause) {
        const engineError = asEngineError(cause);
        if (engineError?.code !== 'NODE_STALE' || !engineError.retryable) throw cause;
        const retryPlacement: Placement = sawSemanticTwins ? { ...placement, twinsWithoutTestId: true } : placement;
        const allowGlobalStrict = targetTestId === undefined ? !sawGlobalAmbiguity : !otherNodeTestIds.has(targetTestId);
        const relocated =
          relocations < MAX_STALE_RELOCATIONS
            ? await this.feed.relocate(node, target, observation, retryPlacement, allowGlobalStrict)
            : undefined;
        if (relocated === undefined) {
          throw new AgentError('LOCATOR_NOT_FOUND', 'the target node left the screen before the action reached it', {
            cause,
          });
        }
        this.options.trace()?.beforeDispatch();
        node = relocated.node;
        observation = relocated.observation;
      }
    }
  }

  private placementOf({ node, observation }: Resolved): Placement {
    const within = containerKey(node.ref.id, observation.nodes, observation.parents);
    const idScope = recordingIdScope(node, within, observation.nodes, observation.parents);
    const position = describePosition(node, within, observation.nodes);
    const twinned = hasTwinsWithoutTestId(node, within, observation.nodes);
    const earlier = (position !== undefined || twinned) && observation === this.actedFrom;
    return {
      ...(within === undefined ? {} : { within }),
      ...(idScope === undefined ? {} : { idScope }),
      ...(position === undefined ? {} : { position }),
      ...(twinned ? { twinsWithoutTestId: true } : {}),
      ...(earlier ? { countedOnEarlierLook: true } : {}),
    };
  }

  private traceHandle(observation: AgentObservation, under: RedactedNode | undefined): Omit<PlacedPoint, 'point'> {
    if (under === undefined || observation.kind !== 'semantic' || under.ref.id === observation.tree.ref.id) return {};
    return { under, ...this.placementOf({ node: under, observation }) };
  }

  private policyHost() {
    return { recordPolicy: (policy: string, decision: 'allowed' | 'denied', code?: string) => recordPolicyEvent(this.runtime.steps, policy, decision, code) };
  }

}

function keyboardIsHidden(seen: AgentObservation | undefined): boolean {
  return seen?.kind === 'semantic' && seen.keyboardVisible === false && !seen.truncated && !isTransitionalObservation(seen);
}

function isInViewport(rect: SemanticNode['rect'], viewport: { readonly width: number; readonly height: number }): boolean {
  if (rect === undefined) return true;
  return rect.x < viewport.width && rect.y < viewport.height && rect.x + rect.width > 0 && rect.y + rect.height > 0;
}

