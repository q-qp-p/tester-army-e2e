import { isModelUnreachable } from '@e2e-dev/core/lib/agent/error';
import type { AttemptGuestSessions } from './guests.ts';
import { ContextRecordings } from './context-recordings.ts';
import { inLoadOf } from '../collect/collect-file.ts';
import { collect, type CollectedFile } from '../collect/collect.ts';
import type { TestIdentity } from './records.ts';
import { consumedSessions, select, type TestTargetPair } from '../collect/select.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import type { EngineCall } from '@e2e-dev/core/lib/engine/surface';
import { publishAttempt } from '../expect/attempt.ts';
import { PollScope, runInPollScope } from '../expect/poll-scope.ts';
import { SoftFailures } from '../expect/soft.ts';
import { preloadVitestExpectIfNeeded } from '../expect/vitest-expect.ts';
import { preloadAgentIfNeeded } from '@e2e-dev/core/lib/run/client';
import {
  classifyError, ConfigurationError, E2EError, InfrastructureError, serializeError, TestError, TestTimeoutError, type ErrorPhase, type SerializedError,
} from '@e2e-dev/core/lib/internal/errors';
import { lateExpectedFailureError, type ExpectedFailureInfo } from '../internal/expected-failure.ts';
import { attemptStep, isRuntimeSkip, recordTeardownThrow, type CaughtRuntimeSkip } from '../internal/skip.ts';
import { settleExpectedFailure } from './expected-failure.ts';
import { Deadline, withAbort, withTimeout } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { AttemptTimeout } from './attempt-timeout.ts';
import { failsOnAppError, requireAppErrors, uncaughtAppErrorFailure } from './app-errors.ts';
import { classifyAttemptStatus, createTestScopes } from './execute.ts';
import { planAttemptFixtures, type AttemptCleanup, type TestAttemptFixtures } from './fixture-pool.ts';
import { captureFailureEvidence } from './failure-evidence.ts';
import type { AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import type { EngineHost } from '@e2e-dev/core/lib/run/engine-host';
import { storedRecordingsFor } from '@e2e-dev/core/lib/cache/rekeyed';
import { replayIdentity } from '@e2e-dev/core/lib/run/sessions';
import { createFixtures } from './fixtures.ts';
import { testArtifacts, WrittenScreenshots } from './screenshots.ts';
import type { ServicesForTarget } from './services.ts';
import { createLaunch } from './test-launch.ts';
import { findRegistered, runHook, type Realm } from './realm.ts';
import type { FailureEvidence, RunError } from './records.ts';
import { sessionLedger } from '@e2e-dev/core/lib/run/secrecy';
import { isOwnStep, type StepRecord } from '@e2e-dev/core/lib/run/steps';

function oneAtATime(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (work) => {
    const turn = tail.then(work, work);
    tail = turn.catch(() => undefined);
    return turn;
  };
}

const takeTurn = oneAtATime();
const collectAlone = oneAtATime();

export interface StandaloneTest {
  readonly pair: TestTargetPair;
  readonly file: CollectedFile;
}

const MAX_LISTED_TESTS = 10;

export async function selectStandaloneTest(
  config: ResolvedConfig,
  target: ResolvedTarget,
  positional: string,
  graph: string | undefined,
): Promise<StandaloneTest> {
  const collection = await collectAlone(() => collect(config, [positional], graph));
  const { pairs } = select(collection, config, { targetIds: [target.name] }, { noTestsHint: 'name a test file the config finds, alone when it holds one test, or with :line on the line its test( call is on, not a line inside the test' });
  const runnable = pairs.filter((pair) => pair.disposition === 'run' && pair.test.kind === 'test' && pair.test.selected);
  const tests = [...new Map(runnable.map((pair) => [pair.test.id, pair.test])).values()];
  if (tests.length > 1) {
    const listed = tests.slice(0, MAX_LISTED_TESTS).map((test) => `${testLocation(test)} "${test.titlePath.join(' › ')}"`);
    const rest = tests.length - listed.length;
    throw new ConfigurationError(
      'TEST_AMBIGUOUS',
      `"${positional}" selects ${tests.length} tests on target "${target.name}", and a session runs one; name it as file:line: ${listed.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}`,
    );
  }
  const [pair, ...otherAgents] = runnable;
  if (pair === undefined) throw new ConfigurationError('NO_TESTS', `"${positional}" selects no test on target "${target.name}"`);
  const named = `test "${pair.test.titlePath.join(' › ')}" (${testLocation(pair.test)})`;
  if (pair.test.serialId !== undefined) {
    throw unsupported(`${named} is in a serial group, whose tests run in order on one shared attempt; a session runs a test alone, so run the group with npx e2e run`);
  }
  const [saved] = consumedSessions(pair.options);
  if (saved !== undefined) {
    throw unsupported(`${named} starts from session "${saved}", which a setup test saves first; a session does not run setup tests yet, so run it with npx e2e run`);
  }
  if (otherAgents.length > 0) {
    const agents = [pair, ...otherAgents].map((each) => `"${each.agent}"`).join(', ');
    throw unsupported(`${named} runs as agents ${agents}; a session runs one, so run it with npx e2e run`);
  }
  const file = collection.files.find((candidate) => candidate.file === pair.test.file)!;
  return { pair, file };
}

export function testLocation(test: Pick<TestIdentity, 'file' | 'source'>): string {
  return test.source === undefined ? test.file : `${test.file}:${test.source.line}`;
}

function unsupported(message: string): ConfigurationError {
  return new ConfigurationError('SESSION_TEST_UNSUPPORTED', message);
}

export interface StandaloneTestOutcome {
  readonly status: 'passed' | 'failed' | 'timed-out' | 'skipped' | 'interrupted';
  readonly error?: SerializedError | undefined;
  readonly secondaryErrors: readonly SerializedError[];
  readonly skipReason?: string | undefined;
  readonly expectedFailure?: ExpectedFailureInfo | undefined;
  readonly failure?: FailureEvidence | undefined;
  readonly durationMs: number;
  readonly steps: readonly StepRecord[];
}

export interface StandaloneTestRun {
  run(): Promise<StandaloneTestOutcome>;
  teardown(): Promise<readonly SerializedError[]>;
}

type RunPhase = 'beforeAll' | 'beforeEach' | 'body';

interface Started {
  readonly realm: Realm;
  readonly teardowns: readonly AttemptCleanup[];
  readonly skipped: boolean;
}

let strayInTurn: ((cause: unknown) => void) | undefined;
const liveRuns: { readonly late: (cause: unknown) => void }[] = [];
let lastTest: string | undefined;

export function claimStrayRejection(cause: unknown, warn: (message: string) => void): boolean {
  if (strayInTurn !== undefined) {
    strayInTurn(cause);
    return true;
  }
  const newest = liveRuns.at(-1);
  if (newest !== undefined) {
    newest.late(cause);
    return true;
  }
  if (lastTest === undefined) return false;
  warn(`a promise rejected after its session closed, most likely left by test "${lastTest}": ${classifyError(cause).message}`);
  return true;
}

export function createStandaloneTestRun(env: AutomationSession, test: StandaloneTest, hosting: {
  readonly config: ResolvedConfig;
  readonly target: ResolvedTarget;
  readonly engine: EngineHost;
  readonly servicesForTarget: ServicesForTarget;
  readonly headed: boolean;
  readonly guests: AttemptGuestSessions;
  onLaunchCleanup(error: SerializedError): void;
  notice(message: string): void;
}): StandaloneTestRun {
  const { config, target, guests } = hosting;
  const { steps, attemptId } = env;
  requireAppErrors(test.pair, target, env.session);
  const budget = new AttemptBudget(env.signal, new Deadline(test.pair.options.timeout));
  const recordings = config.cache.mode === 'off' ? undefined : new ContextRecordings({
    cache: config.cache, projectRoot: config.projectRoot, projectId: config.projectId, testId: test.pair.test.id,
    target: replayIdentity(target), recordings: storedRecordingsFor(config.cache),
  });
  const cache = recordings?.cache();
  const environment = {
    ...env.environment,
    attempt: { ...env.environment.attempt, titlePath: test.pair.test.titlePath },
    budget, agentContext: test.pair.options.agentContext,
    ...(cache === undefined ? {} : { cache }),
    artifacts: testArtifacts(config, test.pair, new WrittenScreenshots(env.artifacts.dir), env.artifacts),
  };
  const { fixtures: builtIns } = createFixtures({ ...environment, launch: createLaunch(environment, { ...hosting, recordings, failOnAppError: failsOnAppError(test.pair, target) }) });
  const runErrors: RunError[] = [];
  const { realms, workerFixtures, suiteHooks } = createTestScopes({
    config, target, services: env.client.services, interruptSignal: env.signal, runErrors,
  });
  let ran: Promise<Started | undefined> | undefined;
  let begun = false;
  let tearingDown: Promise<readonly SerializedError[]> | undefined;
  let appErrorsAtClose = false;
  const serialize = (cause: unknown, phase: ErrorPhase, stepSource = steps.sourceOf(cause)): SerializedError =>
    serializeError(classifyError(cause), { phase, projectRoot: config.projectRoot, redact: env.redact, stepSource });
  const lateErrors: SerializedError[] = [];
  const self = {
    late: (cause: unknown): void => {
      const error = new TestError(
        'UNHANDLED_REJECTION',
        `a promise rejected after the test's body ended, most likely left by "${test.pair.test.titlePath.join(' › ')}": ${classifyError(cause).message}`,
        { cause },
      );
      lateErrors.push(serialize(error, 'body'));
    },
  };
  const operation = (signal: AbortSignal, timeoutMs: number): EngineCall => ({ signal, timeoutMs, origin: 'test' });

  const execute = async (): Promise<{ started: Started; outcome: StandaloneTestOutcome }> => {
    await Promise.all([preloadVitestExpectIfNeeded(), preloadAgentIfNeeded()]);
    const startedMs = Date.now();
    const { pair } = test;
    const realm = realms.adopt(test.file.registration, test.file);
    const registered = findRegistered(realm, pair.test)!;
    const secondaryErrors: SerializedError[] = [];
    let failure: E2EError | undefined;
    let failurePhase: RunPhase = 'beforeAll';
    let failureSource: SerializedError['source'];
    let skipped: CaughtRuntimeSkip | undefined;
    let expectedFailure = pair.options.expectedFailure;
    let timedOut = false;
    const soft = new SoftFailures(steps);
    let lastVerifiedAtFailure = -1;
    let implicatesUnconfirmed = false;
    const fail = (cause: unknown, phase: RunPhase): void => {
      const classified = classifyError(cause);
      const stepSource = steps.sourceOf(cause);
      if (!isModelUnreachable(classified)) implicatesUnconfirmed = true;
      if (failure !== undefined) {
        secondaryErrors.push(serialize(classified, phase, stepSource));
        return;
      }
      lastVerifiedAtFailure = steps.lastVerifiedStepIndex;
      failure = classified;
      failurePhase = phase;
      failureSource = stepSource;
    };
    let phase: RunPhase = 'beforeAll';
    let stepsRan: number | undefined;
    let cutBody: ((cause: unknown) => void) | undefined;
    strayInTurn = (cause) => (cutBody === undefined ? fail(cause, phase) : cutBody(cause));

    const hookFailure = await realms.enterScopes(realm, registered);
    let fixtures: TestAttemptFixtures | undefined;
    if (hookFailure !== undefined) {
      fail(new E2EError('test', hookFailure.code, hookFailure.message), 'beforeAll');
    } else {
      const bodyAbort = budget.enter(env.signal, pair.options.timeout);
      const timeout = new AttemptTimeout(budget, pair.options.timeout, steps);
      const attemptFixtures = planAttemptFixtures(target, registered, {
        beforeEach: realms.hooksFor(realm, registered, 'beforeEach'),
        afterEach: realms.hooksFor(realm, registered, 'afterEach'),
      }).open({ builtIns, pool: workerFixtures, signal: budget.signal });
      fixtures = attemptFixtures;
      const polls = new PollScope('the test body');
      const publication = new AbortController();
      publishAttempt(
        {
          attemptId,
          testKind: 'test',
          assertionTimeout: config.assertionTimeout,
          toPass: config.toPass,
          pollIntervals: config.pollIntervals,
          recordSecondaryError: (error) => { secondaryErrors.push(serialize(error, phase)); },
          step: attemptStep(steps, budget),
          budget,
          soft,
          expectFailure: (reason) => (expectedFailure ??= reason),
          setTimeout: (update) => {
            if (phase !== 'beforeEach' && phase !== 'body') return 'teardown';
            return timeout.set(update(timeout.timeoutMs)) ? 'set' : 'ended';
          },
        },
        publication.signal,
      );
      const sessionOwner = steps.owner;
      try {
        let bodyOver = false;
        const enter = (next: RunPhase, owner: string): void => {
          timeout.checkSetup();
          phase = next;
          steps.phase = next === 'beforeEach' ? 'beforeEach' : undefined;
          steps.owner = owner;
        };
        const abandonNotAwaited = async (): Promise<E2EError[]> => {
          if (bodyOver) return [];
          const pollsNotAwaited = polls.close();
          const stepsNotAwaited = steps.abandonRunning();
          const guestsAbandoned = guests.abandonRunning();
          if (stepsNotAwaited !== undefined) {
            bodyAbort.abort();
            await withTimeout(steps.settleAbandoned(), config.cleanupTimeout, () => new Error('abandoned steps did not settle')).catch(() => undefined);
          }
          return [stepsNotAwaited, ...(await guestsAbandoned), pollsNotAwaited].filter((error) => error !== undefined);
        };
        const mainWork = async (): Promise<void> => {
          try {
            await attemptFixtures.run(enter, budget.signal);
          } catch (cause) {
            const notAwaited = await abandonNotAwaited();
            if (isRuntimeSkip(cause)) throw cause;
            for (const secondary of [...notAwaited, soft.close(env.redact)]) if (secondary !== undefined) secondaryErrors.push(serialize(secondary, 'body'));
            throw cause;
          }
          const [notAwaited, ...moreNotAwaited] = await abandonNotAwaited();
          for (const secondary of moreNotAwaited) secondaryErrors.push(serialize(secondary, 'body'));
          if (notAwaited !== undefined) throw notAwaited;
          const softFailure = soft.close(env.redact);
          if (softFailure !== undefined) throw softFailure;
        };
        const work = runInPollScope(polls, mainWork);
        const body = Promise.race([
          work,
          new Promise<never>((_, reject) => {
            cutBody = (cause) => {
              bodyAbort.abort();
              reject(cause);
            };
          }),
        ]);
        try {
          await timeout.race(body, () => {
            timedOut = true;
            bodyAbort.abort();
            return new TestTimeoutError(`test timed out after ${timeout.timeoutMs} ms in phase ${phase}`);
          });
        } catch (cause) {
          polls.close();
          if (isRuntimeSkip(cause)) skipped = cause;
          else fail(cause, phase);
        } finally {
          cutBody = undefined;
          bodyOver = true;
          stepsRan = steps.all().length;
        }
        await withTimeout(work, config.cleanupTimeout, () => new Error('the test body did not stop')).catch(() => undefined);
        await polls.settle();
        await guests.quiesce();
        await new Promise<void>((resolve) => setImmediate(resolve));
        const lateSoft = soft.close(env.redact);
        if (lateSoft !== undefined) fail(lateSoft, 'body');
        for (const cause of await guests.settlePhase(env.settle())) fail(cause, 'body');
        if (failure === undefined && skipped === undefined && !env.signal.aborted && failsOnAppError(pair, target)) {
          const appErrors = uncaughtAppErrorFailure([steps.appLogs, ...guests.appLogStores()]);
          if (appErrors === undefined) appErrorsAtClose = true;
          else fail(appErrors, 'body');
        }
      } finally {
        steps.phase = undefined;
        steps.owner = sessionOwner;
        publication.abort();
      }
    }

    const interrupted = env.signal.aborted;
    const completedStatus = skipped === undefined ? 'passed' : 'skipped';
    const status = failure === undefined ? completedStatus : classifyAttemptStatus(failure, timedOut, interrupted);
    strayInTurn = (cause) => secondaryErrors.push(serialize(cause, 'body'));
    let evidence: FailureEvidence | undefined;
    if (failure !== undefined && !interrupted) {
      evidence = await captureFailureEvidence({
        session: env.session,
        error: failure,
        ownStep: isOwnStep(steps.all().findLast((step) => step.status !== 'passed') ?? {}),
        ledger: sessionLedger(env.session, config.allSecrets),
        config,
        artifacts: env.artifacts,
        operation,
        interrupt: env.signal,
      }).catch(() => undefined);
    }
    budget.end();
    const verdict: { status: StandaloneTestOutcome['status']; error?: SerializedError; skip?: string; secondaryErrors: SerializedError[]; expectedFailure?: ExpectedFailureInfo } = {
      status,
      ...(failure === undefined ? {} : { error: serialize(failure, failurePhase, failureSource) }),
      ...(skipped === undefined ? {} : { skip: skipped.reason }),
      secondaryErrors,
    };
    settleExpectedFailure(verdict, expectedFailure, { serialize: (error) => serialize(error, 'body'), redact: env.redact });
    if (recordings !== undefined) {
      await recordings.settle({
        status: verdict.status,
        failed: failure !== undefined,
        lastVerifiedStepIndex: steps.lastVerifiedStepIndex,
        lastVerifiedAtFailure,
        implicatesUnconfirmed,
        survived: soft.survived,
      });
    }
    const outcome: StandaloneTestOutcome = {
      status: verdict.status,
      ...(verdict.error === undefined ? {} : { error: verdict.error }),
      ...(verdict.expectedFailure === undefined ? {} : { expectedFailure: verdict.expectedFailure }),
      secondaryErrors,
      ...(skipped === undefined ? {} : { skipReason: skipped.reason }),
      ...(evidence === undefined ? {} : { failure: evidence }),
      durationMs: Date.now() - startedMs,
      steps: steps.all().slice(0, stepsRan),
    };
    if (env.signal.aborted) {
      const unread = outcome.error === undefined ? secondaryErrors : [outcome.error, ...secondaryErrors];
      lateErrors.push(...unread.filter((error) => error.code !== 'CANCELLED'));
    }
    return { started: { realm, teardowns: fixtures?.cleanup() ?? [], skipped: outcome.status === 'skipped' }, outcome };
  };

  const run = (): Promise<StandaloneTestOutcome> => {
    const executed = takeTurn(async () => {
      if (tearingDown !== undefined || env.signal.aborted) throw new InfrastructureError('CANCELLED', 'the session ended before its test ran');
      begun = true;
      lastTest = test.pair.test.titlePath.join(' › ');
      try {
        const result = await inLoadOf(test.file.registration, execute);
        liveRuns.push(self);
        return result;
      } finally {
        strayInTurn = undefined;
      }
    });
    ran = executed.then((result) => result.started, () => undefined);
    return withAbort(executed.then((result) => result.outcome), env.signal, () => new InfrastructureError('CANCELLED', 'the session was cancelled while its test ran'));
  };

  const tearDownTest = async (): Promise<readonly SerializedError[]> => {
    if (!begun) return [];
    const started = await ran;
    if (started === undefined) return lateErrors;
    return takeTurn(async () => {
      const errors: SerializedError[] = [];
      const retryErrors: SerializedError[] = [];
      strayInTurn = (cause) => errors.push(serialize(cause, 'afterEach'));
      const soft = new SoftFailures();
      soft.close(env.redact);
      const publication = new AbortController();
      try {
        publishAttempt({
          attemptId, testKind: 'test', assertionTimeout: config.assertionTimeout, toPass: config.toPass,
          pollIntervals: config.pollIntervals, budget, soft, setTimeout: () => 'teardown',
          expectFailure: () => { throw lateExpectedFailureError(); },
          step: attemptStep(steps, budget),
          recordSecondaryError: (error) => { retryErrors.push(serialize(error, 'afterEach')); },
        }, publication.signal);
        steps.phase = 'afterEach';
        for (const hook of started.teardowns) {
          const hookAbort = budget.enter(env.signal, config.cleanupTimeout);
          try {
            await runHook(hook.label, hook.run, new AttemptTimeout(budget, config.cleanupTimeout, steps), () => hookAbort.abort());
          } catch (cause) {
            recordTeardownThrow(cause, started.skipped && errors.length === 0, (late) => errors.push(serialize(late, 'afterEach')));
          }
        }
        for (const cause of await guests.settlePhase(env.settle())) errors.push(serialize(cause, 'afterEach'));
        if (appErrorsAtClose) {
          await guests.closeAll();
          const appErrors = uncaughtAppErrorFailure([steps.appLogs, ...guests.appLogStores()]);
          if (appErrors !== undefined) errors.push(serialize(appErrors, 'afterEach'));
        }
        publication.abort();
        await realms.leave(started.realm).catch((cause: unknown) => errors.push(serialize(cause, 'afterAll')));
      } finally {
        budget.end();
        steps.phase = undefined;
        publication.abort();
        strayInTurn = undefined;
        const live = liveRuns.indexOf(self);
        if (live !== -1) liveRuns.splice(live, 1);
      }
      return [...lateErrors, ...errors, ...retryErrors];
    }).catch((cause: unknown) => [...lateErrors, serialize(cause, 'cleanup')]);
  };

  const teardown = (): Promise<readonly SerializedError[]> => {
    tearingDown ??= (async () => {
      const errors = await tearDownTest();
      await suiteHooks.tearDownWorkerFixtures();
      return [...errors, ...runErrors.map(({ error }) => error).filter((error) => error.phase !== 'beforeAll')];
    })();
    return tearingDown;
  };

  return { run, teardown };
}
