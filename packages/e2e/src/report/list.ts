import path from 'node:path';
import picocolors from 'picocolors';
import type { SkipInfo } from '../run/records.ts';
import type { SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import type { NoticeSource, RunEventFact, RunEventOf, RunEventResult, SetupStep } from '../run/events.ts';
import type { AppLogRecord, StepRecord } from '@e2e-dev/core/lib/run/steps';
import { cleanupErrorsOf, expectedFailureOf, failureBeforeSkip, type ArtifactRecord, type AttemptRecord, type AttemptStatus, type FailureEvidence, type ResultStatus, type SerialGroupRecord } from '../run/records.ts';
import type { Reporter, ReporterSummary } from '../run-types.ts';
import { builtin } from './builtin-id.ts';
import { projectSource } from './build.ts';
import { codeFrame, userFrame, type StackFrame } from './code-frame.ts';
import { appErrorsOf, type AppErrors } from './failure-text.ts';
import {
  addCacheTally,
  addModelTally,
  addUsage,
  aiSegment,
  bounded,
  cacheText,
  durationText,
  fitColumns,
  emptyCacheTally,
  emptyCounters,
  emptyUsage,
  F_CHECK,
  F_CROSS,
  F_POINTER,
  fileOutcome,
  formatClock,
  formatTime,
  modelsText,
  notSavedCount,
  padTitle,
  rule,
  stateString,
  statusBucket,
  STATUS_WORD,
  stepsCacheTally,
  repeatSuffix,
  stepsModelTally,
  stepsUsage,
  sumUsage,
  tally,
  terminalColumns,
  terminalRows,
  usageText,
  type AiUsage,
  type CacheTally,
  type Colors,
  type Counters,
  type ModelTally,
} from './format.ts';
import { leftOutTests } from './left-out.ts';
import { ExploreView } from './list-explore.ts';
import {
  currentStep, isShownEvent, listStep, listsUnderTest, printsAtEnd, recordedSteps, stepOutcome,
  type ConfiguredModel, type FileGroup, type ListedStep, type PausedTest, type ReplayNotice, type RunningTest, type StepCall, type TestLine,
} from './list-model.ts';
import { fitLabel, pauseLinePrinter, replayLine, replayNotices, stepLine, stepPromptRows } from './list-steps.ts';
import { LiveWindow } from './live-window.ts';
import type { TerminalProgress } from './progress.ts';
import { repeatGroups, repeatLine, repeatSummary, type RepeatRun } from './repeats.ts';
import { RunningTree } from './running-tree.ts';

const F_DOWN = '↓';
const F_RIGHT = '→';
const BADGE_PADDING = '      ';
const TEST_INDENT = '   ';
const STEP_INDENT = '     ';
const SETUP_TITLE_WIDTH = 7;
const BADGE_COLORS = ['bgYellowBright', 'bgCyanBright', 'bgGreenBright', 'bgMagentaBright'] as const;

const ERROR_GLANCE_INDENT = 7;
const SHOWN_SCREENSHOTS = 10;

export interface ListReporterOutput {
  write(line: string): void;
  raw?(text: string): void;
}

export interface ListViewOptions {
  live?: boolean;
  colors?: boolean;
  progress?: TerminalProgress;
}

function pairKey(testId: string, agent: string, target: string, repeat: number): string {
  return `${testId}@${agent}@${target}@${repeat}`;
}

interface ResultDetails {
  readonly durationMs: number;
  readonly usage: AiUsage;
  readonly models: ModelTally;
  readonly cache: CacheTally;
  readonly error: SerializedError | undefined;
  readonly videos: readonly string[];
  readonly screenshots: readonly string[];
  readonly failure: FailureEvidence | undefined;
  readonly screenPath: string | undefined;
  readonly appLog: AppLogSummary | undefined;
  readonly cleanupErrors: readonly SerializedError[];
  readonly skipReason: string | undefined;
  readonly replays: readonly ReplayNotice[];
}

interface AppLogSummary {
  readonly tally: string;
  readonly errors: AppErrors;
}

function appLogSummary(appLog: readonly AppLogRecord[]): AppLogSummary | undefined {
  const errors = appErrorsOf(appLog);
  const warnings = appLog.filter((entry) => entry.level === 'warning').length;
  const parts = [
    ...(errors.count === 0 ? [] : [`${errors.count} ${errors.count === 1 ? 'error' : 'errors'}`]),
    ...(warnings === 0 ? [] : [`${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`]),
  ];
  return parts.length === 0 ? undefined : { tally: parts.join(', '), errors };
}

function passingRunSteps(
  runs: readonly ({ readonly status: AttemptStatus; readonly steps: readonly StepRecord[] } | undefined)[],
  passed: boolean,
): readonly StepRecord[] {
  return (passed ? runs.findLast((run) => run?.status === 'passed')?.steps : undefined) ?? [];
}

function attemptDetails(attempts: readonly AttemptRecord[], passed: boolean, configured: ConfiguredModel | undefined): ResultDetails {
  const steps = attempts.map((attempt) => attempt.steps);
  const told = attempts.findLast((attempt) => attempt.status !== 'interrupted') ?? attempts.at(-1);
  return {
    durationMs: attempts.reduce((total, attempt) => total + attempt.durationMs, 0),
    usage: stepsUsage(steps),
    models: stepsModelTally(steps),
    cache: { ...stepsCacheTally(steps), notSaved: notSavedCount(passingRunSteps(attempts, passed)) },
    error: told?.error,
    videos: videoPaths(attempts),
    screenshots: attempts.flatMap((attempt) => requestedScreenshots(attempt.steps, attempt.artifacts)),
    ...failureOf(told),
    appLog: appLogSummary(told?.appLog ?? []),
    cleanupErrors: cleanupErrorsOf(attempts),
    skipReason: told?.status === 'skipped' ? undefined : told?.skip?.reason,
    replays: replayNotices(steps, configured),
  };
}

function failureOf(
  attempt: { readonly failure?: FailureEvidence | undefined; readonly artifacts: readonly ArtifactRecord[] } | undefined,
): Pick<ResultDetails, 'failure' | 'screenPath'> {
  const failure = attempt?.failure;
  const screen = failure?.screen === undefined ? undefined : attempt?.artifacts.find((artifact) => artifact.id === failure.screen);
  return { failure, screenPath: screen?.path };
}

function videoPaths(attempts: readonly { readonly artifacts: readonly ArtifactRecord[] }[]): string[] {
  const paths: string[] = [];
  for (const attempt of attempts) {
    for (const artifact of attempt.artifacts) {
      if (artifact.kind !== 'video') continue;
      const where = artifact.url ?? artifact.path;
      if (where !== undefined) paths.push(where);
    }
  }
  return paths;
}

function requestedScreenshots(steps: readonly StepRecord[], artifacts: readonly ArtifactRecord[]): string[] {
  const paths: string[] = [];
  for (const step of steps) {
    if (step.api !== 'screen.screenshot' && step.api !== 'locator.screenshot') continue;
    for (const id of step.artifacts) {
      const where = artifacts.find((artifact) => artifact.id === id && artifact.kind === 'screenshot')?.path;
      if (where !== undefined) paths.push(where);
    }
  }
  return paths;
}

function serialMemberDetails(group: SerialGroupRecord, testId: string, passed: boolean, configured: ConfiguredModel | undefined): ResultDetails {
  const runs = group.attempts.map((attempt) => ({
    attempt,
    member: attempt.members.find((member) => member.testId === testId),
  }));
  const last = runs.findLast((run) => run.attempt.status !== 'interrupted') ?? runs.at(-1);
  const own = last?.member;
  const neverRan = own === undefined || own.status === 'skipped';
  const steps = runs.map((run) => run.member?.steps ?? []);
  return {
    durationMs: runs.reduce((total, run) => total + (run.member?.durationMs ?? 0), 0),
    usage: stepsUsage(steps),
    models: stepsModelTally(steps),
    cache: { ...stepsCacheTally(steps), notSaved: notSavedCount(passingRunSteps(runs.map((run) => run.member), passed)) },
    error: own?.error ?? (neverRan ? last?.attempt.error : undefined),
    videos: videoPaths(group.attempts),
    screenshots: runs.flatMap((run) => requestedScreenshots(run.member?.steps ?? [], run.attempt.artifacts)),
    ...failureOf(own === undefined ? undefined : { failure: own.failure, artifacts: last?.attempt.artifacts ?? [] }),
    appLog: appLogSummary(own?.appLog ?? []),
    cleanupErrors: cleanupErrorsOf(runs.map(({ attempt, member }) => ({ cleanup: attempt.cleanup, secondaryErrors: [...(member?.secondaryErrors ?? []), ...attempt.secondaryErrors] }))),
    skipReason: neverRan ? undefined : own.skip?.reason,
    replays: replayNotices(steps, configured),
  };
}

function expectedFailureLine(result: RunEventResult): Pick<TestLine, 'expectedFailure'> {
  const mark = expectedFailureOf(result);
  if (mark?.error === undefined) return {};
  const [first = ''] = bounded(`${mark.error.code}: ${mark.error.message}`).split('\n');
  return { expectedFailure: { reason: bounded(mark.reason), errorLine: first } };
}

interface Failure {
  readonly id: string;
  readonly group: FileGroup;
  readonly title: string;
  readonly declaredLine: number | undefined;
  readonly status: ResultStatus;
  readonly error: SerializedError | undefined;
  readonly videos: readonly string[];
  readonly failure: FailureEvidence | undefined;
  readonly screenPath: string | undefined;
  readonly appLog: AppLogSummary | undefined;
  readonly skipReason?: string | undefined;
}

/** Options of the built-in `list` reporter. */
export interface ListReporterOptions {
  /** The terminal stream it prints to; without it, `stdout`, or `stderr` beside `json`, as the `list` id. */
  readonly stream?: 'stdout' | 'stderr';
}

/**
 * The built-in `list` reporter: the run for a person in the terminal, with a
 * live window of what is running on a TTY. It prints what user code writes,
 * a test's under its title and the runner's under `runner`, a test waiting
 * at a pause with its keys, and, last, every reporter's summary rows.
 */
export function list(options: ListReporterOptions = {}): Reporter {
  const stream = options.stream ?? 'stdout';
  return runView('list', stream, options.stream === undefined, (output) => new ListReporter(output, { live: process[stream].isTTY === true }));
}

export function runView(id: 'list' | 'dot' | 'line', stream: 'stdout' | 'stderr', asId: boolean, create: (output: Required<ListReporterOutput>) => ListReporter): Reporter {
  const output = {
    write: (line: string) => void process[stream].write(`${line}\n`),
    raw: (text: string) => void process[stream].write(text),
  };
  let view: ListReporter | undefined;
  const current = (): ListReporter => (view ??= create(output));
  return builtin(id, {
    name: id,
    interactive: true,
    onEvent: (event) => current().handle(event),
    onSummary: (rows) => {
      const finished = current();
      view = undefined;
      finished.endProcessOutput();
      finished.rows(rows);
    },
  }, asId, stream);
}

export class ListReporter {
  private readonly progress: TerminalProgress | undefined;
  private readonly pc: Colors;
  private readonly window: LiveWindow;
  private readonly tree: RunningTree;
  private readonly separator: string;
  private projectRoot: string | undefined;
  private artifactsRoot: string | undefined;
  private targets: readonly string[] = [];
  private launchedAt = new Date();
  private startedAt: Date | undefined;
  private holdTiming: RunEventOf<'run-hold'> | undefined;
  private readonly groups = new Map<string, FileGroup>();
  private readonly pairs = new Map<string, RunningTest>();
  private readonly painted: boolean;
  private readonly live: boolean;
  private stepping = false;
  private waiting: RunEventOf<'paused'> | undefined;
  private readonly printPause = pauseLinePrinter((line) => {
    this.beginTestSection();
    this.print(line);
  });
  private readonly failures: Failure[] = [];
  private readonly skippedFailures: Failure[] = [];
  private readonly leftOut: { readonly testId: string; readonly skip: SkipInfo | undefined }[] = [];
  private readonly cleanupFailures: { readonly title: string; readonly error: SerializedError }[] = [];
  private readonly screenshots: string[] = [];
  private readonly runs: { key: string; label: string; run: RepeatRun }[] = [];
  private readonly pendingSerial = new Map<string, { group: SerialGroupRecord; remaining: number }>();
  private readonly errors: SerializedError[] = [];
  private interrupted = false;
  private readonly inFlight = new Map<string, { readonly step: SetupStep; readonly verb: string; readonly subject: string; readonly startedMs: number; narrated: boolean }>();
  private startupMs = 0;
  private section: 'idle' | 'setup' | 'tests' = 'idle';
  private startupSince = 0;
  private readonly runUsage = emptyUsage();
  private readonly runModels: ModelTally = new Map();
  private readonly runCache = emptyCacheTally();
  private models: string | undefined;
  private configuredModel: ConfiguredModel | undefined;
  private explore: ExploreView | undefined;
  private exploredTarget: string | undefined;
  private lastOutput: string | undefined;
  private closingRows: string[] = [];
  private readonly pendingOutput = new Map<string, { readonly heading: string; readonly pair: string | undefined; fragment: string }>();

  constructor(
    private readonly output: ListReporterOutput,
    options: ListViewOptions = {},
  ) {
    this.progress = options.progress;
    const painted = (options.live ?? process.stdout.isTTY === true) && output.raw !== undefined;
    this.painted = painted;
    this.live = painted && this.progress === undefined;
    this.pc = picocolors.createColors(options.colors ?? ((painted && !process.env.NO_COLOR) || picocolors.isColorSupported));
    this.separator = this.pc.dim(' > ');
    this.tree = new RunningTree(this.pc, (target) => this.badge(target));
    this.window = new LiveWindow(painted ? output.raw?.bind(output) : undefined, (room) => this.renderWindow(room));
  }

  readonly handle = (event: RunEventFact): void => {
    switch (event.type) {
      case 'run-started':
        this.runStarted(event);
        break;
      case 'collected':
        this.collected(event);
        break;
      case 'notice':
        this.notice(event);
        break;
      case 'setup':
        this.setupStep(event);
        break;
      case 'run-hold':
        this.holdTiming = event;
        break;
      case 'test-started':
        this.testStarted(event);
        break;
      case 'step':
        this.step(event);
        break;
      case 'output':
        if (event.target === undefined) this.processOutput(event.stream, event.text);
        else this.testOutput(event);
        break;
      case 'paused':
        this.showPaused(event.keys.length === 0 ? undefined : event);
        break;
      case 'resumed':
        this.showPaused(undefined);
        break;
      case 'test-finished':
        this.testFinished(event.result);
        break;
      case 'serial-group':
        this.serialGroup(event.group);
        break;
      case 'explore':
        this.exploreProgress(event.progress);
        break;
      case 'run-error':
        this.errors.push(event.error);
        this.inFlight.clear();
        this.window.redraw();
        break;
      case 'run-interrupted':
        this.runInterrupted(event);
        break;
      case 'run-stopped':
        this.print(
          this.pc.yellow(
            `stopped after ${event.failures} ${event.failures === 1 ? 'failure' : 'failures'} (--max-failures ${event.limit}): the running tests end as interrupted, the rest are skipped`,
          ),
        );
        break;
      case 'run-finished':
        this.runFinished(event);
        break;
      case 'attempt-finished':
      case 'attempt-started':
      case 'plan':
        break;
    }
  };

  private showPaused(paused: RunEventOf<'paused'> | undefined): void {
    this.waiting = paused;
    if (!this.live) {
      this.printPause(paused);
      return;
    }
    this.window.redraw();
  }

  private print(line: string): void {
    this.progress?.settle?.();
    this.lastOutput = undefined;
    this.window.erase();
    this.output.write(line);
    this.window.logged(line);
    this.window.redraw();
  }

  private recordSetupOutput(): void {
    if (this.section === 'idle') this.section = 'setup';
  }

  private beginTestSection(): void {
    if (this.section === 'setup') this.print('');
    this.section = 'tests';
  }

  private testOutput(event: Extract<RunEventOf<'output'>, { target: string }>): void {
    if (event.text !== '') this.beginTestSection();
    if (this.progress?.show !== undefined) {
      this.progress.show(event.stream, event.text);
      return;
    }
    const pair = event.pair === undefined ? undefined : pairKey(event.pair.testId, event.pair.agent, event.target, event.pair.repeat);
    const running = pair === undefined ? undefined : this.pairs.get(pair);
    const source = running === undefined ? this.badge(event.target) : this.named(running.group, running.title);
    this.sourcedOutput(event.stream, source, pair, event.text);
  }

  private processOutput(stream: 'stdout' | 'stderr', text: string): void {
    if (this.progress?.show !== undefined) {
      this.progress.show(stream, text);
      return;
    }
    this.sourcedOutput(stream, this.pc.dim('runner'), undefined, text);
  }

  endProcessOutput(): void {
    this.progress?.settle?.();
    this.flushOutput();
  }

  private sourcedOutput(stream: 'stdout' | 'stderr', source: string, pair: string | undefined, text: string): void {
    const { pc } = this;
    if (text === '') return;
    const key = `${stream}\u0000${source}`;
    let entry = this.pendingOutput.get(key);
    if (entry === undefined) {
      const label = stream === 'stderr' ? pc.yellow(stream) : pc.dim(stream);
      entry = { heading: `${label} ${pc.dim('|')} ${source}`, pair, fragment: '' };
      this.pendingOutput.set(key, entry);
    }
    const lines = (entry.fragment + text).split('\n');
    entry.fragment = lines.pop() ?? '';
    if (entry.fragment === '') this.pendingOutput.delete(key);
    this.printOutput(key, entry.heading, lines);
  }

  private printOutput(key: string, heading: string, lines: readonly string[]): void {
    if (lines.length === 0) return;
    if (this.lastOutput !== key) this.print(heading);
    for (const line of lines) this.print(bounded(line));
    this.lastOutput = key;
  }

  private flushOutput(pair?: string): void {
    for (const [key, entry] of this.pendingOutput) {
      if (pair !== undefined && entry.pair !== pair) continue;
      this.pendingOutput.delete(key);
      this.printOutput(key, entry.heading, [entry.fragment]);
    }
  }

  private titledAs(title: string, agent: string, repeat: number): string {
    const bare = `${bounded(title)}${repeat === 0 ? '' : this.pc.dim(repeatSuffix(repeat))}`;
    return agent === 'default' ? bare : `${bare} ${this.pc.dim(`[${bounded(agent)}]`)}`;
  }

  private badge(target: string): string {
    const name = bounded(target);
    if (!this.pc.isColorSupported) return `|${name}|`;
    const index = Math.max(0, this.targets.indexOf(target));
    const color = BADGE_COLORS[index % BADGE_COLORS.length]!;
    return this.pc.black(this.pc[color](` ${name} `));
  }

  private displayPath(target: string): string {
    const inside =
      this.projectRoot !== undefined && target.startsWith(`${this.projectRoot}${path.sep}`);
    return bounded(inside ? path.relative(this.projectRoot!, target) : target);
  }

  private named(group: FileGroup, title: string): string {
    return `${this.badge(group.target)} ${bounded(group.file)}${this.separator}${title}`;
  }

  private group(file: string, target: string): FileGroup {
    const key = `${target}\u0000${file}`;
    let group = this.groups.get(key);
    if (group === undefined) {
      group = { file, target, planned: undefined, lines: [], printed: false };
      this.groups.set(key, group);
    }
    return group;
  }

  private runStarted(event: RunEventOf<'run-started'>): void {
    const { pc } = this;
    this.configuredModel = event.model === undefined ? undefined : { label: event.model, agent: event.agents?.[0] ?? 'default' };
    this.projectRoot = event.projectRoot;
    this.artifactsRoot = event.artifactsRoot;
    this.targets = event.targets;
    if (event.stepping === true) this.stepping = true;
    this.launchedAt = new Date();
    const version = packageVersion(import.meta.url, '../../package.json', '0.0.0');
    this.print('');
    this.print(
      `${pc.bold(pc.black(pc.bgCyan(' RUN ')))} ${pc.cyan(`e2e v${version}`)} ${pc.gray(event.projectRoot)}`,
    );
    const details = [`run ${event.runId}`, `targets: ${event.targets.join(', ')}`];
    if (event.agents !== undefined) {
      details.push(`${event.agents.length === 1 ? 'agent' : 'agents'}: ${event.agents.map(bounded).join(', ')}`);
    }
    if (event.ci !== undefined) details.push('CI');
    this.print(BADGE_PADDING + pc.dim(details.join(' · ')));
    if (event.model !== undefined) {
      this.models = bounded(event.model);
      if (event.judge !== undefined) this.models += ` · judge ${bounded(event.judge)}`;
      this.print(BADGE_PADDING + pc.dim(`model ${this.models}`));
    }
    this.print('');
    this.window.start();
  }

  private collected(event: RunEventOf<'collected'>): void {
    this.startedAt = new Date();
    let total = 0;
    for (const planned of event.files) {
      this.group(planned.file, planned.target).planned = planned.tests;
      total += planned.tests;
    }
    this.progress?.collected?.(total);
    this.window.redraw();
  }

  private setupStep(event: RunEventOf<'setup'>): void {
    const { pc } = this;
    const { rowSubject, verb, subject, done } = setupWording(event.step);
    const key = JSON.stringify(event.step.kind === 'service' ? { kind: event.step.kind, label: event.step.label } : event.step);
    const process = event.step.kind === 'service';
    const now = Date.now();
    if (event.state === 'started') {
      if (process && ![...this.inFlight.values()].some(({ step }) => step.kind === 'service')) {
        this.startupSince = now;
      }
      this.inFlight.set(key, { step: event.step, verb, subject, startedMs: now, narrated: false });
      this.window.redraw();
      return;
    }
    const started = this.inFlight.get(key);
    const narrated = started?.narrated ?? false;
    this.inFlight.delete(key);
    if (process) {
      this.startupMs += started === undefined ? event.durationMs : Math.max(0, now - this.startupSince);
      this.startupSince = now;
    }
    if (!process && !narrated && event.outcome === undefined) {
      this.window.redraw();
      return;
    }
    const heading = setupHeading(event.step.kind, pc.dim);
    this.recordSetupOutput();
    if (event.outcome !== undefined) {
      this.print(`${heading}${pc.yellow(F_CROSS)} ${rowSubject}  ${pc.yellow(`${STATUS_WORD[event.outcome]} ${formatTime(event.durationMs)}`)}`);
      return;
    }
    this.print(`${heading}${rowSubject}  ${pc.dim(`${done} ${formatTime(event.durationMs)}`)}`);
  }

  private notice(event: RunEventOf<'notice'>): void {
    const { pc } = this;
    const { source, level } = event;
    for (const running of this.inFlight.values()) {
      if (narrates(source, running.step)) running.narrated = true;
    }
    const name = source.kind === 'service' || source.kind === 'filter' ? source.name : undefined;
    const subject = name === undefined ? '' : `${bounded(name)}  `;
    const message = bounded(event.message);
    this.recordSetupOutput();
    if (level === 'warning') {
      this.print(`${setupHeading('warn', pc.yellow)}${subject}${pc.yellow(message)}`);
      return;
    }
    const label = source.kind === 'worker' || source.kind === 'run' ? 'info' : source.kind;
    this.print(`${setupHeading(label, pc.dim)}${subject}${name === undefined ? message : pc.dim(message)}`);
  }

  private runInterrupted(event: RunEventOf<'run-interrupted'>): void {
    this.interrupted = true;
    if (event.mode === 'forced') {
      this.print(this.pc.yellow('interrupted again: tearing every worker down now'));
      return;
    }
    const steps = [...this.inFlight.values()].map((step) => `${step.verb} ${step.subject}`);
    const message = steps.length === 0
      ? 'interrupted: stopping the running test and tearing down (interrupt again to force)'
      : `interrupted while ${steps.join(' and ')}: tearing down (interrupt again to force)`;
    this.print(this.pc.yellow(message));
  }

  private testStarted(event: RunEventOf<'test-started'>): void {
    if (event.serialId !== undefined) {
      for (const test of this.pairs.values()) {
        const sameRun = test.group.target === event.target && test.agent === event.agent && test.repeat === event.repeat;
        if (test.serialId === event.serialId && sameRun) test.executing = false;
      }
    }
    const key = pairKey(event.testId, event.agent, event.target, event.repeat);
    const group = this.group(event.file, event.target);
    const title = this.titledAs(event.title, event.agent, event.repeat);
    if (this.progress !== undefined && this.painted && this.section === 'idle') this.section = 'tests';
    this.progress?.started?.(this.named(group, title));
    this.pairs.set(key, {
      group,
      serialId: event.serialId,
      agent: event.agent,
      repeat: event.repeat,
      title,
      startedMs: Date.now(),
      executing: true,
      open: new Map(),
      attemptIndex: undefined,
      steps: this.pairs.get(key)?.steps ?? [],
      ran: this.stepping ? (this.pairs.get(key)?.ran ?? []) : undefined,
    });
    this.window.redraw();
  }

  private step(event: RunEventOf<'step'>): void {
    const running = this.pairs.get(pairKey(event.testId, event.agent, event.target, event.repeat));
    if (running === undefined) return;
    const { progress } = event;
    const stepId = progress.identity?.stepId ?? '';
    const current = running.open.get(stepId);
    switch (progress.phase) {
      case 'start': {
        const { api, label, kind } = progress;
        const attemptIndex = progress.identity?.attemptIndex;
        if (attemptIndex !== undefined && running.attemptIndex !== undefined && attemptIndex < running.attemptIndex) break;
        running.attemptIndex = attemptIndex;
        running.open.delete(stepId);
        const parent = running.open.get(progress.identity?.parentStepId ?? '');
        const index = progress.identity?.stepIndex;
        const call: StepCall = {
          api, label, kind, actor: progress.identity?.actor,
          path: index === undefined ? undefined : [...(parent?.path ?? [attemptIndex ?? 0]), index],
          groups: parent === undefined ? [] : [...parent.groups, parent.label],
        };
        running.open.set(stepId, { ...call, events: [], replaying: false, activity: undefined });
        if (kind === 'step') this.list(running, { ...call, outcome: undefined });
        this.window.redraw();
        break;
      }
      case 'event': {
        this.explore?.action(progress.event);
        if (current === undefined) break;
        const announced = progress.event.kind !== 'network' && current.activity !== undefined;
        if (announced) current.activity = undefined;
        const shown = isShownEvent(progress.event);
        if (shown) current.events.push(progress.event);
        if (shown || announced) this.window.redraw();
        break;
      }
      case 'activity': {
        if (current === undefined) break;
        current.activity = progress.activity;
        this.window.redraw();
        break;
      }
      case 'replay': {
        if (current === undefined) break;
        current.replaying = progress.active;
        this.window.redraw();
        break;
      }
      case 'end': {
        running.open.delete(stepId);
        const { api, label, kind } = progress;
        const identity = progress.identity;
        const call: StepCall = current ?? {
          api, label, kind, actor: identity?.actor, groups: [],
          path: identity === undefined ? undefined : [identity.attemptIndex, identity.stepIndex],
        };
        const step: ListedStep = { ...call, outcome: stepOutcome(progress) };
        this.list(running, step);
        if (this.live || !printsAtEnd(kind)) {
          this.window.redraw();
        } else if (this.explore === undefined && this.progress === undefined) {
          this.beginTestSection();
          const context = [running.title, ...step.groups.map((title) => fitLabel(title)), ''].map((name) => this.pc.dim(name)).join(this.separator);
          this.print(`${TEST_INDENT}${stepLine(this.pc, step, { context })}`);
        }
        break;
      }
    }
  }

  private list(running: RunningTest, step: ListedStep): void {
    if (running.ran !== undefined) listStep(running.ran, step);
    if (this.live && this.explore === undefined && listsUnderTest(step.kind)) listStep(running.steps, step);
  }

  private serialGroup(group: SerialGroupRecord): void {
    this.pendingSerial.set(group.id, { group, remaining: group.memberTestIds.length });
  }

  private detailsOf(result: RunEventResult): ResultDetails {
    const configured = this.configuredModel?.agent === result.agent ? this.configuredModel : undefined;
    const passed = result.status === 'passed' || result.status === 'flaky';
    if (result.serialGroupId === undefined) return attemptDetails(result.attempts, passed, configured);
    const pending = this.pendingSerial.get(result.serialGroupId);
    if (pending === undefined) return attemptDetails([], passed, configured);
    pending.remaining -= 1;
    if (pending.remaining <= 0) this.pendingSerial.delete(result.serialGroupId);
    return serialMemberDetails(pending.group, result.test.id, passed, configured);
  }

  private testFinished(result: RunEventResult): void {
    if (result.skip?.filter !== undefined) this.leftOut.push({ testId: result.test.id, skip: result.skip });
    if (!result.selected) return;
    const key = pairKey(result.test.id, result.agent, result.target.name, result.repeat);
    this.flushOutput(key);
    const steps = recordedSteps(this.pairs.get(key)?.steps ?? []);
    this.pairs.delete(key);
    const group = this.group(result.test.file, result.target.name);
    const skippedAfter = failureBeforeSkip(result, (id) => this.pendingSerial.get(id)?.group);
    const id = resultId(result.test.id, result.target.name, result.agent, result.repeat);
    const { durationMs, usage, models, cache, error, videos, screenshots, failure, screenPath, appLog, skipReason, replays, cleanupErrors } =
      this.detailsOf(result);
    this.screenshots.push(...screenshots);
    addUsage(this.runUsage, usage);
    addModelTally(this.runModels, models);
    addCacheTally(this.runCache, cache);
    const title = this.titledAs(result.test.titlePath.join(' > '), result.agent, result.repeat);
    const declared = projectSource(this.projectRoot, result.test.source, result.test.file);
    const declaredLine = declared?.file === result.test.file ? declared.line : undefined;
    if (this.progress !== undefined && !this.painted) this.beginTestSection();
    const row = this.progress?.finished(result.status, this.named(group, title));
    if (row !== undefined && !this.painted) this.print(row);
    if (cleanupErrors.length > 0) {
      this.cleanupFailures.push({ title, error: cleanupErrors[0]! });
    }
    if (this.explore !== undefined) {
      this.explore.result(result.attempts.flatMap((attempt) => attempt.artifacts));
      if (error !== undefined && result.status !== 'interrupted' && !this.explore.isVerdict(error)) {
        this.recordFailure({ id, group, title, declaredLine, status: result.status, error, videos, failure, screenPath, appLog });
      }
      this.window.redraw();
      return;
    }
    const line: TestLine = {
      title,
      declarationIndex: result.test.declarationIndex,
      status: result.status,
      durationMs,
      usage,
      firstErrorLine: error === undefined ? undefined : bounded(error.message).split('\n')[0],
      skipReason: result.skip === undefined ? undefined : bounded(result.skip.reason),
      ...expectedFailureLine(result),
      cleanupErrors,
      steps,
      replays,
    };
    group.lines.push(line);
    if (!this.live && this.progress === undefined) this.printTestRows(line, `${this.badge(group.target)} ${bounded(group.file)}${this.separator}`);
    this.runs.push({
      key: `${result.test.id}@${result.agent}@${result.target.name}`,
      label: this.named(group, this.titledAs(result.test.titlePath.join(' > '), result.agent, 0)),
      run: { repeat: result.repeat, status: result.status, code: error?.code ?? result.attempts.findLast((attempt) => attempt.status !== 'passed')?.error?.code },
    });
    if (statusBucket(result.status) === 'failed') {
      this.recordFailure({ id, group, title, declaredLine, status: result.status, error, videos, failure, screenPath, appLog, skipReason });
    }
    if (skippedAfter !== undefined) {
      this.skippedFailures.push({ id, group, title, declaredLine, status: result.status, error: skippedAfter.error, videos, ...failureOf(skippedAfter), appLog: undefined });
    }
    if (group.planned !== undefined && group.lines.length >= group.planned) this.printGroup(group);
    this.window.redraw();
  }

  private testCounters(): Counters {
    const counters = tally([...this.groups.values()].flatMap((group) => group.lines));
    counters.total = 0;
    for (const group of this.groups.values()) counters.total += group.planned ?? group.lines.length;
    return counters;
  }

  private fileCounters(): Counters {
    const counters = emptyCounters();
    for (const group of this.groups.values()) {
      counters.total += 1;
      if (group.printed) counters[fileOutcome(tally(group.lines))] += 1;
    }
    return counters;
  }

  private printGroup(group: FileGroup): void {
    if (group.printed) return;
    group.printed = true;
    if (this.progress !== undefined) return;
    const { pc } = this;
    const counts = tally(group.lines);
    const outcome = fileOutcome(counts);
    const symbol = {
      failed: pc.red(F_POINTER),
      interrupted: pc.yellow(F_POINTER),
      skipped: pc.dim(pc.gray(F_DOWN)),
      passed: pc.green(F_CHECK),
    }[outcome];
    const state = [
      pc.dim(`${counts.total} test${counts.total === 1 ? '' : 's'}`),
      counts.failed > 0 ? pc.red(`${counts.failed} failed`) : undefined,
      counts.interrupted > 0 ? pc.yellow(`${counts.interrupted} interrupted`) : undefined,
      counts.flaky > 0 ? pc.yellow(`${counts.flaky} flaky`) : undefined,
      counts.skipped > 0 ? pc.yellow(`${counts.skipped} skipped`) : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(pc.dim(' | '));
    const durationMs = group.lines.reduce((total, line) => total + line.durationMs, 0);
    const ai = aiSegment(sumUsage(group.lines));
    const parts = [
      ` ${symbol} ${this.badge(group.target)} ${bounded(group.file)}`,
      `${pc.dim('(')}${state}${pc.dim(')')}`,
    ];
    if (durationMs > 0) parts.push(pc.dim(formatTime(durationMs)));
    if (ai !== undefined) parts.push(pc.dim(ai));
    this.beginTestSection();
    this.print(parts.join(' '));
    const verbose =
      counts.failed > 0 ||
      counts.interrupted > 0 ||
      counts.flaky > 0 ||
      this.groups.size === 1 ||
      group.lines.some((line) => line.replays.length > 0) ||
      group.lines.some((line) => line.cleanupErrors.length > 0) ||
      (this.live && group.lines.some((line) => line.steps.length > 0));
    if (!verbose || !this.live) return;
    const ordered = group.lines.toSorted((a, b) => a.declarationIndex - b.declarationIndex);
    for (const line of ordered) this.printTestRows(line);
  }

  private printTestRows(line: TestLine, context = ''): void {
    this.beginTestSection();
    for (const rendered of this.testLine(line, context)) this.print(rendered);
    for (const step of line.steps) this.print(`${STEP_INDENT}${stepLine(this.pc, step, { depth: step.groups.length })}`);
    for (const replay of line.replays) this.print(`${STEP_INDENT}${replayLine(this.pc, replay)}`);
  }

  private testLine(line: TestLine, context = ''): string[] {
    const { pc } = this;
    const title = `${context}${line.title}`;
    const duration = pc.dim(formatTime(line.durationMs));
    const segment = aiSegment(line.usage);
    const ai = segment === undefined ? '' : ` ${pc.dim(segment)}`;
    switch (line.status) {
      case 'passed':
        return [
          `   ${pc.green(F_CHECK)} ${title}${this.expectedTag(line)} ${duration}${ai}`,
          ...this.expectedFailureLines(line),
          ...this.cleanupLines(line),
        ];
      case 'flaky':
        return [
          `   ${pc.yellow(F_CHECK)} ${title} ${pc.yellow('(flaky)')}${this.expectedTag(line)} ${duration}${ai}`,
          ...this.expectedFailureLines(line),
          ...this.cleanupLines(line),
        ];
      case 'skipped': {
        const reason =
          line.skipReason === undefined || line.skipReason === 'skipped'
            ? ''
            : pc.dim(pc.gray(` [${line.skipReason}]`));
        return [`   ${pc.dim(pc.gray(F_DOWN))} ${title}${reason}`];
      }
      case 'interrupted':
        return [`   ${pc.yellow(F_CROSS)} ${title} ${pc.yellow('(interrupted)')} ${duration}${ai}`];
      default: {
        const status = line.status === 'failed' ? '' : pc.red(` (${line.status})`);
        const rows = [`   ${pc.red(`${F_CROSS} ${title}`)}${status} ${duration}${ai}`];
        if (line.firstErrorLine !== undefined) {
          const glance = fitColumns(line.firstErrorLine, terminalColumns() - ERROR_GLANCE_INDENT);
          rows.push(`     ${pc.red(`${F_RIGHT} ${glance}`)}`);
        }
        return rows;
      }
    }
  }

  private expectedTag(line: TestLine): string {
    return line.expectedFailure === undefined ? '' : ` ${this.pc.dim('(failed as expected)')}`;
  }

  private expectedFailureLines(line: TestLine): string[] {
    const mark = line.expectedFailure;
    if (mark === undefined) return [];
    const glance = fitColumns(`${mark.reason}: ${mark.errorLine}`, terminalColumns() - ERROR_GLANCE_INDENT);
    return [`     ${this.pc.dim(`${F_RIGHT} ${glance}`)}`];
  }

  private cleanupLines(line: TestLine): string[] {
    const { pc } = this;
    return line.cleanupErrors.map((error) => {
      const [first = ''] = bounded(error.message).split('\n');
      return `     ${pc.yellow(`${F_RIGHT} cleanup failed: ${bounded(error.code)}: ${first}`)}`;
    });
  }

  private summaryRows(final: boolean, durationMs?: number, loadWarning?: string): string[] {
    const { pc } = this;
    const files = this.fileCounters();
    const tests = this.testCounters();
    const rows =
      this.explore?.summaryRows() ?? [
        padTitle(pc, 'Test Files') + (files.total === 0 ? this.emptyState('no test files', 'none started') : stateString(pc, files)),
        padTitle(pc, 'Tests') + (tests.total === 0 ? this.emptyState('no tests executed', 'none executed') : stateString(pc, tests)),
      ];
    const leftOut = this.leftOutText();
    if (leftOut !== undefined) rows.push(padTitle(pc, 'Left out') + leftOut);
    const ai = usageText(this.runUsage);
    if (ai !== undefined) {
      const models = modelsText(this.runModels) ?? this.models;
      rows.push(padTitle(pc, 'AI') + `${ai} · ${this.runUsage.calls} model calls${models === undefined ? '' : ` · ${models}`}`);
    }
    const cache = cacheText(pc, this.runCache);
    if (cache !== undefined) rows.push(padTitle(pc, 'Cache') + cache);
    if (final) rows.push(...this.repeatRows());
    const warnings = [
      ...(this.skippedFailures.length > 0 ? [`${this.skippedFailures.length} skipped after failure`] : []),
      ...(loadWarning === undefined ? [] : [loadWarning]),
    ];
    rows.push(...warnings.map((warning, index) => padTitle(pc, index === 0 ? 'Warnings' : '') + pc.yellow(bounded(warning))));
    if (this.errors.length > 0) {
      const count = this.errors.length;
      rows.push(padTitle(pc, 'Errors') + pc.bold(pc.red(`${count} error${count === 1 ? '' : 's'}`)));
    }
    if (final && this.cleanupFailures.length > 0) {
      const [first, ...rest] = this.cleanupFailures;
      const [message = ''] = bounded(first!.error.message).split('\n');
      rows.push(
        padTitle(pc, 'Cleanup') +
          pc.yellow(
            `${this.cleanupFailures.length} cleanup failure${this.cleanupFailures.length === 1 ? '' : 's'}: ${bounded(first!.error.code)}: ${message}${rest.length === 0 ? '' : ` (+${rest.length} more)`}`,
          ),
      );
    }
    const startedAt = this.startedAt ?? (final ? this.launchedAt : undefined);
    if (startedAt !== undefined) {
      const elapsed = durationMs ?? (this.holdTiming?.heldSince ?? Date.now()) - startedAt.getTime() - (this.holdTiming?.heldMs ?? 0);
      rows.push(padTitle(pc, 'Start at') + formatClock(startedAt));
      rows.push(padTitle(pc, 'Duration') + durationText(pc, elapsed, this.startupMs));
    }
    return rows;
  }

  private leftOutText(): string | undefined {
    const counts = [...leftOutTests(this.leftOut)].map(([name, count]) => ({ name: bounded(name), count }));
    if (counts.length === 0) return undefined;
    if (counts.length === 1) {
      const { name, count } = counts[0]!;
      return `${count} test${count === 1 ? '' : 's'} by ${name}`;
    }
    return counts.map(({ name, count }) => `${count} by ${name}`).join(', ');
  }

  private repeatRows(): string[] {
    const { pc } = this;
    const groups = repeatGroups(this.runs, (entry) => entry);
    if (groups.length === 0) return [];
    const missed = groups.filter((group) => group.passed < group.runs.length).toSorted((a, b) => Number(b.unstable) - Number(a.unstable));
    const summary = repeatSummary(groups);
    return [
      padTitle(pc, 'Repeats') + (missed.some((group) => group.unstable) ? pc.yellow(summary) : pc.green(summary)),
      ...missed.map((group) => `${padTitle(pc, '')}${group.unstable ? pc.yellow(F_CROSS) : pc.dim(pc.gray(F_DOWN))} ${group.label}  ${pc.dim(repeatLine(group))}`),
    ];
  }

  private emptyState(none: string, cut: string): string {
    const { pc } = this;
    return this.interrupted ? pc.yellow(`${cut} (interrupted)`) : pc.dim(none);
  }

  private renderWindow(room: number): readonly string[] {
    if (this.progress !== undefined) {
      const rows = this.progress.rows?.() ?? [];
      return rows.length > 0 && this.section === 'setup' ? ['', ...rows] : rows;
    }
    const running = [...this.pairs.values()].filter((test) => test.executing);
    if (this.explore !== undefined) {
      const events = running[0] === undefined ? undefined : currentStep(running[0])?.events;
      return this.explore.liveRows(this.exploreBadge(), events, this.summaryRows(false), Date.now(), room);
    }
    const footer = this.waiting === undefined ? [] : stepPromptRows(this.pc, this.waiting).slice(0, terminalRows() - 1);

    return this.tree.render(running, this.summaryRows(false), Date.now(), room, { setup: [...this.inFlight.values()], paused: this.paused(), footer });
  }

  private paused(): PausedTest | undefined {
    const { waiting } = this;
    if (waiting === undefined) return undefined;
    const { testId, agent, target, repeat } = waiting;
    const test = this.pairs.get(pairKey(testId, agent, target, repeat));
    return test === undefined ? undefined : { test, event: waiting };
  }

  private exploreBadge(): string {
    this.exploredTarget ??= [...this.pairs.values()].find((test) => test.executing)?.group.target;
    return this.badge(this.exploredTarget ?? this.targets[0] ?? '');
  }

  private exploreProgress(progress: RunEventOf<'explore'>['progress']): void {
    if (progress.phase === 'started') {
      this.explore = new ExploreView(this.pc, progress);
      if (!this.live && this.progress === undefined) {
        this.beginTestSection();
        this.print(this.explore.header(this.exploreBadge(), 'Exploring'));
      }
      this.window.redraw();
      return;
    }
    const view = this.explore;
    if (view === undefined) return;
    view.progress(progress);
    if (!this.live && this.progress === undefined) {
      if (progress.phase === 'step-finished' && view.lastStep !== undefined) {
        for (const line of view.stepLines(view.lastStep)) this.print(line);
      } else if (progress.phase === 'finding') {
        this.print(view.findingLine(progress.finding));
      }
    }
    this.window.redraw();
  }

  private printExplore(): void {
    const view = this.explore;
    if (view === undefined) return;
    for (const line of view.record(this.exploreBadge(), this.live || this.progress !== undefined)) this.print(line);
    for (const line of view.findingsSection((target) => this.displayPath(target), this.artifactsRoot)) this.print(line);
    for (const line of view.assessment()) this.print(line);
  }

  private printFailures(heading: string, failures: readonly Failure[], pages: Readonly<Record<string, string>>): void {
    const { pc } = this;
    if (failures.length === 0) return;
    this.print('');
    this.print(this.errorBanner(`${heading} ${failures.length}`));
    this.print('');
    failures.forEach((failure, index) => {
      this.printFailure(failure, pages[failure.id]);
      const marker = `[${index + 1}/${failures.length}]`;
      const { before, after } = rule(marker, 'right');
      this.print('');
      this.print(pc.red(pc.dim(`${before}${marker}${after}`)));
      this.print('');
    });
  }

  private printFailure({ group, title, status, error, videos, failure, screenPath, appLog, skipReason }: Failure, page: string | undefined): void {
    const { pc } = this;
    this.print(`${pc.bold(pc.bgRed(status === 'skipped' ? ' SKIP ' : ' FAIL '))} ${this.named(group, title)}`);
    if (error === undefined) {
      this.print(pc.red(`${pc.bold(status)}: no error was recorded`));
    } else {
      const [first = '', ...rest] = bounded(error.message).split('\n');
      this.print(pc.red(`${pc.bold(bounded(error.code))}: ${first}`));
      for (const line of rest) this.print(pc.red(line));
      this.printFailureLocation(error);
    }
    if (skipReason !== undefined) this.print(pc.yellow(` ${pc.dim(F_POINTER)} ${pc.dim('skipped')} ${bounded(skipReason)}`));
    this.printEvidence(failure, screenPath, page, appLog);
    this.printVideos(videos);
  }

  private recordFailure(failure: Failure): void {
    this.failures.push(failure);
    if (this.progress?.failureTiming !== 'immediate') return;
    this.section = 'tests';
    this.print('');
    this.printFailure(failure, undefined);
    this.print('');
  }

  private errorBanner(message: string): string {
    const { pc } = this;
    const label = pc.bold(pc.bgRed(` ${message} `));
    const { before, after } = rule(label, 'center');
    return `${pc.red(before)}${label}${pc.red(after)}`;
  }

  private printEvidence(failure: FailureEvidence | undefined, screenPath: string | undefined, page: string | undefined, appLog: AppLogSummary | undefined): void {
    const { pc } = this;
    const row = (label: string, text: string): void => {
      this.print(pc.cyan(` ${pc.dim(F_POINTER)} ${pc.dim(label)} ${text}`));
    };
    if (failure?.url !== undefined) row('at', bounded(failure.url));
    for (const candidate of failure?.candidates ?? []) row('on screen', bounded(candidate));
    if (appLog !== undefined) {
      row('app', `${appLog.tally} logged`);
      for (const { label, text } of appLog.errors.shown) this.print(`   ${pc.red(`${F_CROSS} ${label}:`)} ${bounded(text)}`);
      if (appLog.errors.more !== undefined) this.print(pc.dim(`   ${appLog.errors.more}`));
    }
    if (page !== undefined) {
      row('trace', bounded(page));
    } else if (screenPath !== undefined) {
      const target = this.artifactsRoot === undefined ? screenPath : path.join(this.artifactsRoot, screenPath);
      row('screen', this.displayPath(target));
    }
  }

  private printScreenshots(): void {
    const { pc } = this;
    const shown = this.screenshots.slice(0, SHOWN_SCREENSHOTS).map((relative) =>
      this.displayPath(this.artifactsRoot === undefined ? relative : path.join(this.artifactsRoot, relative)),
    );
    shown.forEach((file, index) => this.print(padTitle(pc, index === 0 ? 'Screenshots' : '') + file));
    const rest = this.screenshots.length - shown.length;
    if (rest > 0) this.print(padTitle(pc, '') + pc.dim(`and ${rest} more (the report lists every artifact)`));
  }

  private printVideos(videos: readonly string[]): void {
    const { pc } = this;
    for (const video of videos) {
      const hosted = /^https?:\/\//.test(video);
      const target = hosted || this.artifactsRoot === undefined ? video : path.join(this.artifactsRoot, video);
      this.print(pc.cyan(` ${pc.dim(F_POINTER)} ${pc.dim('video')} ${hosted ? bounded(video) : this.displayPath(target)}`));
    }
  }

  private printFailureLocation(error: Pick<SerializedError, 'stack' | 'source'>): void {
    const { pc } = this;
    const frame = userFrame(error.stack, this.projectRoot) ?? this.sourceFrame(error.source);
    if (frame === undefined) return;
    this.print(
      pc.cyan(` ${pc.dim(F_POINTER)} ${bounded(this.displayPath(frame.file))}:${pc.dim(`${frame.line}:${frame.column}`)}`),
    );
    for (const line of codeFrame(frame, pc)) this.print(`    ${line}`);
  }

  private sourceFrame(source: SerializedError['source']): StackFrame | undefined {
    if (source === undefined || this.projectRoot === undefined || path.isAbsolute(source.file)) return undefined;
    return { file: path.join(this.projectRoot, ...source.file.split('/')), line: source.line, column: source.column };
  }

  private printErrors(): void {
    const { pc } = this;
    if (this.errors.length === 0) return;
    this.print('');
    this.print(this.errorBanner(`Run Errors ${this.errors.length}`));
    this.print('');
    for (const error of this.errors) {
      const phase = error.phase === undefined ? '' : pc.dim(` (${bounded(error.phase)})`);
      this.print(
        `${pc.bold(pc.bgRed(' ERROR '))} ${bounded(error.category)} error ${pc.dim(bounded(error.code))}${phase}`,
      );
      for (const line of bounded(error.message).split('\n')) this.print(pc.red(line));
      this.printFailureLocation(error);
      this.print('');
    }
  }

  rows(rows: ReporterSummary): void {
    this.printBlock(rows.map((row) => padTitle(this.pc, bounded(row.label)) + bounded(row.text)));
    this.printBlock(this.closingRows);
    this.closingRows = [];
  }

  private printBlock(lines: readonly string[]): void {
    if (lines.length === 0) return;
    for (const line of lines) this.print(line);
    this.print('');
  }

  private runFinished(event: RunEventOf<'run-finished'>): void {
    const { pc } = this;
    this.progress?.settle?.();
    if (event.status === 'interrupted') this.interrupted = true;
    this.window.stop();
    this.flushOutput();
    for (const group of this.groups.values()) {
      if (!group.printed && group.lines.length > 0) this.printGroup(group);
    }
    this.printExplore();
    const pages = event.traces ?? {};
    if (this.progress?.failureTiming !== 'immediate') this.printFailures('Failed Tests', this.failures, pages);
    this.printFailures('Skipped After Failure', this.skippedFailures, pages);
    this.printErrors();
    this.print('');
    for (const row of this.summaryRows(true, event.durationMs, event.systemLoad?.warning)) this.print(row);
    if (event.reportPath === undefined) this.print(padTitle(pc, 'Report') + pc.dim('(not written)'));
    const paged = Object.values(pages);
    if (paged.length > 0) {
      const dir = path.posix.dirname(path.posix.dirname(paged[0]!));
      this.print(padTitle(pc, 'Traces') + `${bounded(dir)}/ ${pc.dim(`(${paged.length} ${paged.length === 1 ? 'page' : 'pages'}, trace.md in each test's directory)`)}`);
    }
    this.printScreenshots();
    if (event.aiTracePath !== undefined) {
      const shown = this.displayPath(event.aiTracePath);
      this.print(padTitle(pc, 'AI trace') + `${shown} ${pc.dim('(OpenTelemetry, OTLP JSON)')}`);
    }
    this.print('');
    this.closingRows = this.failedRows(pages);
  }

  private failedRows(pages: Readonly<Record<string, string>>): string[] {
    const { pc } = this;
    return this.failures.flatMap(({ id, group, title, declaredLine, error }, index) => {
      const line = error?.source?.file === group.file ? error.source.line : declaredLine;
      const location = `${bounded(group.file)}${line === undefined ? '' : `:${line}`}`;
      const rows = [`${padTitle(pc, index === 0 ? 'Failed' : '')}${pc.red(F_CROSS)} ${this.badge(group.target)} ${location}${this.separator}${title}`];
      if (error !== undefined) {
        const [first = ''] = bounded(error.message).split('\n');
        rows.push(`${padTitle(pc, '')}  ${pc.red(`${bounded(error.code)}: ${first}`)}`);
      }
      const page = pages[id];
      if (page !== undefined) rows.push(`${padTitle(pc, '')}  ${pc.dim('trace')} ${bounded(page)}`);
      return rows;
    });
  }
}

function narrates(source: NoticeSource, step: SetupStep): boolean {
  switch (step.kind) {
    case 'prepare':
      return source.kind === 'prepare' && source.target === step.target;
    case 'filter':
      return source.kind === 'filter' && (source.name === undefined || source.name === step.name);
    case 'collect':
    case 'service':
      return true;
  }
}

function setupHeading(label: string, style: (text: string) => string): string {
  return ` ${style(`${label.padEnd(SETUP_TITLE_WIDTH)} `)}`;
}

function setupWording(step: SetupStep): { rowSubject: string; verb: string; subject: string; done: string } {
  switch (step.kind) {
    case 'collect':
      return { rowSubject: 'tests', verb: 'collecting', subject: 'tests', done: 'collected' };
    case 'filter':
      return { rowSubject: bounded(step.name), verb: 'running', subject: `filter "${bounded(step.name)}"`, done: 'done' };
    case 'prepare':
      return {
        rowSubject: `${bounded(step.engine)} for ${bounded(step.target)}`,
        verb: 'preparing',
        subject: `${bounded(step.engine)} engine for target "${bounded(step.target)}"`,
        done: 'prepared',
      };
    case 'service':
      return { rowSubject: bounded(step.name), verb: 'starting', subject: bounded(step.label), done: 'ready' };
  }
}
