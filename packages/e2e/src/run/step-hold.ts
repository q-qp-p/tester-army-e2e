import { abortError, cancelledError } from '@e2e-dev/core/lib/internal/time';
import type { AttemptTimeout } from './attempt-timeout.ts';
import type { StepHoldRequest } from '@e2e-dev/core/lib/run/steps';
import { diagnosticCall, type EngineCall, type TargetSession } from '@e2e-dev/core/lib/engine/surface';
import type { SessionGateway } from '../session-tools/surface.ts';
import type { HeldTestAttachment } from './step-attachment-wire.ts';
import { traceScreen, type TraceScreenOptions } from '@e2e-dev/core/lib/run/step-screens';
import type { PausedKey, PausedStep, RunEventOf } from './events.ts';

/** A step held before it runs, or a paused test, as the runner's `hold` hook sees it. */
export interface HeldStep extends Omit<StepHold, 'number'> {
  /** The ID shown at every hold of this attempt. */
  readonly attachId: string;
}

/** A held step or pause without the runner-assigned attachment ID. */
export interface StepHold extends StepHoldRequest {
  readonly target: string;
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  /** The test's title path, joined with ` › `. */
  readonly title: string;
}

/** A held step with its expected position in the trace. Pauses use 0. */
export interface NumberedStep {
  readonly step: HeldStep;
  readonly number: number;
}

/** The held steps one key lets run, as the prompt shows them. */
export interface StepPrompt {
  /** One step, or every step held together, as in one `Promise.all`. */
  readonly steps: readonly [NumberedStep, ...NumberedStep[]];
  /**
   * Whether the run holds steps (`e2e run --step`). `n`, `a`, and `rest`
   * release them.
   */
  readonly holdSteps: boolean;
  /** What the keyboard does now, in the order to list it. Empty when no keyboard answers the prompt: `e2e run --step` commands do. */
  readonly keys: readonly PausedKey[];
}

function pausedFact(prompt: StepPrompt, titlePath: readonly string[] | undefined): RunEventOf<'paused'> {
  const waits = ({ step, number }: NumberedStep): PausedStep => ({
    number,
    api: step.api,
    label: step.label,
    ...(step.source === undefined ? {} : { source: step.source }),
  });
  const [first, ...rest] = prompt.steps;
  const { step } = first;
  return {
    type: 'paused',
    testId: step.testId,
    agent: step.agent,
    repeat: step.repeat,
    target: step.target,
    titlePath: titlePath ?? [step.title],
    reason: step.kind === 'pause' ? 'pause' : 'step',
    attachId: step.attachId,
    steps: [waits(first), ...rest.map(waits)],
    keys: [...prompt.keys],
  };
}

type TestRun = Pick<RunEventOf<'paused'>, 'testId' | 'agent' | 'repeat' | 'target'>;

interface PauseEvents {
  show(prompt: StepPrompt | undefined): void;
  testEnded(test: TestRun): void;
  end(): void;
}

export function pauseEvents(
  emit: (fact: RunEventOf<'paused'> | RunEventOf<'resumed'>) => void,
  titlePathOf: (testId: string) => readonly string[] | undefined,
): PauseEvents {
  let paused: RunEventOf<'paused'> | undefined;
  let ended = false;
  const same = (test: TestRun): boolean =>
    paused !== undefined && paused.testId === test.testId && paused.agent === test.agent && paused.repeat === test.repeat && paused.target === test.target;
  const resume = (): void => {
    if (paused === undefined) return;
    const { testId, agent, repeat, target } = paused;
    paused = undefined;
    emit({ type: 'resumed', testId, agent, repeat, target });
  };
  return {
    show(prompt) {
      if (ended) return;
      const next = prompt === undefined ? undefined : pausedFact(prompt, titlePathOf(prompt.steps[0].step.testId));
      if (next === undefined || !same(next)) resume();
      if (next === undefined) return;
      paused = next;
      emit(next);
    },
    testEnded(test) {
      if (same(test)) resume();
    },
    end() {
      resume();
      ended = true;
    },
  };
}

/** What the runner hands its `hold` hook beside the step. */
export interface StepHoldContext {
  /** Expected position of the held step in the trace. A pause uses 0. */
  readonly number: number;
  /** The test title and target name after redaction. */
  readonly labels: Pick<HeldStep, 'title' | 'target'>;
  /** Aborts once the answer no longer matters: the step was abandoned, its attempt ended, or the run was interrupted. */
  readonly signal: AbortSignal;
  /** Attaches to a held test by its pause ID. */
  attach(id: string, gateway: SessionGateway, signal?: AbortSignal, sessionId?: string): Promise<HeldTestAttachment>;
  /**
   * Tells the reporters the test waits, as a `paused` event, and `resumed`
   * once passed `undefined`. Unless an interactive reporter shows it, a
   * prompt a keyboard answers is printed on stderr.
   */
  show(prompt: StepPrompt | undefined): void;
  /**
   * Reads the screen at the held step or pause. The result starts with the
   * location when available, then lists one line per node. The lines are
   * redacted and bounded like those on the trace page. Steps held together
   * share one read.
   *
   * It returns `undefined` if the screen can't be read, or if it's called
   * after the wait has ended.
   */
  readScreen(): Promise<string | undefined>;
  /** Reads the attempt's redacted app log lines, numbered as in the trace. The result is `undefined` after the wait has ended. */
  readLogs(): Promise<readonly string[] | undefined>;
}

export type HoldReads = Pick<StepHoldContext, 'readScreen' | 'readLogs'>;

/**
 * Decides when a held step runs or a paused test resumes: it resolves to run
 * the step or resume the test. To stop instead, interrupt the run; the
 * interrupt aborts `context.signal`. A rejection before a step stops the run
 * with that error, and a rejection at a pause fails the test there.
 */
export type BeforeStep = (step: HeldStep, context: StepHoldContext) => Promise<void>;

export interface AttemptHoldsOptions {
  readonly timeout: AttemptTimeout;
  readonly signal: AbortSignal;
  readonly ask: (step: StepHoldRequest, signal: AbortSignal) => Promise<void>;
  readonly onResume: () => void;
}

export class AttemptHolds {
  private pending = 0;

  constructor(private readonly options: AttemptHoldsOptions) {}

  readonly hold = async (step: StepHoldRequest, signal: AbortSignal): Promise<void> => {
    const cancel = AbortSignal.any([signal, this.options.signal]);
    if (cancel.aborted) throw abortError(cancel, cancelledError);
    if (this.pending === 0 && !this.options.timeout.stop()) return;
    this.pending += 1;
    try {
      await this.options.ask(step, cancel);
    } finally {
      this.pending -= 1;
      if (this.pending > 0) {this.options.timeout.refill();}
      else {
        this.options.timeout.start();
        this.options.onResume();
      }
    }
  };
}

export interface AttemptStepHolds extends Pick<AttemptHoldsOptions, 'timeout' | 'signal'> {
  readonly attempt: Pick<StepHold, 'target' | 'testId' | 'agent' | 'repeat' | 'title'>;
  readonly ask: (step: StepHold, signal: AbortSignal, readScreen: HoldReads['readScreen']) => Promise<void>;
  readonly readScreen: (signal: AbortSignal) => Promise<string | undefined>;
}

export function holdAttemptSteps(options: AttemptStepHolds): AttemptHolds {
  const { attempt, ask, readScreen } = options;
  let heldScreen: Promise<string | undefined> | undefined;
  return new AttemptHolds({
    timeout: options.timeout,
    signal: options.signal,
    ask: async (step, signal) => {
      await ask(
        { ...step, ...attempt },
        signal,
        () => {
          if (heldScreen === undefined) {
            const request = readScreen(signal).then((screen) => {
              if (screen === undefined && heldScreen === request) {
                heldScreen = undefined;
              }

              return screen;
            });
            heldScreen = request;
          }

          return heldScreen;
        },
      );
    },
    onResume: () => (heldScreen = undefined),
  });
}

export async function readHeldScreen(
  session: TargetSession,
  operation: EngineCall,
  options: TraceScreenOptions,
): Promise<string | undefined> {
  try {
    const screen = traceScreen(await session.observe(diagnosticCall(operation)), options);
    if (screen === undefined) return undefined;
    return [...(screen.location === undefined ? [] : [screen.location]), ...screen.lines.map((line) => line.text)].join('\n');
  } catch {
    return undefined;
  }
}
