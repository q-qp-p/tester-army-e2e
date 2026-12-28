import { diagnosticCall, EngineError, type SemanticNode } from '../engine/surface.ts';
import { hasTwinsWithoutTestId, matchedTierRank, relocateDescriptor } from '../cache/relocate.ts';
import { withAbort } from '../internal/time.ts';
import { TestError } from '../internal/errors.ts';
import { takesText } from '../internal/roles.ts';
import type { StepAgentDetails, VisionDegradation } from '../run/steps.ts';
import type { TraceTargetDescriptor } from '../cache/trace.ts';
import { describeTarget, recordingTarget, type Placement } from './actions.ts';
import { withinParts } from './container-label.ts';
import type { StepEvidence } from './derived.ts';
import { AgentError } from './error.ts';
import type { ExecutorObservation, ExecutorObserveOptions, ExecutorTarget } from './executor.ts';
import type { AgentContext } from './invocation.ts';
import {
  changeShape,
  isTransitionalObservation,
  observationShape,
  pixelsForModel,
  prepareObservation,
  observationDetail,
  projectTree,
  settleObservation,
  type AgentObservation,
  type ConfirmsChange,
  type PendingChange,
  type SettleClock,
  type RedactedNode,
  type SemanticAgentObservation,
} from './observation.ts';
import { observationByteBudget } from './observation-budget.ts';
import type { OperationQueue } from '../internal/operation-queue.ts';
import { instrumentPhase, recordPolicyEvent, retryingObserve } from './phases.ts';
import { ReplayTarget } from './replay.ts';
import { HELD_STILL_MS, type SettleMode } from './settle-policy.ts';
import type { StepAccounting } from './step-accounting.ts';

const MAX_RECENT_OBSERVATIONS = 8;
const MAX_SHOWN_TEXTS = 4_096;

const POSITIONAL_CONTAINER_KEY = /^(?:(?:rank|row|line|pos(?:ition)?|no\.?)\s+)?#?\d+(?:st|nd|rd|th)?[.)]?$/iu;

type PastScreen = Pick<SemanticAgentObservation, 'nodes' | 'viewport'>;

export interface Resolved {
  readonly node: RedactedNode;
  readonly observation: SemanticAgentObservation;
}

export interface Lookup {
  readonly id: string;
  readonly node: RedactedNode | undefined;
  readonly observation: SemanticAgentObservation;
}

export interface ObservationFeedOptions {
  readonly pixelsAllowed: boolean;
  readonly maxObservationBytes: number;
  readonly maxInputTokens: number;
  readonly instructionBytes: number;
}

export class ObservationFeed {
  private newest: AgentObservation | undefined;
  private opening: AgentObservation | undefined;
  private semanticHistory = true;
  private readonly shown = new Set<string>();
  private readonly recent: PastScreen[] = [];
  private pendingChange: PendingChange<AgentObservation> | undefined;
  private pixelsDecided: string | undefined;
  private visionDegraded: VisionDegradation | undefined;
  private pixelsSent = false;
  private observationTruncated = false;
  private oneTimeCodeSeen = false;

  constructor(
    private readonly runtime: AgentContext,
    private readonly accounting: StepAccounting,
    private readonly queue: OperationQueue,
    private readonly options: ObservationFeedOptions,
  ) {}

  get latest(): AgentObservation | undefined {
    return this.newest;
  }

  get traceEligible(): boolean {
    return this.semanticHistory;
  }

  evidence(): Pick<StepEvidence, 'shown' | 'pixels'> {
    return { shown: this.shown, pixels: this.pixelsSent };
  }

  get pixelsShown(): boolean {
    return this.pixelsSent;
  }

  get oneTimeCodeShown(): boolean {
    return this.oneTimeCodeSeen;
  }

  requireLatest(): AgentObservation {
    if (this.newest === undefined) {
      throw new AgentError('LOCATOR_NOT_FOUND', 'no observation has been captured yet; observe before acting');
    }
    return this.newest;
  }

  probe(mode: SettleMode, clock?: SettleClock): Promise<AgentObservation> {
    return this.queue.run(async () => {
      const observation = await this.observeNow(mode, false, true, clock);
      if (this.accounting.metrics.actionSteps === 0) this.opening = observation;
      return observation;
    }, clock?.signal);
  }

  async settleNow(mode: SettleMode): Promise<void> {
    await this.observeNow(mode, false);
  }

  async observe(options: ExecutorObserveOptions = {}): Promise<ExecutorObservation> {
    if (options === null || typeof options !== 'object') {
      throw new TestError('INVALID_ARGUMENT', 'observe options must be an object');
    }
    return this.queue.run(async () => {
      this.accounting.checkpoint();
      const pixels = options.pixels === true && this.options.pixelsAllowed;
      const opening = this.opening;
      this.opening = undefined;
      const reusable = opening !== undefined && opening === this.newest && this.accounting.metrics.actionSteps === 0 &&
        (!pixels || opening.pixels !== undefined);
      if (reusable) this.runtime.engine.session.throwPending();
      return await this.view(reusable ? opening : await this.observeNow('held-still', pixels), options);
    });
  }

  private async view(observation: AgentObservation, options: ExecutorObserveOptions): Promise<ExecutorObservation> {
    const metadata = {
      revision: observation.revision,
      viewport: observation.viewport,
      ...(observation.path === undefined ? {} : { path: observation.path }),
      ...(observation.tabs === undefined ? {} : { tabs: observation.tabs }),
    };
    const pixels = this.options.pixelsAllowed && (options.pixels === true || observation.kind === 'pixels') ? await this.pixelsFor(observation) : {};
    if (observation.kind === 'pixels') {
      return { ...metadata, text: observation.text, treeUnavailable: true, truncated: true, ...pixels };
    }
    return {
      ...metadata,
      text: observation.text,
      truncated: observation.truncated,
      ...(observation.keyboardVisible === undefined ? {} : { keyboardVisible: observation.keyboardVisible }),
      ...(options.tree === true ? { tree: projectTree(observation.tree, this.runtime.engine.session.baseUrl?.origin) } : {}),
      ...pixels,
    };
  }

  armChange(waitMs: number, confirmsChange?: ConfirmsChange<AgentObservation>): void {
    if (this.newest === undefined) return;
    const shape = changeShape(this.newest);
    this.pendingChange = shape === undefined ? undefined : {
      shape,
      deadlineMs: Date.now() + waitMs,
      confirmsChange: this.pendingChange === undefined ? confirmsChange : undefined,
    };
  }

  resolve(target: ExecutorTarget): Resolved {
    const { id, node, observation } = this.lookup(target);
    if (node === undefined) throw nodeGone(id, observation);
    return { node, observation };
  }

  lookup(target: ExecutorTarget): Lookup {
    if (typeof target?.id !== 'string' || target.id === '') {
      throw new TestError('INVALID_ARGUMENT', 'action target must be { id: string }');
    }
    const id = target.id.replace(/^#/, '');
    const latest = this.requireLatest();
    if (latest.kind === 'pixels') {
      throw new AgentError('LOCATOR_NOT_FOUND', 'semantic capture is unavailable; previous node ids are no longer valid, so use the current screenshot');
    }
    let node = latest.nodes.get(id) ?? this.refound(id, latest);
    if (node !== undefined && target instanceof ReplayTarget && !target.matches(node, latest.nodes)) node = undefined;
    return { id, node, observation: latest };
  }

  lastSeen(id: string): { readonly node: RedactedNode; readonly observation: PastScreen } | undefined {
    for (let index = this.recent.length - 1; index >= 0; index -= 1) {
      const observation = this.recent[index]!;
      const node = observation.nodes.get(id);
      if (node !== undefined) return { node, observation };
    }
    return undefined;
  }

  async relocate(
    stale: RedactedNode,
    target: ExecutorTarget,
    previous: SemanticAgentObservation,
    placement?: Placement,
    allowGlobalStrict = true,
  ): Promise<Resolved | undefined> {
    const found = await this.relocateStale(stale, previous, placement, allowGlobalStrict, target instanceof ReplayTarget ? target : undefined);
    if (found === undefined || !(target instanceof ReplayTarget)) return found;
    return target.matches(found.node, found.observation.nodes) ? found : undefined;
  }

  private async relocateStale(
    stale: RedactedNode,
    previous: SemanticAgentObservation,
    placement: Placement | undefined,
    allowGlobalStrict: boolean,
    original?: ReplayTarget,
  ): Promise<Resolved | undefined> {
    const base = describeTarget(stale);
    if (base === undefined) return undefined;
    const wasUniqueGlobal =
      relocateDescriptor(base, previous.nodes).kind === 'found' && matchedTierRank(base, previous.nodes) === 0;
    const rawWithin = placement?.within;
    const within = rawWithin !== undefined && !withinParts(rawWithin).some((part) => POSITIONAL_CONTAINER_KEY.test(part)) ? rawWithin : undefined;
    const scopedBase: TraceTargetDescriptor = within === undefined ? base : { ...base, within };
    const wasUniqueScoped =
      within !== undefined &&
      relocateDescriptor(scopedBase, previous.nodes).kind === 'found' &&
      matchedTierRank(scopedBase, previous.nodes) === 0;
    if (!wasUniqueGlobal && !wasUniqueScoped) return undefined;
    this.accounting.checkpoint();
    const observation = await instrumentPhase(
      this.runtime,
      { api: this.accounting.api, kind: 'observation', phase: 'agent.observe', name: 'relocate' },
      () => this.capture(false),
      observationDetail,
    );
    this.publish(observation);
    if (observation.kind === 'pixels') return undefined;
    if (this.accounting.replayingTrace) {
      const scope = placement?.idScope;
      if (!this.traceEligible || observation.path !== previous.path || scope === 'ambiguous') return undefined;
      const target = recordingTarget(scopedBase, scope, this.runtime.redact);
      if (!target || (scope?.within !== undefined && !target.within)) return undefined;
      const { actionLabel: _label, ...identity } = target;
      const retry = original?.actionLabelPattern ? identity : target;
      const match = relocateDescriptor(retry, observation.nodes);
      if (match.kind !== 'found' || matchedTierRank(retry, observation.nodes) !== 0) return undefined;
      const node = observation.nodes.get(match.id);
      return node && { node, observation };
    }
    if (base.testId !== undefined && wasUniqueGlobal) {
      const globalRank = matchedTierRank(base, observation.nodes);
      if (globalRank === 0) {
        const strictGlobal = relocateDescriptor(base, observation.nodes);
        if (strictGlobal.kind !== 'found') return undefined;
        if (allowGlobalStrict) {
          const node = observation.nodes.get(strictGlobal.id);
          return node === undefined ? undefined : { node, observation };
        }
      }
    }
    const twinsWithoutTestId =
      placement?.twinsWithoutTestId === true ||
      hasTwinsWithoutTestId(stale, undefined, previous.nodes) ||
      hasTwinsWithoutTestId(stale, undefined, observation.nodes);
    const descriptor: TraceTargetDescriptor = {
      ...scopedBase,
      ...(twinsWithoutTestId ? { twinsWithoutTestId: true } : {}),
    };
    const relocated = relocateDescriptor(descriptor, observation.nodes);
    if (relocated.kind === 'found') {
      const node = observation.nodes.get(relocated.id);
      return node === undefined ? undefined : { node, observation };
    }
    if (relocated.failure !== 'target-not-found' || base.testId !== undefined || within === undefined) return undefined;
    if (!wasUniqueGlobal || !allowGlobalStrict) return undefined;
    const globalStrict = relocateDescriptor(base, observation.nodes);
    if (globalStrict.kind !== 'found' || matchedTierRank(base, observation.nodes) !== 0) return undefined;
    const node = observation.nodes.get(globalStrict.id);
    return node === undefined ? undefined : { node, observation };
  }

  async look(mode: SettleMode, settledWhen?: (observation: AgentObservation) => boolean): Promise<AgentObservation> {
    this.accounting.checkpoint();
    const observation = await instrumentPhase(
      this.runtime,
      { api: this.accounting.api, kind: 'observation', phase: 'agent.observe', name: 'page' },
      () => this.captureSettled(mode, false, settledWhen),
      observationDetail,
    );
    this.publish(observation);
    return observation;
  }

  resetReport(): void {
    this.observationTruncated = false;
    this.visionDegraded = undefined;
    this.pixelsDecided = undefined;
    this.accounting.metrics.observationBytes = 0;
    delete this.accounting.metrics.pixelBytes;
  }

  reportDetails(): Pick<StepAgentDetails, 'observationTruncated' | 'visionInput' | 'visionDegraded'> {
    return {
      ...(this.observationTruncated ? { observationTruncated: true } : {}),
      ...(this.accounting.metrics.pixelBytes === undefined ? {} : { visionInput: true }),
      ...(this.visionDegraded === undefined ? {} : { visionDegraded: this.visionDegraded }),
    };
  }

  private async observeNow(mode: SettleMode, pixels: boolean, diagnostic = false, clock?: SettleClock): Promise<AgentObservation> {
    this.opening = undefined;
    this.accounting.checkpoint();
    const observation = await instrumentPhase(
      this.runtime,
      { api: this.accounting.api, kind: 'observation', phase: 'agent.observe' },
      () => this.captureSettled(mode, pixels, undefined, diagnostic, clock),
      observationDetail,
    );
    this.publish(observation);
    return observation;
  }

  private captureSettled(
    mode: SettleMode,
    pixels: boolean,
    settledWhen?: (observation: AgentObservation) => boolean,
    diagnostic = false,
    clock?: SettleClock,
  ): Promise<AgentObservation> {
    if (mode === 'raw') return this.capture(pixels, diagnostic, clock);
    const changedFrom = this.pendingChange;
    this.pendingChange = undefined;
    return settleObservation(
      () => this.capture(pixels, diagnostic, clock),
      observationShape,
      clock ?? {
        remainingMs: () => this.accounting.remainingMs(),
        signal: this.accounting.signal,
      },
      {
        changedFrom,
        stableWaitMs: mode === 'held-still' ? HELD_STILL_MS : 0,
        ...(mode === 'held-still' && settledWhen !== undefined ? { settledWhen } : {}),
        changeShapeOf: changeShape,
        transitional: isTransitionalObservation,
      },
    );
  }

  private publish(observation: AgentObservation): void {
    this.newest = observation;
    if (observation.kind === 'semantic' && observation.truncated) {
      this.observationTruncated = true;
    }
    if (observation.kind === 'pixels') this.recent.length = 0;
    else this.recent.push({ nodes: observation.nodes, viewport: observation.viewport });
    if (this.recent.length > MAX_RECENT_OBSERVATIONS) this.recent.shift();
    if (observation.kind === 'semantic') this.noteShown(observation);
    const metrics = this.accounting.metrics;
    metrics.observationBytes = Math.max(metrics.observationBytes, observation.bytes);
    this.runtime.steps.attachAgentDetails({ observationRevision: observation.revision });
  }

  private noteShown(observation: SemanticAgentObservation): void {
    for (const node of observation.nodes.values()) {
      if (node.inputPurpose === 'one-time-code') this.oneTimeCodeSeen = true;
      if (echoesInput(node) || (node.children ?? []).some(echoesInput)) continue;
      for (const text of [node.name, node.text]) {
        if (text !== undefined && text !== '') this.shown.add(text);
      }
    }
    for (const oldest of this.shown) {
      if (this.shown.size <= MAX_SHOWN_TEXTS) break;
      this.shown.delete(oldest);
    }
  }

  private async capture(pixels: boolean, diagnostic = false, clock?: SettleClock): Promise<AgentObservation> {
    this.opening = undefined;
    const raw = await retryingObserve({
      capture: () => {
        const base = this.accounting.operation();
        const operation = clock ? { ...base, signal: AbortSignal.any([clock.signal, base.signal]), timeoutMs: Math.min(base.timeoutMs, clock.remainingMs()) } : base;
        const observe = () => this.runtime.engine.session.observe(diagnostic ? diagnosticCall(operation) : operation, { pixels, pixelFallback: this.options.pixelsAllowed });
        if (!clock) return observe();
        if (operation.timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', 'replay capture timed out', { retryable: false });
        return withAbort(observe, operation.signal, () => new Error('replay capture cancelled'));
      },
      guard: (cause) => this.accounting.checkpoint(cause),
      signal: clock?.signal ?? this.runtime.engine.signal,
    });
    if (raw.kind === 'semantic' && raw.truncated) this.semanticHistory = false;
    if (raw.kind === 'pixels') {
      this.semanticHistory = false;
      this.newest = undefined;
      this.recent.length = 0;
    }
    return prepareObservation(raw, {
      redact: this.runtime.redact,
      maxBytes: this.byteBudget(pixels || raw.kind === 'pixels'),
      pixelsAllowed: this.options.pixelsAllowed,
      appOrigin: this.runtime.engine.session.baseUrl?.origin,
    });
  }

  private byteBudget(pixels: boolean): number {
    const metrics = this.accounting.metrics;
    return observationByteBudget(
      {
        maxObservationBytes: this.options.maxObservationBytes,
        maxInputTokens: this.options.maxInputTokens,
      },
      { fixedBytes: metrics.contextBytes + metrics.ledgerBytes, instructionBytes: this.options.instructionBytes, pixels },
    );
  }

  private async pixelsFor(observation: AgentObservation): Promise<Pick<ExecutorObservation, 'pixels' | 'pixelsWithheld'>> {
    const outcome = await pixelsForModel(observation);
    this.accounting.checkpoint();
    if ('withheld' in outcome) {
      this.recordPixelDecision('denied', outcome.withheld);
      this.visionDegraded = outcome.withheld;
      return { pixelsWithheld: outcome.withheld };
    }
    this.recordPixelDecision('allowed');
    this.pixelsSent = true;
    const metrics = this.accounting.metrics;
    metrics.pixelBytes = Math.max(metrics.pixelBytes ?? 0, outcome.pixels.data.byteLength);
    return { pixels: outcome.pixels };
  }

  private recordPixelDecision(decision: 'allowed' | 'denied', code?: string): void {
    const key = code ?? decision;
    if (this.pixelsDecided === key) return;
    this.pixelsDecided = key;
    recordPolicyEvent(this.runtime.steps, 'vision.pixels', decision, code);
  }

  private refound(id: string, latest: SemanticAgentObservation): RedactedNode | undefined {
    const earlier = this.lastSeen(id)?.node;
    if (earlier === undefined) return undefined;
    const descriptor = describeTarget(earlier);
    if (descriptor === undefined) return undefined;
    const relocated = relocateDescriptor(descriptor, latest.nodes);
    return relocated.kind === 'found' ? latest.nodes.get(relocated.id) : undefined;
  }

}

function echoesInput(node: SemanticNode): boolean {
  return takesText(node) || node.value !== undefined;
}

export function nodeGone(id: string, latest: SemanticAgentObservation): AgentError {
  return new AgentError(
    'LOCATOR_NOT_FOUND',
    `node #${id} is not on the current screen (observation ${latest.revision}); it was removed or never existed`,
  );
}
