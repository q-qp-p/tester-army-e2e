import { describe, expect, it, vi } from 'vitest';
import {
  EngineError,
  type EngineErrorCode,
  type TargetSession,
  type LocatorExpression,
  type NodeRef,
  type SemanticNode,
  type EngineCall,
  type SessionCall,
} from '@e2e-dev/core/lib/engine/surface';
import { LocatorEngine, translateLocatorError } from '@e2e-dev/core/lib/locator/engine';
import { E2EError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline, sleep, withTimeout } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { defineEngine, LOCATOR_ACTION_KINDS, resolveExpression } from '@e2e-dev/core/lib/engine/index';
import { describeExpression, filterExpression, indexExpression, roleQuery, testIdQuery, textQuery } from '@e2e-dev/core/lib/locator/expression';
import { openEngineSession } from '../helpers/engine-session.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { screenOver } from '../helpers/screen-over.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { useFakeTime } from '../helpers/fake-time.ts';

useFakeTime();

const REF: NodeRef = { id: 'node-1', revision: 'rev-1' };
const NODE: SemanticNode = { ref: REF, role: 'button', name: 'Submit' };
const EXPRESSION: LocatorExpression = {
  kind: 'query',
  query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } },
};

function slowResolve(ms: number, refs: readonly NodeRef[]): () => Promise<readonly NodeRef[]> {
  return async () => {
    await sleep(ms);
    return refs;
  };
}

interface ScreenScript {
  resolve?: Array<(() => readonly NodeRef[] | Promise<readonly NodeRef[]>) | 'stale' | 'frame' | 'failure' | 'foreign-stale'>;
  nodes?: Array<() => SemanticNode>;
  perform?: Array<(() => void) | 'stale' | 'committed' | 'not-actionable' | 'foreign-stale'>;
  measure?: Array<'stale' | 'stale-final' | 'foreign-stale'>;
}

function foreignStale(retryable: boolean): Error {
  const error = new Error('stale');
  error.name = 'EngineError';
  Object.assign(error, { code: 'NODE_STALE', retryable });
  return error;
}

function withinBudget<T>(operation: EngineCall, call: () => T | Promise<T>): Promise<T> {
  return withTimeout(Promise.resolve().then(call), operation.timeoutMs, () => new EngineError('OPERATION_TIMEOUT', 'operation timed out', { retryable: false }));
}

function makeEngine(script: ScreenScript, options: { actionTimeout?: number; budget?: AttemptBudget } = {}) {
  const calls = { resolve: 0, nodes: 0, perform: 0, measure: 0 };
  const origins: (string | undefined)[] = [];
  const performed: unknown[] = [];
  const resolveTimeouts: number[] = [];
  const next = <T>(steps: T[] | undefined, kind: keyof typeof calls): T | undefined => {
    const step = steps?.[calls[kind]];
    calls[kind] += 1;
    return step;
  };
  const nodeFor = (): SemanticNode => next(script.nodes, 'nodes')?.() ?? NODE;
  const session = {
      async locateNodes(_expression: LocatorExpression, operation: EngineCall) {
        resolveTimeouts.push(operation.timeoutMs);
        const step = next(script.resolve, 'resolve');
        if (step === undefined || typeof step === 'function') {
          const refs = await withinBudget(operation, () => step?.() ?? [REF]);
          return refs.map(nodeFor);
        }
        if (step === 'stale') throw new EngineError('NODE_STALE', 'stale', { retryable: true });
        if (step === 'foreign-stale') throw foreignStale(true);
        if (step === 'frame')
          throw new EngineError('FRAME_NOT_FOUND', 'frame missing', { retryable: true });
        throw new EngineError('ENGINE_FAILURE', 'engine died', { retryable: false });
      },
      async perform(_ref: unknown, action: unknown, operation: { origin?: string }) {
        origins.push(operation.origin);
        performed.push(action);
        const step = next(script.perform, 'perform');
        if (step === undefined || typeof step === 'function') return step?.();
        if (step === 'stale') throw new EngineError('NODE_STALE', 'stale', { retryable: true });
        if (step === 'foreign-stale') throw foreignStale(true);
        if (step === 'committed')
          throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'maybe committed', {
            retryable: false,
          });
        throw new EngineError('NOT_ACTIONABLE', 'covered by overlay', { retryable: false });
      },
      async performAt(point: unknown, action: unknown) {
        performed.push({ point, action });
      },
      actions: new Set(LOCATOR_ACTION_KINDS),
      pointerActions: new Set(['tap']),
      measuresViewport: true,
      async viewportIntersection() {
        const step = next(script.measure, 'measure');
        if (step === 'stale') throw new EngineError('NODE_STALE', 'stale', { retryable: true });
        if (step === 'stale-final') throw new EngineError('NODE_STALE', 'stale', { retryable: false });
        if (step === 'foreign-stale') throw foreignStale(true);
        return { intersects: true, ratio: 1 };
      },
  } as unknown as TargetSession;
  const engine = LocatorEngine.create({
    session,
    budget: options.budget ?? new AttemptBudget(new AbortController().signal, new Deadline(30_000)),
    runId: 'run-1',
    attemptId: 'attempt-1',
    actionTimeout: options.actionTimeout ?? 1_000,
    assertionTimeout: 1_000,
  });
  return { engine, calls, origins, resolveTimeouts, performed };
}

describe('readViewport', () => {
  it('reads a ref the engine reports stale, and retryable, at the measure as stale, not as gone', async () => {
    const { engine } = makeEngine({ measure: ['stale'] });
    const reads = engine.reads(engine.deadline(1_000));
    expect(await engine.readViewport(EXPRESSION, reads)).toEqual({ node: NODE, count: 1, stale: true });
    expect(await engine.readViewport(EXPRESSION, reads)).toEqual({
      node: NODE,
      count: 1,
      stale: false,
      intersection: { intersects: true, ratio: 1 },
    });
  });

  it('fails a measure the engine reports stale but not retryable, rather than sampling again', async () => {
    const { engine, calls } = makeEngine({ measure: ['stale-final'] });
    await expect(engine.readViewport(EXPRESSION, engine.reads(engine.deadline(1_000)))).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(calls.measure).toBe(1);
  });
});

describe('locator.blur', () => {
  it('honors the declared capability, dispatching when supported and failing before locate when not', async () => {
    const supportedPerform = vi.fn(async () => undefined);
    const { screen: supportedScreen } = await screenOver({
      actions: ['blur'],
      locate: vi.fn(async () => [NODE]),
      perform: supportedPerform,
      observe: () => snapshot([NODE]),
      timeoutMs: 1_000,
    });
    await supportedScreen.getByRole('button', 'Submit').blur();
    expect(supportedPerform).toHaveBeenCalledWith(expect.anything(), { kind: 'blur' }, expect.anything());

    const unsupportedLocate = vi.fn(async () => [NODE]);
    const unsupportedPerform = vi.fn(async () => undefined);
    const { screen: unsupportedScreen } = await screenOver({
      actions: ['tap'],
      locate: unsupportedLocate,
      perform: unsupportedPerform,
      observe: () => snapshot([NODE]),
      timeoutMs: 1_000,
    });
    await expect(unsupportedScreen.getByRole('button', 'Submit').blur()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(unsupportedLocate).not.toHaveBeenCalled();
    expect(unsupportedPerform).not.toHaveBeenCalled();
  });
});

describe('LocatorEngine read retry contract', () => {
  it('answers the node the resolve matched, with no second engine call to read it back', async () => {
    const { engine, calls } = makeEngine({});
    expect(await engine.read(EXPRESSION)).toEqual(NODE);
    expect(calls).toMatchObject({ resolve: 1, nodes: 1 });
  });

  it('polls zero matches until the node appears, then reads it', async () => {
    const { engine, calls } = makeEngine({ resolve: [() => [], () => [], () => [REF]] });
    expect(await engine.read(EXPRESSION)).toEqual(NODE);
    expect(calls).toMatchObject({ resolve: 3, nodes: 1 });
  });

  it('reads zero matches again at 20 and 50 ms, then every poll tick from the start', async () => {
    const { engine, resolveTimeouts } = makeEngine({ resolve: [() => [], () => [], () => [], () => [], () => [REF]] });
    await engine.resolveExactlyOne(EXPRESSION, engine.deadline());
    expect(resolveTimeouts).toEqual([1_000, 980, 950, 900, 800]);
  });

  it('polls zero matches until the exact deadline without oversleeping, then fails with LOCATOR_NOT_FOUND', async () => {
    const { engine, calls } = makeEngine(
      { resolve: Array.from({ length: 50 }, () => () => []) },
      { actionTimeout: 350 },
    );
    const started = Date.now();
    await expect(engine.read(EXPRESSION)).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - started).toBe(350);
    expect(calls.resolve).toBeGreaterThan(1);
    expect(calls.nodes).toBe(0);
  });
});

describe('LocatorEngine resolve retry contract', () => {
  it('reports a wait that ran out as no shorter than its timeout when the resolve starts after the deadline does', async () => {
    const { engine } = makeEngine({ resolve: Array.from({ length: 50 }, () => () => []) });
    const deadline = engine.deadline(101);
    vi.advanceTimersByTime(1);
    await expect(engine.resolveExactlyOne(EXPRESSION, deadline)).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      details: { waitedMs: 101 },
    });
  });

  it('retries retryable frame misses until the engine recovers', async () => {
    const { engine, calls } = makeEngine({ resolve: ['frame', 'stale', () => [REF]] });
    expect(await engine.resolveExactlyOne(EXPRESSION, engine.deadline())).toEqual(REF);
    expect(calls.resolve).toBe(3);
  });

  it('translates a non-retryable resolve failure immediately without retrying', async () => {
    const { engine, calls } = makeEngine({ resolve: ['failure'] });
    await expect(engine.readAllNow(EXPRESSION, engine.reads(engine.deadline()))).rejects.toMatchObject({
      category: 'infrastructure',
      code: 'ENGINE_FAILURE',
    });
    expect(calls.resolve).toBe(1);
  });

  it('gives up on persistent retryable errors at the deadline with the translated error', async () => {
    const { engine } = makeEngine(
      { resolve: Array.from({ length: 50 }, () => 'stale' as const) },
      { actionTimeout: 350 },
    );
    await expect(engine.readAllNow(EXPRESSION, engine.reads(engine.deadline()))).rejects.toMatchObject({
      category: 'test',
      code: 'LOCATOR_NOT_FOUND',
    });
  });

  it('fails ambiguous matches immediately with LOCATOR_AMBIGUOUS', async () => {
    const { engine, calls } = makeEngine({
      resolve: [() => [REF, { id: 'node-2', revision: 'rev-1' }]],
    });
    await expect(
      engine.resolveExactlyOne(EXPRESSION, new Deadline(5_000)),
    ).rejects.toMatchObject({ code: 'LOCATOR_AMBIGUOUS', category: 'test' });
    expect(calls.resolve).toBe(1);
  });

  it('reports a resolve the deadline cut off, after one that matched nothing, as LOCATOR_NOT_FOUND', async () => {
    const deadline = new Deadline(350);
    const cut = () => {
      throw new EngineError('OPERATION_TIMEOUT', 'locate timed out', { retryable: false });
    };
    const empty = () => [] as readonly NodeRef[];
    const { engine } = makeEngine({
      resolve: Array.from({ length: 50 }, () => () => (deadline.remaining() < 50 ? cut() : empty())),
    });
    await expect(engine.resolveExactlyOne(EXPRESSION, deadline)).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      cause: { code: 'ACTION_FAILED', message: expect.stringContaining('operation timed out') },
    });
  });

  it('keeps a resolve that hung with budget to spare a timeout, never a missing node', async () => {
    const deadline = new Deadline(2_000);
    const { engine, calls } = makeEngine({
      resolve: [
        async () => {
          await sleep(100);
          return [];
        },
        () => new Promise<readonly NodeRef[]>(() => undefined),
      ] as unknown as Array<() => readonly NodeRef[]>,
    });
    await expect(engine.resolveExactlyOne(EXPRESSION, deadline)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(calls.resolve).toBe(2);
  });

  it('lets a slow last resolve finish past the deadline: a late match resolves', async () => {
    const deadline = new Deadline(450);
    const { engine, resolveTimeouts } = makeEngine({
      resolve: [slowResolve(200, []), slowResolve(200, [REF])] as unknown as Array<() => readonly NodeRef[]>,
    });
    await expect(engine.resolveExactlyOne(EXPRESSION, deadline)).resolves.toBe(REF);
    expect(resolveTimeouts).toEqual([450, 350]);
  });

  it('ends a wait whose slow last resolve found nothing as LOCATOR_NOT_FOUND, not a timeout', async () => {
    const deadline = new Deadline(450);
    const { engine, calls } = makeEngine({
      resolve: [slowResolve(200, []), slowResolve(200, [])] as unknown as Array<() => readonly NodeRef[]>,
    });
    const failure = await engine.resolveExactlyOne(EXPRESSION, deadline).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect((failure as Error).cause).toBeUndefined();
    expect(calls.resolve).toBe(2);
  });

  it('ends a wait whose slow resolves keep failing retryably on that failure, not a timeout of the last one', async () => {
    const deadline = new Deadline(450);
    const reason = 'the window was read only in part';
    const truncated = async (): Promise<readonly NodeRef[]> => {
      await sleep(200);
      throw new EngineError('NODE_STALE', reason, { retryable: true });
    };
    const { engine, calls } = makeEngine({ resolve: [truncated, truncated] });
    await expect(engine.resolveExactlyOne(EXPRESSION, deadline)).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: expect.stringContaining(reason),
      cause: { message: reason },
    });
    expect(calls.resolve).toBe(2);
  });

  it('says what a wait was retrying when the deadline cuts off its last resolve', async () => {
    const deadline = new Deadline(350);
    const reason = 'the window was read only in part';
    const { engine } = makeEngine({
      resolve: Array.from({ length: 50 }, () => () => {
        if (deadline.remaining() < 50) throw new EngineError('OPERATION_TIMEOUT', 'locate timed out', { retryable: false });
        throw new EngineError('NODE_STALE', reason, { retryable: true });
      }),
    });
    await expect(engine.resolveExactlyOne(EXPRESSION, deadline)).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: expect.stringContaining(reason),
    });
  });

  it('gives each retry of a resolve what is left of its budget, not the whole budget again', async () => {
    const { engine, resolveTimeouts } = makeEngine({ resolve: ['stale', 'stale', () => [REF]] }, { actionTimeout: 1_000 });
    await engine.readAllNow(EXPRESSION, engine.reads(engine.deadline()));
    expect(resolveTimeouts).toEqual([1_000, 980, 950]);
  });

  it('ends a frame wait the deadline cut off on the missing frame, as LOCATOR_NOT_FOUND', async () => {
    const deadline = new Deadline(350);
    const { engine } = makeEngine({
      resolve: Array.from({ length: 50 }, () => () => {
        if (deadline.remaining() < 50) throw new EngineError('OPERATION_TIMEOUT', 'locate timed out', { retryable: false });
        throw new EngineError('FRAME_NOT_FOUND', 'frame missing', { retryable: true });
      }),
    });
    await expect(engine.resolveExactlyOne(EXPRESSION, deadline)).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND', message: expect.stringContaining('frame missing') });
  });

  it('ends a wait on a frame that stays missing at its deadline, not the next poll tick', async () => {
    const { engine } = makeEngine({ resolve: Array.from({ length: 50 }, () => 'frame' as const) });
    const started = Date.now();
    await expect(engine.resolveExactlyOne(EXPRESSION, new Deadline(350))).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - started).toBe(350);
  });

  it('keeps a first resolve the deadline cut off a timeout: nothing was ever seen missing', async () => {
    const { engine } = makeEngine({
      resolve: [() => { throw new EngineError('OPERATION_TIMEOUT', 'locate timed out', { retryable: false }); }],
    });
    await expect(engine.resolveExactlyOne(EXPRESSION, new Deadline(0))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });
});

describe('LocatorEngine perform contract', () => {
  it('re-resolves and retries the action after a retryable stale node, marking each perform with origin test', async () => {
    const { engine, calls, origins } = makeEngine({ perform: ['stale', () => undefined] });
    await engine.perform(EXPRESSION, { kind: 'tap' });
    expect(calls.perform).toBe(2);
    expect(calls.resolve).toBe(2);
    expect(origins).toEqual(['test', 'test']);
  });

  it('never sends an action whose target resolved past the deadline', async () => {
    const { engine, calls } = makeEngine({
      resolve: [slowResolve(200, []), slowResolve(200, [REF])] as unknown as Array<() => readonly NodeRef[]>,
    });
    await expect(engine.performUntil(EXPRESSION, { kind: 'tap' }, new Deadline(350))).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('before the tap was sent'),
    });
    expect(calls.resolve).toBe(2);
    expect(calls.perform).toBe(0);
  });

  it('never sends a positioned tap whose target became visible past the deadline', async () => {
    const visible: SemanticNode = { ...NODE, rect: { x: 10, y: 10, width: 100, height: 40 } };
    const { engine, performed } = makeEngine(
      {
        resolve: [() => [REF], slowResolve(200, []), slowResolve(200, [REF])] as unknown as Array<() => readonly NodeRef[]>,
        nodes: [() => visible, () => visible],
      },
      { actionTimeout: 350 },
    );
    await expect(engine.performWithin(EXPRESSION, { x: 5, y: 5 }, { kind: 'tap' })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('before the tap was sent'),
    });
    expect(performed).toEqual([{ kind: 'scrollIntoView' }]);
  });

  it('offsets a positioned tap from the node origin when it reports one, else its box corner', async () => {
    const boxed: SemanticNode = { ...NODE, rect: { x: 10, y: 20, width: 100, height: 40 } };
    const bordered: SemanticNode = { ...boxed, origin: { x: 18, y: 28 } };
    const { engine, performed } = makeEngine({ nodes: [() => boxed, () => boxed, () => bordered, () => bordered] });
    await engine.performWithin(EXPRESSION, { x: 5, y: 6 }, { kind: 'tap' });
    await engine.performWithin(EXPRESSION, { x: 5, y: 6 }, { kind: 'tap' });
    expect(performed.filter((entry) => typeof entry === 'object' && entry !== null && 'point' in entry)).toEqual([
      { point: { x: 15, y: 26 }, action: { kind: 'tap' } },
      { point: { x: 23, y: 34 }, action: { kind: 'tap' } },
    ]);
  });

  it('polls a positioned tap until its node is visible with a box', async () => {
    const boxed: SemanticNode = { ...NODE, rect: { x: 10, y: 20, width: 100, height: 40 } };
    const hidden: SemanticNode = { ...boxed, states: { hidden: true } };
    const { engine, performed, calls } = makeEngine({ nodes: [() => boxed, () => NODE, () => hidden, () => boxed] });
    await engine.performWithin(EXPRESSION, { x: 1, y: 2 }, { kind: 'tap' });
    expect(calls.nodes).toBe(4);
    expect(performed.at(-1)).toEqual({ point: { x: 11, y: 22 }, action: { kind: 'tap' } });
  });

  it('fails a positioned tap whose node never gets a box with LOCATOR_NOT_FOUND, no later than the deadline', async () => {
    const { engine, performed } = makeEngine({ nodes: Array.from({ length: 50 }, () => () => NODE) }, { actionTimeout: 350 });
    const started = Date.now();
    await expect(engine.performWithin(EXPRESSION, { x: 1, y: 2 }, { kind: 'tap' })).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: expect.stringContaining('did not become visible with a box to act within'),
    });
    expect(Date.now() - started).toBe(350);
    expect(performed).toEqual([{ kind: 'scrollIntoView' }]);
  });

  it('fails a positioned tap with LOCATOR_NOT_FOUND, not ACTION_FAILED, when its box would appear during a read started at the deadline', async () => {
    const boxed: SemanticNode = { ...NODE, rect: { x: 10, y: 20, width: 100, height: 40 } };
    const started = Date.now();
    const { engine, performed } = makeEngine(
      {
        resolve: [() => [REF], slowResolve(60, [REF]), ...Array.from({ length: 50 }, () => slowResolve(40, [REF]))] as unknown as Array<() => readonly NodeRef[]>,
        nodes: Array.from({ length: 50 }, () => () => (Date.now() - started >= 375 ? boxed : NODE)),
      },
      { actionTimeout: 350 },
    );
    await expect(engine.performWithin(EXPRESSION, { x: 1, y: 2 }, { kind: 'tap' })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - started).toBe(350);
    expect(performed).toEqual([{ kind: 'scrollIntoView' }]);
  });

  it('never retries non-retryable perform failures (ACTION_MAY_HAVE_COMMITTED, NOT_ACTIONABLE), mapping them to ACTION_FAILED', async () => {
    for (const outcome of ['committed', 'not-actionable'] as const) {
      const { engine, calls } = makeEngine({ perform: [outcome] });
      await expect(engine.perform(EXPRESSION, { kind: 'tap' })).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        category: 'test',
      });
      expect(calls.perform).toBe(1);
    }
  });
});

describe('LocatorEngine step deadline', () => {
  it('waits past the action timeout with timeout 0, until the phase deadline', async () => {
    const budget = new AttemptBudget(new AbortController().signal, new Deadline(600));
    const { engine } = makeEngine({ resolve: Array.from({ length: 50 }, () => () => [] as readonly NodeRef[]) }, { actionTimeout: 100, budget });
    expect(engine.deadline(0).endsAt).toBe(budget.deadline.endsAt);
    const started = Date.now();
    await expect(engine.perform(EXPRESSION, { kind: 'tap' }, 0)).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
  });

  it('keeps an operation budget of 0 an expired one, for a caller passing what is left of its deadline', () => {
    const { engine } = makeEngine({}, { actionTimeout: 100 });
    expect(engine.operation(0).timeoutMs).toBe(1);
  });

  it('refuses a negative, NaN, or infinite timeout before resolving', async () => {
    const { engine, calls } = makeEngine({});
    for (const timeout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(engine.perform(EXPRESSION, { kind: 'tap' }, timeout)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(calls.resolve).toBe(0);
  });
});

describe('AttemptBudget.capped', () => {
  it("caps every wait inside it without extending the phase deadline, and restores the phase deadline after", async () => {
    const budget = new AttemptBudget(new AbortController().signal, new Deadline(30_000));
    const { engine } = makeEngine({ resolve: Array.from({ length: 100 }, () => () => [] as readonly NodeRef[]) }, { actionTimeout: 10_000, budget });
    const started = Date.now();
    await expect(budget.capped(300, () => engine.read(EXPRESSION))).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(budget.deadline.remaining()).toBeGreaterThan(20_000);

    const shortBudget = new AttemptBudget(new AbortController().signal, new Deadline(100));
    await shortBudget.capped(5_000, async () => {
      expect(shortBudget.deadline.remaining()).toBeLessThanOrEqual(100);
    });
  });
});

describe('LocatorEngine non-waiting reads', () => {
  const OTHER_REF: NodeRef = { id: 'node-2', revision: 'rev-1' };
  const OTHER_NODE: SemanticNode = { ref: OTHER_REF, role: 'button', name: 'Cancel' };

  it('readAllNow returns matches in order, empty list for zero matches or missing frame without waiting, and retries stale resolves', async () => {
    const multi = makeEngine({ resolve: [() => [REF, OTHER_REF]], nodes: [() => NODE, () => OTHER_NODE] });
    expect(await multi.engine.readAllNow(EXPRESSION)).toEqual([NODE, OTHER_NODE]);
    expect(multi.calls).toMatchObject({ resolve: 1, nodes: 2 });

    const empty = makeEngine({ resolve: [() => []] });
    expect(await empty.engine.readAllNow(EXPRESSION)).toEqual([]);
    expect(empty.calls).toMatchObject({ resolve: 1, nodes: 0 });

    const missingFrame = makeEngine({ resolve: ['frame', () => [REF]] }, { actionTimeout: 5_000 });
    const started = Date.now();
    expect(await missingFrame.engine.readAllNow(EXPRESSION)).toEqual([]);
    expect(missingFrame.calls.resolve).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_000);

    const stale = makeEngine({ resolve: ['stale', () => [OTHER_REF]], nodes: [() => OTHER_NODE] });
    expect(await stale.engine.readAllNow(EXPRESSION)).toEqual([OTHER_NODE]);
    expect(stale.calls).toMatchObject({ resolve: 2, nodes: 1 });
  });

  it('readNow returns one match, null for missing frame without waiting, retries stale resolves, and refuses multiple matches with LOCATOR_AMBIGUOUS', async () => {
    expect(await makeEngine({}).engine.readNow(EXPRESSION)).toEqual(NODE);

    const missingFrame = makeEngine({ resolve: ['frame'] }, { actionTimeout: 5_000 });
    expect(await missingFrame.engine.readNow(EXPRESSION)).toBeNull();
    expect(missingFrame.calls).toMatchObject({ resolve: 1, nodes: 0 });

    const stale = makeEngine({ resolve: ['stale', () => [REF]] });
    expect(await stale.engine.readNow(EXPRESSION)).toEqual(NODE);
    expect(stale.calls).toMatchObject({ resolve: 2, nodes: 1 });

    const ambiguous = makeEngine({ resolve: [() => [REF, OTHER_REF]] });
    await expect(ambiguous.engine.readNow(EXPRESSION)).rejects.toMatchObject({ code: 'LOCATOR_AMBIGUOUS' });
  });
});

describe('translateLocatorError mapping table', () => {
  const cases: Array<[EngineErrorCode, string, string]> = [
    ['NODE_STALE', 'test', 'LOCATOR_NOT_FOUND'],
    ['FRAME_NOT_FOUND', 'test', 'LOCATOR_NOT_FOUND'],
    ['FRAME_AMBIGUOUS', 'test', 'LOCATOR_AMBIGUOUS'],
    ['NOT_ACTIONABLE', 'test', 'ACTION_FAILED'],
    ['ACTION_MAY_HAVE_COMMITTED', 'test', 'ACTION_FAILED'],
    ['OPERATION_TIMEOUT', 'test', 'ACTION_FAILED'],
    ['CANCELLED', 'infrastructure', 'CANCELLED'],
    ['UNSUPPORTED_CAPABILITY', 'configuration', 'UNSUPPORTED_CAPABILITY'],
    ['INVALID_STATE', 'test', 'APP_NOT_OPEN'],
    ['ENGINE_FAILURE', 'infrastructure', 'ENGINE_FAILURE'],
  ];

  it.each(cases)('%s -> %s/%s', (engineCode, category, code) => {
    const translated = translateLocatorError(
      new EngineError(engineCode, 'boom', { retryable: false }),
    );
    expect(translated).toBeInstanceOf(E2EError);
    expect(translated.category).toBe(category);
    expect(translated.code).toBe(code);
    expect(translated.cause).toBeInstanceOf(EngineError);
  });

  it('passes E2EErrors through, wraps unknown errors as ENGINE_FAILURE, and appends locator description', () => {
    const original = new E2EError('configuration', 'INVALID_CONFIG', 'bad config');
    expect(translateLocatorError(original)).toBe(original);

    const wrapped = translateLocatorError(new Error('socket hangup'));
    expect(wrapped).toMatchObject({ category: 'infrastructure', code: 'ENGINE_FAILURE' });
    expect(wrapped.message).toContain('socket hangup');
    expect(translateLocatorError('string failure').message).toContain('string failure');

    const withLocator = translateLocatorError(new EngineError('NODE_STALE', 'stale', { retryable: false }), EXPRESSION);
    expect(withLocator.message).toMatch(/stale.*: getByRole\("button"\)$/);
  });
});

describe('LocatorEngine visible queries', () => {
  const twins: SemanticNode[] = [
    { ref: { id: 'shown', revision: '' }, role: 'button', name: 'Save', states: {} },
    { ref: { id: 'hidden', revision: '' }, role: 'button', name: 'Save', states: { hidden: true } },
  ];

  async function makeLocatorEngineOverEngine(nodes: readonly SemanticNode[] = twins) {
    const expressions: LocatorExpression[] = [];
    const session = await openEngineSession(
      defineEngine({
        name: 'twins',
        version: '1.0.0',
        platform: 'fake',
        appIdentity: () => 'twins',
        start: startWith({
          observe: async () => snapshot([]),
          locate: async (expression) => {
            expressions.push(expression);
            return nodes;
          },
        }),
      }),
      { targetName: 'twins' },
    );
    const engine = LocatorEngine.create({
      session,
      budget: new AttemptBudget(new AbortController().signal, new Deadline(30_000)),
      runId: 'run-1',
      attemptId: 'attempt-1',
      actionTimeout: 1_000,
      assertionTimeout: 1_000,
    });
    return { engine, expressions };
  }

  const builders: Array<(visible: boolean | undefined) => LocatorExpression> = [
    (visible) => roleQuery('button', { name: 'Save', ...(visible === undefined ? {} : { visible }) }, undefined),
    (visible) => textQuery('text', 'Save', visible === undefined ? undefined : { visible }, undefined),
    (visible) => testIdQuery('save', visible === undefined ? undefined : { visible }, undefined),
  ];

  it('visible: true filters out hidden nodes across role, text, and testId queries, while omitted or false keeps them (LOCATOR_AMBIGUOUS)', async () => {
    const { engine } = await makeLocatorEngineOverEngine();
    for (const build of builders) {
      expect((await engine.resolveExactlyOne(build(true), new Deadline(5_000))).id).toBe('shown');
      expect(await engine.readAllNow(build(true), engine.reads(engine.deadline()))).toHaveLength(1);
      await expect(engine.resolveExactlyOne(build(undefined), new Deadline(5_000))).rejects.toMatchObject({ code: 'LOCATOR_AMBIGUOUS' });
      await expect(engine.resolveExactlyOne(build(false), new Deadline(5_000))).rejects.toMatchObject({ code: 'LOCATOR_AMBIGUOUS' });
      expect(await engine.readAllNow(build(undefined), engine.reads(engine.deadline()))).toHaveLength(2);
    }
  });

  it('keeps nodes without visibility state and names visible: true in LOCATOR_AMBIGUOUS', async () => {
    const { engine: unknownEngine } = await makeLocatorEngineOverEngine([{ ref: { id: 'unknown', revision: '' }, role: 'button', name: 'Save' }]);
    expect((await unknownEngine.resolveExactlyOne(builders[0]!(true), new Deadline(5_000))).id).toBe('unknown');

    const { engine: pairEngine } = await makeLocatorEngineOverEngine([
      { ref: { id: 'a', revision: '' }, role: 'button', name: 'Save' },
      { ref: { id: 'b', revision: '' }, role: 'button', name: 'Save' },
    ]);
    await expect(pairEngine.resolveExactlyOne(builders[1]!(true), new Deadline(5_000))).rejects.toMatchObject({
      code: 'LOCATOR_AMBIGUOUS',
      message: expect.stringContaining('getByText("Save", visible: true)'),
    });
  });

  it('hands a visible query under an index to the engine unchanged: only it can filter before nth', async () => {
    const { engine, expressions } = await makeLocatorEngineOverEngine();
    const indexed: LocatorExpression = { kind: 'index', source: builders[1]!(true), index: 'first' };
    expect(await engine.readAllNow(indexed, engine.reads(engine.deadline()))).toHaveLength(2);
    expect(expressions[0]).toEqual(indexed);
  });
});

describe('LocatorEngine retries a cross-realm driver failure', () => {
  it('handles foreign retryable NODE_STALE across resolve, measure, and perform', async () => {
    const resolveCase = makeEngine({ resolve: ['foreign-stale', () => [REF]] });
    await expect(resolveCase.engine.resolveExactlyOne(EXPRESSION, resolveCase.engine.deadline())).resolves.toEqual(REF);
    expect(resolveCase.calls.resolve).toBe(2);

    const measureCase = makeEngine({ measure: ['foreign-stale'] });
    await expect(measureCase.engine.readViewport(EXPRESSION, measureCase.engine.reads(new Deadline(0)))).resolves.toEqual({
      node: NODE,
      count: 1,
      stale: true,
    });

    const performCase = makeEngine({ perform: ['foreign-stale', () => {}] });
    await performCase.engine.perform(EXPRESSION, { kind: 'tap' });
    expect(performCase.calls.perform).toBe(2);
  });
});

describe('locator failure candidate counts', () => {
  const base = roleQuery('listitem', undefined, undefined);
  const texted = filterExpression(base, { hasText: 'Order 1042' });
  const chain = filterExpression(texted, { has: roleQuery('button', { name: 'Cancel order' }, undefined) });

  function makeCountingEngine(answers: ReadonlyMap<string, readonly NodeRef[] | Error>, options: { actionTimeout?: number } = {}) {
    const resolved: string[] = [];
    const resolveTimeouts: number[] = [];
    const diagnostics: boolean[] = [];
    const session = {
      async locateNodes(expression: LocatorExpression, operation: SessionCall) {
        const key = describeExpression(expression);
        resolved.push(key);
        resolveTimeouts.push(operation.timeoutMs);
        diagnostics.push(operation.diagnostic === true);
        const answer = answers.get(key);
        if (answer === undefined) throw new Error(`unexpected locate: ${key}`);
        if (answer instanceof Error) throw answer;
        return answer.map((ref): SemanticNode => ({ ref, role: 'listitem' }));
      },
      async perform() {
        throw new Error('unexpected perform');
      },
      actions: new Set(LOCATOR_ACTION_KINDS),
    } as unknown as TargetSession;
    const engine = LocatorEngine.create({
      session,
      budget: new AttemptBudget(new AbortController().signal, new Deadline(30_000)),
      runId: 'run-1',
      attemptId: 'attempt-1',
      actionTimeout: options.actionTimeout ?? 20,
      assertionTimeout: 1_000,
    });
    return { engine, resolved, resolveTimeouts, diagnostics };
  }

  function answersFor(...entries: Array<[LocatorExpression, readonly NodeRef[] | Error]>): ReadonlyMap<string, readonly NodeRef[] | Error> {
    return new Map(entries.map(([expression, answer]) => [describeExpression(expression), answer]));
  }

  it('suggests only nearby, safe names on a role or text miss', async () => {
    const nodes: SemanticNode[] = [
      { role: 'link', name: 'Smooth Collie details' },
      { role: 'textbox', name: 'Smooth Collie password', states: { secure: true } },
      { role: 'textbox', name: 'Border Terrier' },
      { role: 'textbox', name: 'Ajouter « Smooth Collie »' },
      { role: 'textbox', name: 'Smooth Collie private-token' },
      { role: 'textbox', name: 'Smooth Collie ' + 'x'.repeat(60) },
      { role: 'textbox', name: 'Smooth Collie owner' },
    ].map((node, id) => ({ ...node, ref: { id: String(id), revision: 'rev-1' } }));
    const { engine } = await screenOver({
      locate: (expression) => resolveExpression(expression, nodes),
      observe: () => snapshot(nodes),
      timeoutMs: 20,
    });
    vi.spyOn(engine, 'redact').mockImplementation((text) => text.replace('private-token', '<secret:key>'));
    const message = await engine.read(roleQuery('textbox', { name: 'Smooth Collie' }, undefined)).catch((error: E2EError) => error.message);
    expect(message).toContain('"Ajouter « Smooth Collie »", "Smooth Collie <secret:key>", "Smooth Collie ');
    expect(message).toContain('…');
    expect(message).not.toMatch(/password|private-token|details|owner|Border/);
    const textboxes = roleQuery('textbox', undefined, undefined);
    const filtered = filterExpression(textboxes, { hasText: 'Border Terirer' });
    await expect(engine.read(filtered)).rejects.toThrow('"Border Terrier"');
    const excluded = filterExpression(textboxes, { hasText: 'Border', hasNotText: 'Terrier' });
    await expect(engine.read(excluded)).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: expect.not.stringContaining('Border Terrier'),
    });
  });

  it('lists how many candidates each filter step left, counted after the failure', async () => {
    const { engine, resolved, resolveTimeouts } = makeCountingEngine(
      answersFor(
        [chain, []],
        [base, Array.from({ length: 6 }, () => REF)],
        [texted, [REF]],
      ),
    );
    const failure = await engine.read(chain).then(
      () => {
        throw new Error('expected a rejection');
      },
      (cause: E2EError) => cause,
    );
    expect(failure.code).toBe('LOCATOR_NOT_FOUND');
    expect(failure.message).toContain('candidates left after each filter step, counted after the failure');
    expect(failure.message).toContain(`${describeExpression(base)}: 6`);
    expect(failure.message).toContain(`${describeExpression(texted)}: 1`);
    expect(failure.message).toContain(`${describeExpression(chain)}: 0`);
    expect(resolved[0]).toBe(describeExpression(chain));
    expect(resolved.slice(-3)).toEqual([describeExpression(base), describeExpression(texted), describeExpression(chain)]);
    expect(resolveTimeouts[0]).toBe(20);
    const diagnostic = resolveTimeouts.slice(-3);
    expect(diagnostic.length).toBe(3);
    for (const timeoutMs of diagnostic) {
      expect(timeoutMs).toBeGreaterThan(0);
      expect(timeoutMs).toBeLessThanOrEqual(500);
    }
  });

  it('keeps a locator with no filter step unlisted', async () => {
    const { engine, resolved } = makeCountingEngine(answersFor([base, []]));
    await expect(engine.read(base)).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: expect.not.stringContaining('counted after the failure'),
    });
    expect(resolved.every((key) => key === describeExpression(base))).toBe(true);
  });

  it('lists step counts on an ambiguous filtered locator using diagnostic reads', async () => {
    const { engine, resolved, diagnostics } = makeCountingEngine(
      answersFor(
        [chain, [REF, { id: 'node-2', revision: 'rev-1' }]],
        [base, Array.from({ length: 6 }, () => REF)],
        [texted, [REF, REF, REF]],
      ),
    );
    await expect(engine.read(chain)).rejects.toMatchObject({
      code: 'LOCATOR_AMBIGUOUS',
      details: { matches: 2 },
      message: expect.stringContaining(`${describeExpression(base)}: 6`),
    });
    expect(resolved).toEqual([describeExpression(chain), describeExpression(base), describeExpression(texted), describeExpression(chain)]);
    expect(diagnostics).toEqual([false, true, true, true]);
  });

  it('counts an index step between filters under its own label', async () => {
    const indexed = indexExpression(texted, 'first');
    const chained = filterExpression(indexed, { hasText: '1042' });
    const { engine } = makeCountingEngine(
      answersFor(
        [chained, []],
        [base, [REF, REF]],
        [texted, [REF]],
        [indexed, [REF]],
      ),
    );
    const message = await engine.read(chained).catch((cause: E2EError) => cause.message);
    expect(message).toContain(`${describeExpression(base)}: 2`);
    expect(message).toContain(`${describeExpression(texted)}: 1`);
    expect(message).toContain(`${describeExpression(indexed)}: 1`);
    expect(message).toContain(`${describeExpression(chained)}: 0`);
  });

  it('bounds the whole walk by one shared deadline when locate ignores the operation timeout', async () => {
    const resolved: string[] = [];
    const resolveTimeouts: number[] = [];
    const session = {
      async locateNodes(expression: LocatorExpression, operation: EngineCall) {
        resolved.push(describeExpression(expression));
        resolveTimeouts.push(operation.timeoutMs);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return [];
      },
      async perform() {
        throw new Error('unexpected perform');
      },
      actions: new Set(LOCATOR_ACTION_KINDS),
    } as unknown as TargetSession;
    const engine = LocatorEngine.create({
      session,
      budget: new AttemptBudget(new AbortController().signal, new Deadline(30_000)),
      runId: 'run-1',
      attemptId: 'attempt-1',
      actionTimeout: 20,
      assertionTimeout: 1_000,
    });

    const failure = await engine.read(chain).then(
      () => {
        throw new Error('expected a rejection');
      },
      (cause: E2EError) => cause,
    );
    expect(failure.code).toBe('LOCATOR_NOT_FOUND');
    expect(resolved).toEqual([describeExpression(chain), describeExpression(base), describeExpression(texted)]);
    expect(failure.message).toContain('walk stopped after 2 of 3 steps');
    for (const timeoutMs of resolveTimeouts.slice(1)) {
      expect(timeoutMs).toBeGreaterThan(0);
      expect(timeoutMs).toBeLessThanOrEqual(500);
    }
  });

  it('surfaces cancellation when the signal aborts mid-walk', async () => {
    const controller = new AbortController();
    const resolved: string[] = [];
    const session = {
      async locateNodes(expression: LocatorExpression) {
        const key = describeExpression(expression);
        resolved.push(key);
        if (key === describeExpression(texted)) {
          controller.abort();
          throw new Error('boom');
        }
        return [];
      },
      async perform() {
        throw new Error('unexpected perform');
      },
      actions: new Set(LOCATOR_ACTION_KINDS),
    } as unknown as TargetSession;
    const engine = LocatorEngine.create({
      session,
      budget: new AttemptBudget(controller.signal, new Deadline(30_000)),
      runId: 'run-1',
      attemptId: 'attempt-1',
      actionTimeout: 20,
      assertionTimeout: 1_000,
    });

    await expect(engine.read(chain)).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('drops the counts when a later prefix cannot be read', async () => {
    const { engine, resolved } = makeCountingEngine(
      answersFor(
        [chain, []],
        [base, [REF]],
        [texted, new EngineError('ENGINE_FAILURE', 'engine died', { retryable: false })],
      ),
    );
    await expect(engine.read(chain)).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: expect.not.stringContaining('counted after the failure'),
    });
    expect(resolved.filter((key) => key !== describeExpression(chain))).toEqual([
      describeExpression(base),
      describeExpression(texted),
    ]);
  });
});
