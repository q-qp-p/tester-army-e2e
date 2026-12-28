import { timestamp, uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import type { ReportExplore, ReportExploreChange, ReportExploreFinding, ReportExploreStep } from '../report/build.ts';
import type { ExploreBudgets, ExploreListener, ExploreProgress, OpenedStep } from './progress.ts';

export type { ExploreBudgets, OpenedStep } from './progress.ts';

export type FindingInput = Omit<ReportExploreFinding, 'id' | 'index' | 'step' | 'reportedAt'>;

export const MAX_TITLE_CHARS = 200;
const MAX_INSTRUCTION_CHARS = 2_000;
const MAX_SUMMARY_CHARS = 4_000;
const MAX_DETAIL_CHARS = 2_000;
const MAX_REPRODUCTION_STEPS = 20;
const MAX_REPRODUCTION_CHARS = 500;
const MAX_PATH_CHARS = 2_048;

interface OpenStep extends OpenedStep {
  readonly startedAt: string;
  readonly startedMs: number;
}

export class ExploreState {
  readonly steps: ReportExploreStep[] = [];
  readonly findings: ReportExploreFinding[] = [];
  #ended: ReportExplore['ended'] = 'aborted';
  #summary: string | undefined;
  #open: OpenStep | undefined;
  #closed = false;
  readonly #listeners: ExploreListener[] = [];
  readonly change: ReportExploreChange | undefined;
  readonly redact: (text: string) => string;
  private readonly now: () => number;

  constructor(
    readonly goal: string,
    readonly budgets: ExploreBudgets,
    options: {
      readonly change?: ReportExploreChange | undefined;
      readonly now?: (() => number) | undefined;
      readonly redact?: ((text: string) => string) | undefined;
    } = {},
  ) {
    this.change = options.change;
    this.now = options.now ?? Date.now;
    this.redact = options.redact ?? ((text) => text);
  }

  get ended(): ReportExplore['ended'] {
    return this.#ended;
  }

  get summary(): string | undefined {
    return this.#summary;
  }

  get openStep(): number | undefined {
    return this.#open?.index;
  }

  subscribe(listener: ExploreListener): void {
    this.#listeners.push(listener);
  }

  #notify(progress: ExploreProgress): void {
    for (const listener of this.#listeners) listener(progress);
  }

  start(): void {
    this.#notify({ phase: 'started', goal: this.goal, budgets: { maxSteps: this.budgets.maxSteps, timeoutMs: this.budgets.timeoutMs } });
  }

  planning(closing: boolean): void {
    this.#notify({ phase: 'planning', closing });
  }

  beginStep(title: string, instruction: string): OpenedStep & { readonly charter: string } {
    if (this.#open !== undefined) throw new Error(`exploration step ${this.#open.index} is still open`);
    const step = {
      index: this.steps.length + 1,
      title: this.bounded(title, MAX_TITLE_CHARS),
      instruction: this.bounded(instruction, MAX_INSTRUCTION_CHARS),
    };
    this.#open = { ...step, startedAt: timestamp(new Date(this.now())), startedMs: this.now() };
    this.#notify({ phase: 'step-started', step });
    const planned = clip(instruction, MAX_INSTRUCTION_CHARS);
    return { ...step, charter: planned === instruction.trim() ? planned : step.instruction };
  }

  endStep(status: ReportExploreStep['status'], summary?: string, errorCode?: string): ReportExploreStep {
    const open = this.#open;
    if (open === undefined) throw new Error('no exploration step is open');
    this.#open = undefined;
    const step: ReportExploreStep = {
      index: open.index,
      title: open.title,
      instruction: open.instruction,
      status,
      ...(summary === undefined || summary === '' ? {} : { summary: this.bounded(summary, MAX_SUMMARY_CHARS) }),
      ...(errorCode === undefined ? {} : { errorCode }),
      startedAt: open.startedAt,
      durationMs: Math.max(0, this.now() - open.startedMs),
    };
    this.steps.push(step);
    this.#notify({ phase: 'step-finished', step });
    return step;
  }

  addFinding(input: FindingInput, reportedIn: { readonly step: number | undefined } = { step: this.openStep }): ReportExploreFinding {
    if (this.#closed) throw new Error('the exploration is over; no finding can be recorded');
    const { step } = reportedIn;
    const finding: ReportExploreFinding = {
      id: uuidv7(this.now()),
      index: this.findings.length,
      ...(step === undefined ? {} : { step }),
      kind: input.kind,
      severity: input.severity,
      title: this.bounded(input.title, MAX_TITLE_CHARS),
      expected: this.bounded(input.expected, MAX_DETAIL_CHARS),
      actual: this.bounded(input.actual, MAX_DETAIL_CHARS),
      reproduction: input.reproduction.slice(0, MAX_REPRODUCTION_STEPS).map((entry) => this.bounded(entry, MAX_REPRODUCTION_CHARS)),
      ...(input.path === undefined ? {} : { path: this.bounded(input.path, MAX_PATH_CHARS) }),
      ...(input.observationRevision === undefined ? {} : { observationRevision: input.observationRevision }),
      ...(input.artifactId === undefined ? {} : { artifactId: input.artifactId }),
      reportedAt: timestamp(new Date(this.now())),
    };
    this.findings.push(finding);
    this.#notify({ phase: 'finding', finding });
    return finding;
  }

  end(ended: ReportExplore['ended'], summary?: string): void {
    this.#ended = ended;
    this.#summary = summary === undefined || summary.trim() === '' ? undefined : this.bounded(summary, MAX_SUMMARY_CHARS);
    this.#notify({ phase: 'finished', ended, summary: this.#summary });
  }

  private bounded(text: string, max: number): string {
    return clip(this.redact(text), max);
  }

  get closed(): boolean {
    return this.#closed;
  }

  close(): void {
    this.#closed = true;
  }

  get issues(): readonly ReportExploreFinding[] {
    return this.findings.filter((finding) => finding.kind === 'issue');
  }

  consecutiveFailures(): number {
    const productive = new Set(this.findings.map((finding) => finding.step));
    let count = 0;
    for (let index = this.steps.length - 1; index >= 0; index -= 1) {
      const step = this.steps[index]!;
      if (step.status === 'passed') break;
      if (step.status === 'exhausted' || productive.has(step.index)) continue;
      count += 1;
    }
    return count;
  }

  snapshot(): ReportExplore {
    return {
      goal: this.goal,
      budgets: { maxSteps: this.budgets.maxSteps, timeoutMs: this.budgets.timeoutMs },
      ended: this.#ended,
      ...(this.#summary === undefined ? {} : { summary: this.#summary }),
      ...(this.change === undefined ? {} : { change: { ...this.change } }),
      steps: [...this.steps],
      findings: [...this.findings],
    };
  }
}

export function clip(text: string, max: number): string {
  const trimmed = text.trim();
  const points = Array.from(trimmed);
  return points.length <= max ? trimmed : `${points.slice(0, max - 1).join('')}…`;
}
