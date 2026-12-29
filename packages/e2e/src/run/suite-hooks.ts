import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { classifyError, ConfigurationError, serializeError, TestTimeoutError } from '@e2e-dev/core/lib/internal/errors';
import { inSuiteHook, type RunningSuiteHook } from '../internal/test-timeout.ts';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { AttemptTimeout } from './attempt-timeout.ts';
import type { RunError } from './records.ts';
import { planSuiteHook } from '../collect/fixture-plan.ts';
import type { SuiteHook } from '../collect/registry.ts';
import { attemptlessBuiltIns, bindFixtures, type BuiltInReader, type WorkerFixturePool } from './fixture-pool.ts';
import { runHook, type SuiteHookRunner } from './realm.ts';

export interface SuiteHooksContext {
  readonly target: ResolvedTarget;
  readonly config: ResolvedConfig;
  readonly interruptSignal: AbortSignal;
  readonly services: Readonly<Record<string, unknown>>;
  readonly workerFixtures: WorkerFixturePool;
  readonly runErrors: RunError[];
}

function testFixtureRefused(label: string): (name: string) => Error {
  return (name) => new ConfigurationError('UNSUPPORTED_CAPABILITY', `"${name}" is a test fixture, which the ${label} cannot use`);
}

export class SuiteHooks implements SuiteHookRunner {
  constructor(private readonly context: SuiteHooksContext) {}

  async run(hook: SuiteHook, timeoutMs: number): Promise<void> {
    const { target, workerFixtures } = this.context;
    const plan = planSuiteHook(target, hook);
    const label = `${hook.kind} hook`;
    const running = hook.kind === 'beforeAll' ? { name: 'a beforeAll hook', settable: true } : { name: 'an afterAll hook', settable: false };
    await this.within(label, timeoutMs, running, async (builtIns, timeout) => {
      const bound = bindFixtures({ plan, builtIns, pool: workerFixtures });
      await bound.setUp(() => timeout.checkSetup());
      timeout.checkSetup();
      await bound.call(hook);
    });
  }

  async within(
    label: string,
    timeoutMs: number,
    running: { readonly name: string; readonly settable: boolean },
    body: (builtIns: BuiltInReader, timeout: AttemptTimeout) => Promise<void>,
  ): Promise<void> {
    const { target, config, interruptSignal, services } = this.context;
    const builtIns = attemptlessBuiltIns(target, services, testFixtureRefused(label));
    const hookAbort = new AbortController();
    const budget = new AttemptBudget(AbortSignal.any([interruptSignal, hookAbort.signal]), new Deadline(timeoutMs));
    const timeout = new AttemptTimeout(budget, timeoutMs, undefined);
    const retryMessages: string[] = [];
    const hook: RunningSuiteHook = {
      name: running.name,
      budget,
      assertionTimeout: config.assertionTimeout,
      toPass: config.toPass,
      pollIntervals: config.pollIntervals,
      recordSecondaryError: (error) => { retryMessages.push(error.message); },
      ...(running.settable ? { setTimeout: (update) => (timeout.set(update(timeout.timeoutMs)) ? 'set' : 'ended') } : {}),
    };
    try {
      await inSuiteHook(hook, () => runHook(label, () => body(builtIns, timeout), timeout, () => hookAbort.abort()));
    } catch (cause) {
      if (cause instanceof TestTimeoutError && hookAbort.signal.aborted) await new Promise<void>((resolve) => setImmediate(resolve));
      if (retryMessages.length === 0) throw cause;
      const error = classifyError(cause);
      error.message += `\n${retryMessages.join('\n')}`;
      throw error;
    }
  }

  async tearDownWorkerFixtures(report?: (error: RunError) => void | Promise<void>): Promise<void> {
    const { config, workerFixtures } = this.context;
    for (const teardown of workerFixtures.close()) {
      try {
        const label = `fixture "${teardown.name}" teardown`;
        await this.within(label, config.cleanupTimeout, { name: `a worker ${label}`, settable: false }, () => teardown.run());
      } catch (cause) {
        const error = { error: serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot }) };
        if (report !== undefined) await report(error);
        else this.context.runErrors.push(error);
      }
    }
  }
}
