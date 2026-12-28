import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { inspect } from 'node:util';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { StepRecorder, type StepCacheInfo } from '@e2e-dev/core/lib/run/steps';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { ConfigurationError, InfrastructureError, TestError, withCallerCause } from '@e2e-dev/core/lib/internal/errors';

const pass = async (): Promise<void> => undefined;

it('redacts recorded model metadata only in the step record', async () => {
  const redact = (text: string): string => text.replaceAll('fixture-value', '<secret:fixture>');
  const steps = new StepRecorder('attempt', { redact });
  const cache: StepCacheInfo = {
    mode: 'self-finalized', replayedActions: 2, totalActions: 2, entry: 'entry-key',
    recordedBy: { provider: 'fixture-value', model: 'model-fixture-value' },
  };
  await steps.run('agent', 'agent.act', 'replayed step', async () => steps.attachAgentDetails({ cache }));
  expect(steps.all()[0]?.cache).toEqual({ ...cache, recordedBy: { provider: '<secret:fixture>', model: 'model-<secret:fixture>' } });
  expect(cache.recordedBy).toEqual({ provider: 'fixture-value', model: 'model-fixture-value' });
});

it('redacts a guest step cache with the host ledger and drops attribution that no longer fits the report', async () => {
  const redact = (text: string): string => text.replaceAll('!', '<secret:fixture>');
  const steps = new StepRecorder('attempt', { redact });
  const cache: StepCacheInfo = {
    mode: 'self-finalized', replayedActions: 2, totalActions: 2, entry: 'entry-key',
    recordedBy: { provider: 'provider!', model: 'model!' },
  };
  const guest = steps.forContext('fixture-guest', {});
  await guest.run('agent', 'agent.act', 'guest step', async () => guest.attachAgentDetails({ cache }));
  expect(steps.all()[0]?.cache?.recordedBy).toEqual({ provider: 'provider<secret:fixture>', model: 'model<secret:fixture>' });
  expect(cache.recordedBy).toEqual({ provider: 'provider!', model: 'model!' });

  const longCache = { ...cache, recordedBy: { provider: 'provider', model: `${'m'.repeat(299)}!` } };
  await steps.run('agent', 'agent.act', 'own step', async () => steps.attachAgentDetails({ cache: longCache }));
  expect(steps.all()[1]?.cache).toEqual({ mode: 'self-finalized', replayedActions: 2, totalActions: 2, entry: 'entry-key' });
});

describe('StepRecorder.lastVerifiedStepIndex', () => {
  it('advances only to each passed verification step, whatever its kind', async () => {
    const steps = new StepRecorder('attempt');
    await steps.run('agent', 'agent.act', 'add an expense', pass);
    expect(steps.lastVerifiedStepIndex).toBe(-1);
    await steps.run('assertion', 'expect.toBeVisible', 'the new row', pass, { verifies: true });
    expect(steps.lastVerifiedStepIndex).toBe(1);
    await steps.run('agent', 'agent.act', 'approve it', pass);
    await steps.run('agent', 'agent.assert', 'the row reads approved', pass, { verifies: true });
    expect(steps.lastVerifiedStepIndex).toBe(3);
    await steps.run('locator', 'locator.waitFor', 'toast → visible', pass, { verifies: true });
    expect(steps.lastVerifiedStepIndex).toBe(4);
    await expect(steps.run('assertion', 'expect.toHaveText', 'the row', () => Promise.reject(new Error('mismatch')), { verifies: true })).rejects.toThrow('mismatch');
    expect(steps.lastVerifiedStepIndex).toBe(4);
  });

  it('keeps counting step indexes when it retains only the newest steps', async () => {
    const steps = new StepRecorder('attempt');
    steps.limitHistory(2);
    for (let index = 0; index < 5; index += 1) await steps.run('locator', 'locator.textContent', `row ${index}`, pass);
    await steps.run('locator', 'locator.waitFor', 'toast → visible', pass, { verifies: true });
    expect(steps.all().map((step) => step.index)).toEqual([4, 5]);
    expect(steps.lastVerifiedStepIndex).toBe(5);
  });

  it('throws a failed step\'s error classified, redacted, and without its cause when asked to', async () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '[SECRET]');
    const thrown = new Error('the page printed hunter2', { cause: new Error('driver saw hunter2') });
    const steps = new StepRecorder('attempt', { redact, redactThrown: true });
    const caught = await steps.run('app', 'app.open', '/', () => Promise.reject(thrown)).then(() => undefined, (cause: Error) => cause);
    expect(caught).toMatchObject({ code: 'ERROR', name: 'TestError', message: expect.stringContaining('the page printed [SECRET]') });
    expect(caught).not.toHaveProperty('cause');
    expect(`${caught?.message} ${caught?.stack}`).not.toContain('hunter2');
    expect(thrown.message).toContain('hunter2');
  });

  it('omits private request causes from the step record and the redacted error copy', async () => {
    const reason = new Error('the caller stopped at hunter2');
    const thrown = withCallerCause(new TestError('ACTION_FAILED', 'GET /x printed hunter2'), reason);
    const steps = new StepRecorder('attempt', { redact: text => text.replaceAll('hunter2', '[SECRET]'), redactThrown: true });
    const caught = await steps.run('resource', 'request.get', 'GET /x', () => Promise.reject(thrown)).then(() => undefined, (cause: Error) => cause);
    expect(caught).not.toBe(thrown);
    expect(caught).not.toHaveProperty('cause');
    expect(caught?.message).toBe('GET /x printed [SECRET]');
    expect(thrown.cause).toBe(reason);
    expect(reason.message).toBe('the caller stopped at hunter2');
    const recorded = JSON.stringify(steps.all());
    expect(recorded).toContain('GET /x printed [SECRET]');
    expect(recorded + (caught?.stack ?? '')).not.toContain('the caller stopped');
  });

  it.each([
    ['INVALID_CONFIG', ConfigurationError],
    ['ENGINE_FAILURE', InfrastructureError],
  ] as const)('replaces a custom error code containing a secret with %s', async (code, ErrorClass) => {
    const secret = 'private-driver-token';
    const redact = (text: string): string => text.replaceAll(secret, '<secret:TOKEN>');
    const steps = new StepRecorder('attempt', { redact, redactThrown: true });
    const thrown = new ErrorClass(`DRIVER_${secret}`, `driver saw ${secret}`);
    const caught = await steps.run('app', 'app.open', '/', () => Promise.reject(thrown)).catch((error: unknown) => error);
    expect(caught).toMatchObject({ code, message: 'driver saw <secret:TOKEN>' });
    expect(inspect(caught, { showHidden: true })).not.toContain(secret);
  });

  it('keeps no raw data from a thrown error that cannot be redacted in place', async () => {
    const secret = 'sk-fake-thrown-4d1c';
    const redact = (text: string): string => text.replaceAll(secret, '<secret:k>');
    const withProperty = Object.assign(new Error('request failed'), { response: { body: secret } });
    const withRecordCause = new Error('request failed', { cause: { token: secret } });
    const aggregate = new AggregateError([new Error(`inner ${secret}`), { token: secret }], 'two failures');
    const frozen = Object.freeze(new Error(`frozen ${secret}`));
    const frozenRunner = Object.freeze(Object.assign(new AgentError('ACTION_FAILED', `agent saw ${secret}`, { cause: { token: secret } }), { extra: secret }));
    for (const thrown of [withProperty, withRecordCause, aggregate, frozen, frozenRunner]) {
      const steps = new StepRecorder('attempt', { redact, redactThrown: true });
      const caught = await steps.run('app', 'app.open', '/', () => Promise.reject(thrown)).then(() => undefined, (cause: unknown) => cause);
      expect(caught).toBeInstanceOf(Error);
      expect(caught).toMatchObject({ code: expect.any(String), category: expect.any(String) });
      expect(caught).not.toHaveProperty('cause');
      expect(caught).not.toHaveProperty('errors');
      expect(Object.keys(caught as object)).not.toContain('response');
      expect(inspect(caught, { depth: 10, showHidden: true })).not.toContain(secret);
    }
  });

  it('keeps an agent error\'s class, code, and blocked flag but not its cause', async () => {
    const mine = new Error('the test stopped the run with hunter2');
    const redact = (text: string): string => text.replaceAll('hunter2', '[SECRET]');
    const steps = new StepRecorder('attempt', { redact, redactThrown: true });
    const thrown = new AgentError('ACTION_FAILED', 'hook failed: hunter2', { cause: mine, blocked: true });
    const caught = await steps.run('agent', 'agent.act', 'x', () => Promise.reject(thrown)).then(() => undefined, (cause: Error) => cause);
    expect(caught).toBeInstanceOf(AgentError);
    expect(caught).toMatchObject({ code: 'ACTION_FAILED', blocked: true, message: 'hook failed: [SECRET]', explanation: 'hook failed: [SECRET]' });
    expect(caught).not.toHaveProperty('cause');
  });

  it('rebuilds a failed model call, from this copy or another, as its own agent error with its text redacted and no cause', async () => {
    const redact = (text: string): string => text.replaceAll('sk-fake-step-7d2e', '<secret:k>');
    const foreign = Object.assign(new Error('provider said sk-fake-step-7d2e'), {
      code: 'MODEL_PROVIDER_FAILED', explanation: 'provider said sk-fake-step-7d2e', blocked: false,
      cause: { responseBody: 'sk-fake-step-7d2e' },
    });
    Object.defineProperty(foreign, Symbol.for('e2e.agent-error.v1'), { value: true });
    for (const thrown of [foreign, new AgentError('MODEL_PROVIDER_FAILED', 'provider said sk-fake-step-7d2e', { cause: { responseBody: 'sk-fake-step-7d2e' } })]) {
      for (const redactThrown of [false, true]) {
        const caught = await new StepRecorder('attempt', { redact, redactThrown }).run('agent', 'agent.act', 'x', () => Promise.reject(thrown)).then(() => undefined, (cause: unknown) => cause);
        expect(caught).toBeInstanceOf(AgentError);
        expect(caught).toMatchObject({ code: 'MODEL_PROVIDER_FAILED', message: 'provider said <secret:k>', explanation: 'provider said <secret:k>' });
        expect((caught as Error).cause).toBeUndefined();
      }
    }
  });

  it('keeps a stackless failed model call stackless, so no unredacted workspace path reaches the caller', async () => {
    const workspace = path.resolve(import.meta.dirname, '../../../..');
    const redact = (text: string): string => text.replaceAll(workspace, '<secret:workspace>');
    const own = (): Error => new AgentError('MODEL_PROVIDER_FAILED', 'the provider went away');
    const foreign = (): Error => {
      const error = Object.assign(new Error('the provider went away'), { code: 'MODEL_PROVIDER_FAILED', explanation: 'the provider went away', blocked: false });
      Object.defineProperty(error, Symbol.for('e2e.agent-error.v1'), { value: true });
      return error;
    };
    for (const make of [own, foreign]) {
      for (const redactThrown of [false, true]) {
        const stackless = make();
        delete stackless.stack;
        const caught = await new StepRecorder('attempt', { redact, redactThrown }).run('agent', 'agent.act', 'x', () => Promise.reject(stackless)).catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(AgentError);
        expect(caught).toMatchObject({ code: 'MODEL_PROVIDER_FAILED', message: 'the provider went away' });
        expect((caught as Error).stack).toBeUndefined();
        expect(inspect(caught, { depth: 10, showHidden: true })).not.toContain(workspace);
      }
    }
  });

  it('redacts the stack of a failed model call that its phase deadline cut', async () => {
    const workspace = path.resolve(import.meta.dirname, '../../../..');
    const redact = (text: string): string => text.replaceAll(workspace, '<secret:workspace>');
    for (const stackless of [false, true]) {
      const steps = new StepRecorder('attempt', { redact, redactThrown: true });
      steps.timedBy({ timeOutIfDue: () => true });
      const thrown = new AgentError('MODEL_PROVIDER_FAILED', 'the provider went away', { cause: { responseBody: workspace } });
      if (stackless) delete thrown.stack;
      const caught = await steps.run('agent', 'agent.act', 'x', () => Promise.reject(thrown)).catch((error: unknown) => error);
      expect(caught).toMatchObject({ code: 'CANCELLED', category: 'infrastructure' });
      expect(inspect(caught, { depth: 10, showHidden: true })).not.toContain(workspace);
      expect(caught).not.toHaveProperty('cause');
    }
  });

  it('redacts an agent error\'s screenshot path', async () => {
    const secret = 'sk-fake-screenshot-61b0';
    const redact = (text: string): string => text.replaceAll(secret, '<secret:k>');
    const screenshot = `/artifacts/${secret}/failure.png`;
    const cases = [
      { code: 'MODEL_PROVIDER_FAILED', redactThrown: false },
      { code: 'MODEL_PROVIDER_FAILED', redactThrown: true },
      { code: 'ACTION_FAILED', redactThrown: true },
    ] as const;
    for (const { code, redactThrown } of cases) {
      const thrown = new AgentError(code, 'the step failed', { screenshot });
      const caught = await new StepRecorder('attempt', { redact, redactThrown }).run('agent', 'agent.act', 'x', () => Promise.reject(thrown)).catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(AgentError);
      expect(caught).toMatchObject({ code, screenshot: '/artifacts/<secret:k>/failure.png' });
    }
  });

  it.each(['CONTEXT_OVERFLOW', 'MODEL_OUTPUT_INVALID'] as const)('drops the raw cause from %s', async (code) => {
    const key = 'sk-fake-model-error-29c8';
    const redact = (text: string): string => text.replaceAll(key, '<secret:k>');
    for (const redactThrown of [false, true]) {
      const steps = new StepRecorder('attempt', { redact, redactThrown });
      const thrown = new AgentError(code, `provider said ${key}`, { cause: { responseBody: key } });
      const caught = await steps.run('agent', 'agent.act', 'x', () => Promise.reject(thrown)).catch((error: unknown) => error);
      expect(caught).toMatchObject({ code, message: 'provider said <secret:k>' });
      expect(caught).not.toHaveProperty('cause');
    }
  });

  it('sanitizes a provider error after the caller leaves the step running', async () => {
    const key = 'sk-fake-late-model-4775';
    const redact = (text: string): string => text.replaceAll(key, '<secret:k>');
    const steps = new StepRecorder('attempt', { redact });
    const gate = deferred();
    const work = steps.run('agent', 'agent.act', 'x', async () => {
      await gate.promise;
      throw new AgentError('MODEL_PROVIDER_FAILED', `provider said ${key}`, { cause: { responseBody: key } });
    });
    expect(steps.abandonRunning()?.code).toBe('STEP_NOT_AWAITED');
    gate.resolve();
    const caught = await work.catch((error: unknown) => error);
    expect(caught).toMatchObject({ code: 'MODEL_PROVIDER_FAILED', message: 'provider said <secret:k>' });
    expect(caught).not.toHaveProperty('cause');
    expect(steps.all()[0]?.error?.code).toBe('STEP_NOT_AWAITED');
  });

});

describe('async step ownership', () => {
  it('attributes overlapping siblings and nested work to their own scopes', async () => {
    const steps = new StepRecorder('attempt');
    const firstGate = deferred();
    const secondGate = deferred();
    const first = steps.run('resource', 'first', '', async () => {
      await firstGate.promise;
      steps.attachArtifact('first');
    });
    const second = steps.run('resource', 'second', '', async () => {
      await secondGate.promise;
      expect(steps.currentStepId).toBe('attempt:1');
      await steps.run('resource', 'nested', '', async () => { steps.attachArtifact('nested'); });
      steps.attachArtifact('second');
    });
    firstGate.resolve();
    await first;
    expect(steps.currentStepId).toBeUndefined();
    secondGate.resolve();
    await second;
    expect(steps.currentStepId).toBeUndefined();
    expect(steps.all().map((step) => step.artifacts)).toEqual([['first'], ['second'], ['nested']]);
  });

  it('ignores late work inherited from a completed step instead of attaching it to a newer step', async () => {
    const steps = new StepRecorder('attempt');
    const lateGate = deferred();
    let late: Promise<void> | undefined;
    await steps.run('resource', 'finished', '', async () => {
      late = lateGate.promise.then(() => {
        steps.attachArtifact('late');
        steps.attachViewport({ width: 1, height: 1, scale: 1 });
        steps.recordEvent({ kind: 'engine', startedAt: '', durationMs: 0, status: 'passed' });
      });
    });
    await steps.run('resource', 'newer', '', async () => { lateGate.resolve(); await late; });
    for (const step of steps.all()) {
      expect(step.artifacts).toEqual([]);
      expect(step.events).toEqual([]);
      expect(step.viewport).toBeUndefined();
    }
  });

  it('keeps each recorder\'s own step and test.step where two recorders nest', async () => {
    const outer = new StepRecorder('outer');
    const inner = new StepRecorder('inner');
    const gate = deferred();
    await outer.group('outer group', () => outer.run('resource', 'outer step', '', async () => {
      expect(inner.currentStepId).toBeUndefined();
      await inner.group('inner group', async () => {
        await Promise.all([
          inner.run('resource', 'left', '', async () => {
            await gate.promise;
            expect([outer.currentStepId, inner.currentStepId]).toEqual(['outer:1', 'inner:1']);
            outer.attachArtifact('for the outer step');
            inner.attachArtifact('for left');
          }),
          inner.run('resource', 'right', '', async () => {
            await outer.run('resource', 'outer nested', '', async () => {
              expect([outer.currentStepId, inner.currentStepId]).toEqual(['outer:2', 'inner:2']);
              await inner.run('resource', 'right nested', '', pass);
            });
            gate.resolve();
          }),
        ]);
        expect([outer.currentStepId, inner.currentStepId]).toEqual(['outer:1', undefined]);
      });
    }));
    const told = (steps: StepRecorder): unknown => steps.all().map((step) => [step.api, step.parent, step.artifacts]);
    expect(told(outer)).toEqual([['test.step', undefined, []], ['outer step', 0, ['for the outer step']], ['outer nested', 0, []]]);
    expect(told(inner)).toEqual([['test.step', undefined, []], ['left', 0, ['for left']], ['right', 0, []], ['right nested', 0, []]]);
  });

  it('keeps what a finished attempt left running out of the attempt running now', async () => {
    const finished = new StepRecorder('finished');
    const running = new StepRecorder('running');
    const gate = deferred();
    let late: Promise<void> | undefined;
    await finished.group('old group', () => finished.run('resource', 'old', '', async () => {
      late = gate.promise.then(async () => {
        expect([finished.currentStepId, running.currentStepId]).toEqual([undefined, undefined]);
        finished.attachArtifact('late');
        await finished.run('resource', 'late', '', async () => {
          expect([finished.currentStepId, running.currentStepId]).toEqual(['finished:2', undefined]);
        });
      });
    }));
    await running.group('new group', () => running.run('resource', 'new', '', async () => {
      gate.resolve();
      await late;
      expect(running.currentStepId).toBe('running:1');
      running.attachArtifact('new');
      finished.attachArtifact('cleanup');
    }));
    const told = (steps: StepRecorder): unknown => steps.all().map((step) => [step.api, step.parent, step.artifacts]);
    expect(told(finished)).toEqual([['test.step', undefined, []], ['old', 0, []], ['late', undefined, ['cleanup']]]);
    expect(told(running)).toEqual([['test.step', undefined, []], ['new', 0, ['new']]]);
  });

  it('keeps the step a test.step is called in current inside the test.step', async () => {
    const steps = new StepRecorder('attempt');
    await steps.run('resource', 'hook', '', () => steps.group('inside the hook', async () => {
      expect(steps.currentStepId).toBe('attempt:0');
    }));
  });

  it('is not kept in memory by what its step left pending', async () => {
    const left: unknown[] = [];
    const leave = async (): Promise<void> => {
      const pending = new Promise(pass);
      void pending.then(pass);
      left.push(pending);
    };
    const attempt = (): [WeakRef<StepRecorder>, Promise<void>] => {
      const steps = new StepRecorder('finished');
      return [new WeakRef(steps), steps.run('resource', 'step', '', leave)];
    };
    const [recorder, ended] = attempt();
    await ended;
    await new Promise((resolve) => setTimeout(resolve, 0));
    setFlagsFromString('--expose-gc');
    (runInNewContext('gc') as () => void)();
    expect(left).toHaveLength(1);
    expect(recorder.deref()).toBeUndefined();
  });

  it('enters no async-local store of its own, which Node 22 would copy into every promise from then on', async () => {
    const run = vi.spyOn(AsyncLocalStorage.prototype, 'run');
    try {
      const attempt = (id: string): Promise<void> => {
        const steps = new StepRecorder(id);
        return steps.group('group', () => steps.run('resource', 'step', '', pass));
      };
      await attempt('first');
      const stores = new Set(run.mock.contexts).size;
      await attempt('second');
      await attempt('third');
      expect(new Set(run.mock.contexts).size).toBe(stores);
    } finally {
      run.mockRestore();
    }
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
