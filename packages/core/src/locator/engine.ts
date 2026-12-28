import {
  diagnosticCall,
  type TargetSession,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type EngineCall,
  type PointerAction,
  type ScrollEdge,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '../engine/surface.ts';
import {
  asEngineError,
  ConfigurationError,
  E2EError,
  isE2EError,
  redactDiagnostic,
  TestError,
  translateEngineError,
  withHint,
  type ErrorDetails,
} from '../internal/errors.ts';
import { isTypoOf } from '../internal/suggest.ts';
import { bound, collapseText } from '../internal/text.ts';
import { keyLabel, requireKey } from '../internal/keys.ts';
import { isPixelPoint, resolveScreenPoint } from '../internal/geometry.ts';
import { describeExpression, expressionHints, filterSpine } from './expression.ts';
import { pinnedScreenHint } from './pinned-hint.ts';
import { abortError, cancelledError, Deadline, MAX_TIMER_MS, pollDelay, pollReads, ReadWindow, sleep, StepDeadline, stepTimeout } from '../internal/time.ts';
import { timestamp } from '../internal/ids.ts';
import { obj } from '../internal/objects.ts';
import { targetLabel } from '../cache/trace.ts';
import type { AttemptBudget } from '../run/budget.ts';
import type { StepEvent } from '../run/steps.ts';
import type { ScreenPoint } from '../types.ts';

type ScreenPointerAction = WithScreenTarget<PointerAction>;

type WithScreenTarget<A> = { readonly [K in keyof A]: K extends 'target' ? ScreenPoint : A[K] };

type InPixels<P extends readonly ScreenPoint[]> = { readonly [K in keyof P]: ViewportPoint };

export function isNodeVisible(node: SemanticNode | null): node is SemanticNode {
  return node !== null && node.states?.hidden !== true;
}

export function attributeOf(node: SemanticNode, name: string): string | null {
  const attributes = node.attributes;
  if (attributes === undefined) return null;
  const key = Object.hasOwn(attributes, name) ? name : name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return Object.hasOwn(attributes, key) ? (attributes[key] ?? null) : null;
}

export function readsFieldValue(attribute: string): boolean {
  return attribute.toLowerCase() === 'value';
}

export function denySecureRead(nodes: readonly SemanticNode[], label: string): void {
  if (nodes.some((node) => node.states?.secure === true)) {
    throw new ConfigurationError('POLICY_DENIED', `reading values from a secure field is denied: ${label}`);
  }
}

type MissingFrame = 'wait' | 'empty';

const STEP_COUNT_BUDGET_MS = 500;

interface LocatorEngineOptions {
  readonly session: TargetSession;
  readonly budget: Pick<AttemptBudget, 'signal' | 'deadline'>;
  readonly runId: string;
  readonly attemptId: string;
  readonly actionTimeout: number;
  readonly assertionTimeout: number;
  readonly lifecycleTimeout?: number;
  readonly navigationTimeout?: number;
  readonly recordEvent?: (event: StepEvent) => void;
  readonly redact?: (text: string) => string;
}

interface SharedOptions {
  current: LocatorEngineOptions;
}

type ActionBuilder = (deadline: Deadline, node: SemanticNode) => Promise<LocatorAction>;

interface Resolved {
  readonly node: SemanticNode;
  readonly waitedMs: number;
}

export class LocatorEngine {
  private constructor(
    private readonly shared: SharedOptions,
    readonly screen: string | undefined,
    private readonly origin: EngineCall['origin'],
  ) {}

  static create(options: LocatorEngineOptions): LocatorEngine {
    return new LocatorEngine({ current: options }, undefined, 'test');
  }

  private get options(): LocatorEngineOptions {
    return this.shared.current;
  }

  private set options(next: LocatorEngineOptions) {
    this.shared.current = next;
  }

  onScreen(screen: string): LocatorEngine {
    return new LocatorEngine(this.shared, screen, this.origin);
  }

  forAgent(): LocatorEngine {
    return new LocatorEngine(this.shared, this.screen, 'agent');
  }

  setDefaultTimeouts(timeouts: { readonly action: number; readonly assertion: number; readonly lifecycle?: number; readonly navigation?: number }): () => void {
    const previous = this.options;
    this.options = {
      ...previous,
      actionTimeout: timeouts.action,
      assertionTimeout: timeouts.assertion,
      ...(timeouts.lifecycle === undefined ? {} : { lifecycleTimeout: timeouts.lifecycle }),
      ...(timeouts.navigation === undefined ? {} : { navigationTimeout: timeouts.navigation }),
    };
    return () => { this.options = previous; };
  }

  get lifecycleTimeout(): number | undefined {
    return this.options.lifecycleTimeout;
  }

  get navigationTimeout(): number | undefined {
    return this.options.navigationTimeout;
  }

  get session(): TargetSession {
    return this.options.session;
  }

  get signal(): AbortSignal {
    return this.options.budget.signal;
  }

  get assertionTimeout(): number {
    return this.options.assertionTimeout;
  }

  get actionTimeout(): number {
    return this.options.actionTimeout;
  }

  recordEvent(event: StepEvent): void {
    this.options.recordEvent?.(event);
  }

  redact(text: string): string {
    return this.options.redact?.(text) ?? text;
  }

  operation(timeoutMs?: number): EngineCall {
    return this.operationWithin(this.capped(timeoutMs));
  }

  async missHint(): Promise<string> {
    const hint = await pinnedScreenHint(this.session.windows, this.screen, () => this.operationWithin(Deadline.min(new Deadline(STEP_COUNT_BUDGET_MS), this.options.budget.deadline)));
    if (this.signal.aborted) throw abortError(this.signal, () => cancelledError());
    return hint;
  }

  reads(deadline: Deadline): ReadWindow {
    return new ReadWindow(deadline, this.options.budget.deadline);
  }

  deadline(timeoutMs?: number): StepDeadline {
    return this.capped(stepTimeout(timeoutMs, 'the step'));
  }

  private capped(timeoutMs: number | undefined): StepDeadline {
    return new StepDeadline(timeoutMs ?? this.options.actionTimeout, this.options.budget.deadline);
  }

  operationWithin(deadline: Deadline): EngineCall {
    return this.readOperation(deadline.remaining());
  }

  readOperation(timeoutMs: number): EngineCall {
    if (this.signal.aborted && isE2EError(this.signal.reason)) throw this.signal.reason;
    return {
      signal: this.signal,
      timeoutMs: Math.min(MAX_TIMER_MS, Math.max(1, timeoutMs)),
      origin: this.origin,
      ...(this.screen === undefined ? {} : { screenId: this.screen }),
    };
  }

  private checkAction(action: LocatorAction): void {
    if (!this.session.actions.has(action.kind)) {
      if (action.kind === 'setInputFilePayloads') {
        throw new ConfigurationError(
          'UNSUPPORTED_CAPABILITY',
          `in-memory files for setInputFiles are not available on this target; update its engine${
            this.session.actions.has('setInputFiles') ? ' or pass a file path' : ''
          }`,
        );
      }
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `the "${action.kind}" action is not available on this target: its engine declares ${
          this.session.actions.size === 0 ? 'no actions' : [...this.session.actions].join(', ')
        }`,
      );
    }
    if ('modifiers' in action && action.modifiers !== undefined && action.modifiers.length > 0 && !this.session.tapModifiers) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `modifiers on the "${action.kind}" action are not available on this target: its engine does not declare actions.modifiers`,
      );
    }
    if (action.kind === 'press') requireKey(action.key);
  }

  private checkPointerAction(action: Pick<PointerAction, 'kind'>): void {
    if (!this.session.pointerActions.has(action.kind)) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `the "${action.kind}" action at a point is not available on this target: its engine declares ${
          this.session.pointerActions.size === 0
            ? 'no pointer actions'
            : [...this.session.pointerActions].join(', ')
        }`,
      );
    }
  }

  private async resolveOnce(
    expression: LocatorExpression,
    reads: ReadWindow,
    missingFrame: MissingFrame = 'wait',
    diagnostic = false,
    signal: AbortSignal = this.signal,
  ): Promise<readonly SemanticNode[]> {
    let retried: unknown;
    const startedMs = Date.now();
    for (;;) {
      try {
        return await reads.read((timeoutMs) => {
          const operation = { ...this.readOperation(timeoutMs), signal };
          return this.session.locateNodes(expression, diagnostic ? diagnosticCall(operation) : operation);
        });
      } catch (cause) {
        if (retried !== undefined && reads.cutOff(cause)) throw translateLocatorError(retried, expression, true);
        const engineError = asEngineError(cause);
        if (engineError?.retryable === true) {
          if (missingFrame === 'empty' && engineError.code === 'FRAME_NOT_FOUND') return [];
          if (!reads.deadline.expired()) {
            retried = cause;
            const now = Date.now();
            await sleep(Math.min(pollDelay(now - startedMs), reads.deadline.remaining(now)), signal);
            continue;
          }
          throw translateLocatorError(cause, expression, true);
        }
        throw translateLocatorError(cause, expression);
      }
    }
  }

  async resolveExactlyOne(expression: LocatorExpression, deadline: Deadline): Promise<NodeRef> {
    return (await this.resolveCounted(expression, this.reads(deadline))).node.ref;
  }

  private async resolveCounted(expression: LocatorExpression, reads: ReadWindow): Promise<Resolved> {
    const { deadline } = reads;
    const startedMs = Date.now();
    const notFound = async (cause?: unknown) => {
      const waitedMs = deadline instanceof StepDeadline ? deadline.elapsed() : Date.now() - startedMs;
      const lines = await this.candidateDiagnostics(expression, 'missing');
      return new TestError('LOCATOR_NOT_FOUND', withHint(`locator matched no nodes within ${describeExpression(expression)}${lines}`, await this.missHint()), {
        details: locatorDetails(expression, waitedMs),
        ...(cause === undefined ? {} : { cause }),
      });
    };
    let sampled = false;
    for (let rounds = 1; ; rounds += 1) {
      let nodes: readonly SemanticNode[];
      try {
        nodes = await this.resolveOnce(expression, reads);
      } catch (cause) {
        if (sampled && reads.cutOff(cause)) throw await notFound(cause);
        throw cause;
      }
      sampled = true;
      const node = await this.singleOf(nodes, expression);
      if (node !== null) return { node, waitedMs: rounds > 1 ? Date.now() - startedMs : 0 };
      if (deadline.expired()) throw await notFound();
      await sleep(Math.min(pollDelay(Date.now() - startedMs), deadline.remaining()), this.signal);
    }
  }

  private async candidateDiagnostics(expression: LocatorExpression, failure: 'missing' | 'ambiguous'): Promise<string> {
    const spine = filterSpine(expression);
    const base = spine[0] ?? expression;
    const named = failure === 'missing' && base.kind === 'query' && base.query.kind === 'role' ? base : undefined;
    if (named?.query.name?.kind !== 'string' && spine.length === 0) return '';
    let baseMissing = spine.length === 0;
    let previous: readonly SemanticNode[] = [];
    let hint = '';
    const deadline = Deadline.min(new Deadline(STEP_COUNT_BUDGET_MS), this.options.budget.deadline);
    const lines: string[] = [];
    try {
      for (const prefix of spine) {
        if (deadline.expired()) break;
        const nodes = await this.resolveOnce(prefix, new ReadWindow(deadline), 'empty', true);
        if (prefix === base) baseMissing = nodes.length === 0;
        lines.push(`${describeExpression(prefix)}: ${nodes.length}`);
        const droppedAll = previous.length > 0 && nodes.length === 0;
        if (failure === 'missing' && droppedAll && prefix.kind === 'filter') {
          const { hasText, hasNotText, has, hasNot } = prefix;
          if (hasText?.kind === 'string' && hasNotText === undefined && has === undefined && hasNot === undefined) {
            hint = this.nearMisses(previous, hasText.value);
          }
        }
        previous = nodes;
      }
      if (named?.query.name?.kind === 'string' && baseMissing && !deadline.expired()) {
        const { name, ...query } = named.query;
        const nodes = await this.resolveOnce({ ...named, query }, new ReadWindow(deadline), 'empty', true);
        hint = this.nearMisses(nodes, name.value);
      }
    } catch {
      if (this.signal.aborted) throw abortError(this.signal, () => cancelledError());
      if (lines.length !== spine.length) return '';
    }
    if (lines.length === 0) return hint;
    const stopped = lines.length < spine.length ? `, walk stopped after ${lines.length} of ${spine.length} steps` : '';
    return `; candidates left after each filter step${stopped}, counted after the failure:\n${lines.join('\n')}${hint}`;
  }

  private nearMisses(nodes: readonly SemanticNode[], requested: string): string {
    const wanted = collapseText(requested);
    const needle = wanted.toLowerCase();
    if (!needle) return '';
    const redact = (text: string) => redactDiagnostic(this.redact(text));
    const names = new Set<string>();
    for (const node of nodes) {
      if (node.states?.secure || !node.name) continue;
      const name = redact(collapseText(redact(node.name)));
      if (!name || name === wanted) continue;
      if (!name.toLowerCase().includes(needle) && (needle.length > 80 || !isTypoOf(needle, name))) continue;
      names.add(JSON.stringify(bound(name, 60)));
      if (names.size === 3) break;
    }
    return names.size === 0 ? '' : `; did you mean ${[...names].join(', ')}?`;
  }

  private async singleOf(nodes: readonly SemanticNode[], expression: LocatorExpression): Promise<SemanticNode | null> {
    if (nodes.length <= 1) return nodes[0] ?? null;
    const lines = await this.candidateDiagnostics(expression, 'ambiguous');
    throw new TestError('LOCATOR_AMBIGUOUS', `locator matched ${nodes.length} nodes, expected exactly one: ${describeExpression(expression)}${lines}`, {
      details: { ...locatorDetails(expression), matches: nodes.length },
    });
  }

  async read(expression: LocatorExpression): Promise<SemanticNode> {
    return (await this.resolveCounted(expression, this.reads(this.deadline(this.options.actionTimeout)))).node;
  }

  async readAllNow(
    expression: LocatorExpression,
    reads: ReadWindow = new ReadWindow(this.deadline(this.options.actionTimeout)),
    signal?: AbortSignal,
  ): Promise<readonly SemanticNode[]> {
    return this.resolveOnce(expression, reads, 'empty', false, signal);
  }

  async tryRead(
    expression: LocatorExpression,
    reads: ReadWindow,
    missingFrame: MissingFrame = 'wait',
    signal?: AbortSignal,
  ): Promise<{ node: SemanticNode | null; count: number }> {
    return this.readOne(expression, reads, missingFrame, signal);
  }

  async readViewport(
    expression: LocatorExpression,
    reads: ReadWindow,
    signal: AbortSignal = this.signal,
  ): Promise<{ node: SemanticNode | null; count: number; stale: boolean; intersection?: ViewportIntersection }> {
    if (!this.session.measuresViewport) {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        'toBeInViewport is not available on this target: its engine does not implement measureViewportIntersection',
      );
    }
    const { node, count } = await this.readOne(expression, reads, 'empty', signal);
    if (node === null) return { node, count, stale: false };
    try {
      const intersection = await reads.read((timeoutMs) =>
        this.session.viewportIntersection(node.ref, { ...this.readOperation(timeoutMs), signal }),
      );
      return { node, count, stale: false, intersection };
    } catch (cause) {
      const engineError = asEngineError(cause);
      if (engineError?.code === 'NODE_STALE' && engineError.retryable) return { node, count, stale: true };
      throw translateLocatorError(cause, expression);
    }
  }

  async readNow(expression: LocatorExpression): Promise<SemanticNode | null> {
    const { node } = await this.readOne(expression, new ReadWindow(this.deadline(this.options.actionTimeout)), 'empty');
    return node;
  }

  private async readOne(
    expression: LocatorExpression,
    reads: ReadWindow,
    missingFrame: MissingFrame,
    signal?: AbortSignal,
  ): Promise<{ node: SemanticNode | null; count: number }> {
    const node = await this.singleOf(await this.resolveOnce(expression, reads, missingFrame, false, signal), expression);
    return { node, count: node === null ? 0 : 1 };
  }

  async perform(
    expression: LocatorExpression,
    action: LocatorAction | ActionBuilder,
    timeoutMs?: number,
  ): Promise<void> {
    await this.performUntil(expression, action, this.deadline(timeoutMs));
  }

  supports(kind: LocatorAction['kind']): boolean {
    return this.session.actions.has(kind);
  }

  async scrollTo(expression: LocatorExpression | undefined, edge: ScrollEdge, timeoutMs?: number): Promise<void> {
    const action = { kind: 'scrollTo', edge } as const;
    this.checkAction(action);
    const deadline = this.deadline(timeoutMs);
    const target = expression === undefined ? '' : `: ${describeExpression(expression)}`;
    const notReached = (cause: unknown): TestError | undefined => {
      const engineError = asEngineError(cause);
      if (engineError?.code !== 'OPERATION_TIMEOUT' && engineError?.code !== 'ACTION_MAY_HAVE_COMMITTED') return undefined;
      return new TestError('ACTION_FAILED', `scrollTo('${edge}') did not reach the edge within ${deadline.endsAt - deadline.startedAt}ms (${engineError.message})${target}`, { cause });
    };
    if (expression === undefined) await this.scrollScreenTo(action, deadline, notReached);
    else await this.performUntil(expression, action, deadline, notReached);
  }

  private async scrollScreenTo(
    action: Extract<LocatorAction, { kind: 'scrollTo' }>,
    deadline: Deadline,
    notReached: (cause: unknown) => TestError | undefined,
  ): Promise<void> {
    const startedAt = timestamp();
    const startedMs = Date.now();
    const fail = (failure: Error & { readonly code: string }): never => {
      this.recordEvent({
        kind: 'engine',
        name: action.kind,
        startedAt,
        durationMs: Date.now() - startedMs,
        status: this.signal.aborted ? 'cancelled' : 'failed',
        code: failure.code,
        detail: `scrollTo ${action.edge} on the screen`,
      });
      throw failure;
    };
    let root: NodeRef;
    try {
      root = await this.session.rootRef(this.operationWithin(deadline));
    } catch (cause) {
      return fail(translateLocatorError(cause));
    }
    for (;;) {
      if (deadline.expired()) return fail(this.lateAction(action.kind, 'the screen'));
      try {
        await this.session.perform(root, action, this.operationWithin(deadline));
        break;
      } catch (cause) {
        const engineError = asEngineError(cause);
        if (engineError?.code !== 'NODE_STALE' || !engineError.retryable || deadline.expired()) {
          return fail(notReached(cause) ?? translateLocatorError(cause));
        }
      }
      try {
        root = (await this.session.observe(this.operationWithin(deadline))).root;
      } catch (cause) {
        return fail(translateLocatorError(cause));
      }
    }
    this.recordEvent({
      kind: 'engine',
      name: action.kind,
      startedAt,
      durationMs: Date.now() - startedMs,
      status: 'passed',
      detail: `scrollTo ${action.edge} on the screen`,
    });
  }

  async performAt(point: ScreenPoint, action: ScreenPointerAction, timeoutMs?: number): Promise<void> {
    this.checkPointerAction(action);
    const deadline = this.deadline(timeoutMs);

    if (!('target' in action)) {
      const [at] = await this.inPixels([point], deadline);
      await this.dispatchAt(at, action, deadline);
      return;
    }
    const [from, to] = await this.inPixels([point, action.target], deadline);
    await this.dispatchAt(from, { ...action, target: to }, deadline);
  }

  private async inPixels<const P extends readonly ScreenPoint[]>(points: P, deadline: Deadline): Promise<InPixels<P>> {
    if (points.every(isPixelPoint)) return points as InPixels<P>;
    const viewport = await this.viewport(deadline);
    return points.map((point) => resolveScreenPoint(point, viewport)) as InPixels<P>;
  }

  async viewport(deadline: Deadline): Promise<ViewportSize> {
    return (await this.session.observe(this.operationWithin(deadline))).viewport;
  }

  async performWithin(
    expression: LocatorExpression,
    offset: ViewportPoint,
    action: PointerAction,
    timeoutMs?: number,
  ): Promise<void> {
    this.checkPointerAction(action);
    const deadline = this.deadline(timeoutMs);
    if (this.session.actions.has('scrollIntoView')) {
      await this.performUntil(expression, { kind: 'scrollIntoView' }, deadline);
    }
    let origin: ViewportPoint | undefined;
    await pollReads({
      deadline,
      signal: this.signal,
      negated: false,
      reads: this.reads(deadline),
      evaluate: async (reads) => {
        if (deadline.expired()) return false;
        const { node } = await this.tryRead(expression, reads);
        if (!isNodeVisible(node) || node.rect === undefined) return false;
        origin = node.origin ?? node.rect;
        return true;
      },
      onTimeout: (cause) =>
        new TestError('LOCATOR_NOT_FOUND', `locator did not become visible with a box to act within: ${describeExpression(expression)}`, {
          details: locatorDetails(expression, deadline.elapsed()),
          ...(cause === undefined ? {} : { cause }),
        }),
    });
    const at = origin!;
    await this.dispatchAt({ x: at.x + offset.x, y: at.y + offset.y }, action, deadline);
  }

  private lateAction(kind: string, target: string): Error & { readonly code: string } {
    if (!this.signal.aborted) return lateAction(kind, target);
    return isE2EError(this.signal.reason) ? this.signal.reason : cancelledError();
  }

  private async dispatchAt(point: ViewportPoint, action: PointerAction, deadline: Deadline): Promise<void> {
    const startedAt = timestamp();
    const startedMs = Date.now();
    const record = (status: StepEvent['status'], code?: string): void =>
      this.recordEvent({
        kind: 'engine',
        name: action.kind,
        startedAt,
        durationMs: Date.now() - startedMs,
        status,
        ...(code === undefined ? {} : { code }),
        detail: `${action.kind} at (${Math.round(point.x)}, ${Math.round(point.y)})`,
      });
    if (deadline.expired()) {
      const failure = this.lateAction(action.kind, `(${Math.round(point.x)}, ${Math.round(point.y)})`);
      record(this.signal.aborted ? 'cancelled' : 'failed', failure.code);
      throw failure;
    }
    try {
      await this.session.performAt(point, action, this.operationWithin(deadline));
    } catch (cause) {
      const failure = translateLocatorError(cause);
      record(this.signal.aborted ? 'cancelled' : 'failed', failure.code);
      throw failure;
    }
    record('passed');
  }

  async typeText(text: string, timeoutMs?: number): Promise<void> {
    this.requireKeyboard('keyboard.type');
    await this.session.keyboard.type(text, { replace: false }, this.operationWithin(this.deadline(timeoutMs)));
  }

  async pressKey(key: string, timeoutMs?: number): Promise<void> {
    this.requireKeyboard('keyboard.press');
    requireKey(key, keyLabel(key));
    await this.session.keyboard.press(key, this.operationWithin(this.deadline(timeoutMs)));
  }

  async dismissKeyboard(timeoutMs?: number): Promise<void> {
    await this.session.keyboard.dismiss(this.operationWithin(this.deadline(timeoutMs)));
  }

  private requireKeyboard(api: string): void {
    if (this.session.verbs.has('typeText')) return;
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api} is not available on this target: its engine declares no keyboard`);
  }

  async pressSequentially(
    expression: LocatorExpression,
    chunks: readonly string[],
    delayMs: number,
    timeoutMs?: number,
  ): Promise<void> {
    this.checkAction({ kind: 'focus' });
    this.requireKeyboard('pressSequentially');
    const deadline = this.deadline(timeoutMs);
    await this.performUntil(expression, { kind: 'focus' }, deadline);
    const timedOut = (typed: number): TestError =>
      new TestError(
        'ACTION_FAILED',
        `operation timed out after typing ${typed} of ${chunks.length} characters: ${describeExpression(expression)}`,
      );
    for (const [index, chunk] of chunks.entries()) {
      if (index > 0) {
        const remaining = deadline.remaining();
        const cut = remaining < delayMs;
        await sleep(cut ? remaining : delayMs, this.signal);
        if (cut) throw timedOut(index);
      }
      if (deadline.expired()) throw timedOut(index);
      try {
        await this.session.keyboard.type(chunk, { replace: false }, this.operationWithin(deadline));
      } catch (cause) {
        throw translateLocatorError(cause, expression);
      }
    }
  }

  async performUntil(
    expression: LocatorExpression,
    action: LocatorAction | ActionBuilder,
    deadline: Deadline,
    performFailure?: (cause: unknown) => (Error & { readonly code: string }) | undefined,
  ): Promise<void> {
    if (typeof action !== 'function') this.checkAction(action);
    const startedAt = timestamp();
    const startedMs = Date.now();
    let stale = 0;
    const reads = this.reads(deadline);
    for (;;) {
      const { node, waitedMs } = await this.resolveCounted(expression, reads);
      const { ref } = node;
      const resolved = typeof action === 'function' ? await action(deadline, node) : action;
      const record = (status: StepEvent['status'], code?: string): void =>
        this.recordAction({ node, kind: resolved.kind, startedAt, startedMs, waitedMs, stale, status, code });
      if (deadline.expired()) {
        const failure = this.lateAction(resolved.kind, describeExpression(expression));
        record(this.signal.aborted ? 'cancelled' : 'failed', failure.code);
        throw failure;
      }
      try {
        await this.session.perform(ref, resolved, this.operationWithin(deadline));
      } catch (cause) {
        const engineError = asEngineError(cause);
        if (
          engineError?.code === 'NODE_STALE' &&
          engineError.retryable &&
          !deadline.expired()
        ) {
          stale += 1;
          continue;
        }
        const failure = performFailure?.(cause) ?? translateLocatorError(cause, expression);
        record(this.signal.aborted ? 'cancelled' : 'failed', failure.code);
        throw failure;
      }
      record('passed');
      return;
    }
  }

  private recordAction(action: {
    readonly node: SemanticNode;
    readonly kind: string;
    readonly startedAt: string;
    readonly startedMs: number;
    readonly waitedMs: number;
    readonly stale: number;
    readonly status: StepEvent['status'];
    readonly code: string | undefined;
  }): void {
    if (this.options.recordEvent === undefined) return;
    const notes = [
      ...(action.waitedMs > 0 ? [`appeared after ${action.waitedMs}ms`] : []),
      ...(action.stale > 0 ? [`went stale ${action.stale}x`] : []),
    ];
    const target = describeNode(action.node, (text) => this.redact(text));
    const detail = [action.kind, target, notes.length === 0 ? undefined : `(${notes.join(', ')})`].filter((part) => part !== undefined).join(' ');
    this.recordEvent({
      kind: 'engine',
      name: action.kind,
      startedAt: action.startedAt,
      durationMs: Date.now() - action.startedMs,
      status: action.status,
      ...(action.code === undefined ? {} : { code: action.code }),
      detail,
    });
  }
}

function describeNode(node: SemanticNode, redact: (text: string) => string): string {
  const field = (value: string | undefined): string | undefined => {
    const text = value === undefined ? '' : redact(value.replace(/\s+/g, ' ').trim());
    return text === '' ? undefined : text;
  };
  return targetLabel(obj({
    role: node.role,
    name: field(node.name),
    text: field(node.text),
    placeholder: field(node.attributes?.['placeholder']),
    testId: field(node.testId),
  }));
}

export function locatorDetails(expression: LocatorExpression, waitedMs?: number): ErrorDetails {
  return {
    locator: describeExpression(expression),
    ...expressionHints(expression),
    ...(waitedMs === undefined ? {} : { waitedMs }),
  };
}

function lateAction(kind: string, target: string): TestError {
  return new TestError('ACTION_FAILED', `operation timed out before the ${kind} was sent: ${target}`);
}

export function translateLocatorError(cause: unknown, expression?: LocatorExpression, waited = false): E2EError {
  const suffix = expression === undefined ? '' : `: ${describeExpression(expression)}`;
  return translateEngineError(cause, suffix, waited);
}
