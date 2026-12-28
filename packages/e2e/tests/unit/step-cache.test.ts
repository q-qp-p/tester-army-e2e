import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { alertDigest } from '@e2e-dev/core/lib/cache/checks';
import { settleStagedTraces, type AgentCacheContext, type ClaimedKey } from '@e2e-dev/core/lib/cache/context';
import { instructionDigest, paramsDigest } from '@e2e-dev/core/lib/cache/identity';
import { recordedProvenance } from '@e2e-dev/core/lib/cache/recorder';
import { StoredRecordings } from '@e2e-dev/core/lib/cache/rekeyed';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from '@e2e-dev/core/lib/cache/store';
import { buildTraceEntry, TRACE_SCHEMA_VERSION, MAX_TRACE_DESCRIPTOR_CHARS, type ActionTrace, type DerivedReason, type TraceEntry } from '@e2e-dev/core/lib/cache/trace';
import { failedStepOutcome, recordedVerdictOf, StepTraceSession, type StepCacheHost, type StepCacheOptions } from '@e2e-dev/core/lib/agent/step-cache';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import type { ExecutorActions, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { SettleMode } from '@e2e-dev/core/lib/agent/settle-policy';
import type { RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { defineEngine, EngineError, LOCATOR_ACTION_KINDS } from '@e2e-dev/core/lib/engine/index';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { snapshot as engineSnapshot } from '../helpers/snapshot.ts';
import { redacted, redactedNodes } from '../helpers/redacted.ts';
import { canonicalDigest } from '@e2e-dev/core/lib/internal/ids';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';

const savedMarker: SemanticNode = {
  ref: { id: 'm1', revision: 'r1' },
  role: 'status',
  name: 'Marker',
  text: 'saved',
};
const savedCheck = { role: 'status', name: 'Marker', check: 'exact', expected: 'saved' } as const;

function nodeMap(list: readonly SemanticNode[]): ReadonlyMap<string, RedactedNode> {
  return redactedNodes(list);
}

const exampleStep = {
  testId: 'tests/example.e2e.ts::step',
  targetId: 'web',
  instructionDigest: instructionDigest('open billing'),
  paramsDigest: paramsDigest(undefined),
  callIndex: 0,
  agent: 'default',
} as const;

const exampleContext = {
  cacheSchema: TRACE_SCHEMA_VERSION,
  policyVersion: 'conservative/6',
  project: 'p'.repeat(64),
  platform: 'web',
  engineName: 'web',
  appIdentity: 'a'.repeat(64),
  agentContextDigest: 'c'.repeat(64),
} as const;

function claimedKey(keyHash: string): ClaimedKey {
  return { keyHash, context: exampleContext, step: exampleStep };
}

function fakeContext(read: AgentCacheContext['store']['read']): AgentCacheContext {
  return {
    mode: 'read-write',
    store: {
      writable: true,
      read,
      write: async () => undefined,
    },
    replayEligible: true,
    strict: false,
    claimKey: () => claimedKey('a'.repeat(64)),
    staged: [],
  };
}

function makeHost(
  paths: (string | undefined)[],
  screens: (readonly SemanticNode[])[] = [[]],
): StepCacheHost {
  const nextScreen = async () => {
    const path = paths.length > 1 ? paths.shift() : paths[0];
    return {
      kind: 'semantic' as const,
      nodes: nodeMap((screens.length > 1 ? screens.shift() : screens[0]) ?? []),
      viewport: { width: 1280, height: 720 },
      ...(path === undefined ? {} : { path }),
    };
  };
  return {
    observe: nextScreen,
    actions: { navigate: async () => undefined } as unknown as ExecutorActions,
    callTool: async () => ({ status: 'failed', why: 'no project tools' }),
    signal: new AbortController().signal,
    remainingMs: () => 50,
    traceEligible: true,
    replaying: () => undefined,
  };
}

function makeSession(cache: AgentCacheContext, host: StepCacheHost, overrides: Partial<StepCacheOptions> = {}): StepTraceSession {
  return new StepTraceSession(host, {
    assertionTimeout: 5000,
    cache,
    instruction: 'open billing',
    params: undefined,
    templates: [],
    executor: { name: 'test' },
    agent: { name: 'default', context: undefined },
    redact: (text) => text,
    redactCut: (text) => text,
    maxActions: 25,
    step: { index: 1, firstCheck: 2, completionOrder: 1 },
    ...overrides,
  });
}

function recordingSession(
  cache: AgentCacheContext,
  paths: (string | undefined)[],
  screens: (readonly SemanticNode[])[] = [[]],
): StepTraceSession {
  let session: StepTraceSession | undefined;
  const host: StepCacheHost = {
    ...makeHost(paths, screens),
    actions: {
      navigate: async (url: string) => session?.record({ name: 'navigate', url }),
    } as unknown as ExecutorActions,
  };
  session = makeSession(cache, host);
  return session;
}

const noEntry = fakeContext(async () => {
  throw new Error('no entry');
});

function stagedTrace(context: AgentCacheContext, index = 0): ActionTrace {
  const staged = context.staged[index];
  if (staged?.kind !== 'write') throw new Error(`expected a staged write at ${String(index)}, got ${staged?.kind ?? 'nothing'}`);
  return staged.trace;
}

async function storedTrace(store: FileCacheStore, keyHash: string): Promise<ActionTrace> {
  const result = await store.read(keyHash);
  if (result.status !== 'hit') throw new Error(`expected a recording, got ${result.status}`);
  return result.entry.payload;
}

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('recordedVerdictOf', () => {
  it('keeps only the recorded verdict of a replay summary, even one that mentions a verdict itself', async () => {
    const context = entryContext({ summary: 'saw "recorded verdict: none" in the log' });
    const session = makeSession(context, makeHost(['/pricing', '/customers#top'], [[], [savedMarker]]));
    const verdict = await session.begin();
    expect(recordedVerdictOf(verdict!.summary!)).toBe('saw "recorded verdict: none" in the log');
  });
});

describe('failedStepOutcome', () => {
  it('classifies cancellations and unreachable models as no-verdict, and every other failure as failed', () => {
    for (const code of ['CANCELLED', 'MODEL_PROVIDER_FAILED', 'MODEL_UNAVAILABLE'] as const) {
      expect(failedStepOutcome(new AgentError(code, 'x'))).toBe('no-verdict');
    }
    for (const code of ['ASSERTION_FAILED', 'STEP_TIMEOUT', 'MODEL_OUTPUT_INVALID', 'CONTEXT_OVERFLOW', 'APP_UNREACHABLE', 'MODEL_REFUSED'] as const) {
      expect(failedStepOutcome(new AgentError(code, 'x'))).toBe('failed');
    }
    expect(failedStepOutcome(new Error('MODEL_PROVIDER_FAILED'))).toBe('failed');
  });
});

describe('StepTraceSession', () => {
  it('does not replay, stage or evict after an observation loses semantic evidence', async () => {
    const cache = entryContext({});
    const evict = vi.fn(async () => undefined);
    cache.store.delete = evict;
    let eligible = true;
    let captures = 0;
    let actions = 0;
    const host = makeHost(['/pricing']);
    const session = makeSession(cache, {
      ...host,
      get traceEligible() { return eligible; },
      observe: async () => { captures += 1; eligible = false; return { kind: 'pixels', path: '/pricing', viewport: { width: 1280, height: 720 } }; },
      actions: { navigate: async () => { actions += 1; } } as unknown as ExecutorActions,
    });
    expect(await session.begin()).toBeUndefined();
    expect(session.cacheInfo?.mode).toBe('missed');
    expect(actions).toBe(0);
    expect(captures).toBe(1);
    session.record({ name: 'navigate', url: '/customers' });
    await session.conclude('passed', 'read screenshot', undefined, [savedCheck]);
    expect(cache.staged).toMatchObject([{ kind: 'decided', outcome: 'kept' }]);
    expect(evict).not.toHaveBeenCalled();
  });

  it('keeps a recording when the tree is cut short while waiting for the first target', async () => {
    const cache = entryContext({ startPath: '/form', actions: [{ name: 'tap', summary: 'save', target: { role: 'button', name: 'Save' } }] });
    const evict = vi.fn(async () => undefined);
    cache.store.delete = evict;
    let looks = 0;
    const session = makeSession(cache, {
      ...makeHost(Array<string>(4).fill('/form')),
      get traceEligible() { return looks < 2; },
      observe: async () => {
        looks += 1;
        return { kind: 'semantic', nodes: nodeMap([]), path: '/form', viewport: { width: 1280, height: 720 } };
      },
      remainingMs: () => 5_000,
    });
    expect(await session.begin()).toBeUndefined();
    session.record({ name: 'navigate', url: '/customers' });
    await session.conclude('passed', 'saved', undefined, [savedCheck]);
    expect(looks).toBe(2);
    expect(evict).not.toHaveBeenCalled();
  });

  it('never saves incomplete observations and lets the agent finish after a truncated intermediate screen', async () => {
    const missCache = fakeContext(async () => ({ status: 'miss' }));
    let liveEligible = true;
    const liveSession = makeSession(missCache, { ...makeHost(['/start', '/end']), get traceEligible() { return liveEligible; } });
    await liveSession.begin();
    liveSession.record({ name: 'navigate', url: '/end' });
    liveEligible = false;
    await liveSession.conclude('passed', 'finished from pixels', undefined, [savedCheck]);
    expect(missCache.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);
    expect(liveSession.cacheInfo?.detail).toContain('complete accessibility tree');

    const replayCache = entryContext({ actions: [
      { name: 'navigate', url: '/first', summary: 'opened first' },
      { name: 'navigate', url: '/second', summary: 'opened second' },
    ] });
    let replayEligible = true;
    const visited: string[] = [];
    const host = makeHost(['/start', '/first'], [[], [savedMarker]]);
    const replaySession = makeSession(replayCache, {
      ...host,
      get traceEligible() { return replayEligible; },
      observe: async (mode) => {
        if (visited.length) replayEligible = false;
        return host.observe(mode);
      },
      actions: { navigate: async (url: string) => { visited.push(url); } } as unknown as ExecutorActions,
    });
    expect(await replaySession.begin()).toBeUndefined();
    expect(visited).toEqual(['/first']);
    expect(replaySession.replayedPrefix?.replayedActions).toEqual(['opened first']);
    expect(replaySession.verifyOnly).toBe(false);
    expect(replaySession.recording).toBe(false);
    await replaySession.conclude('passed', 'finished from pixels', undefined, [savedCheck]);
    expect(replayCache.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);
  });

  it('degrades rejecting store reads and malformed hits to invalid-entry misses instead of failing the step', async () => {
    const outage = makeSession(fakeContext(async () => { throw new Error('redis connection refused'); }), makeHost(['/']));
    await expect(outage.begin()).resolves.toBeUndefined();
    expect(outage.cacheInfo).toEqual({ mode: 'missed', reason: 'invalid-entry', replayedActions: 0, totalActions: 0, entry: 'a'.repeat(64) });
    expect(outage.replayedPrefix).toBeUndefined();

    const malformed = { schemaVersion: TRACE_SCHEMA_VERSION, payload: { actions: 'not a list' } } as unknown as TraceEntry;
    const badHit = makeSession(fakeContext(async () => ({ status: 'hit', entry: malformed, bytes: 1 })), makeHost(['/']));
    await expect(badHit.begin()).resolves.toBeUndefined();
    expect(badHit.cacheInfo).toEqual({
      mode: 'missed', reason: 'invalid-entry', detail: expect.stringContaining('the store returned a malformed recording'),
      replayedActions: 0, totalActions: 0, entry: 'a'.repeat(64),
    });
  });

  it('misses retry attempts without reading the store, and misses truncated entries without replaying', async () => {
    let reads = 0;
    const retry = makeSession(
      { ...fakeContext(async () => { reads += 1; return { status: 'miss' }; }), replayEligible: false },
      makeHost(['/']),
    );
    await expect(retry.begin()).resolves.toBeUndefined();
    expect(reads).toBe(0);
    expect(retry.cacheInfo).toEqual({ mode: 'missed', reason: 'retry', replayedActions: 0, totalActions: 0, entry: 'a'.repeat(64) });
    expect(retry.replayedPrefix).toBeUndefined();

    const tapUpgrade = { name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } } as const;
    const truncated = entryContext({ actions: Array.from({ length: 50 }, () => tapUpgrade), startPath: '/pricing', truncated: true });
    let taps = 0;
    const truncatedSession = makeSession(truncated, {
      ...makeHost(['/pricing']),
      actions: { tap: async () => { taps += 1; } } as unknown as ExecutorActions,
    });
    await expect(truncatedSession.begin()).resolves.toBeUndefined();
    expect(taps).toBe(0);
    expect(truncatedSession.replayedPrefix).toBeUndefined();
    expect(truncatedSession.cacheInfo).toEqual({ mode: 'missed', reason: 'truncated', replayedActions: 0, totalActions: 50, entry: 'a'.repeat(64) });
  });

  it('never stages a trace with no start anchor unless it opens with navigate', async () => {
    const unanchored = fakeContext(noEntry.store.read);
    const withheld = makeSession(unanchored, makeHost([], [[], [savedMarker]]));
    await withheld.begin();
    withheld.record({ name: 'tap', node: redacted({ ref: { id: 'n1', revision: 'r1' }, role: 'button', name: 'Upgrade' }) });
    await withheld.conclude('passed', 'passed', undefined, [savedCheck]);
    expect(unanchored.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);

    const anchored = fakeContext(noEntry.store.read);
    const staged = makeSession(anchored, makeHost([], [[], [savedMarker]]));
    await staged.begin();
    staged.record({ name: 'navigate', url: '/billing' });
    await staged.conclude('passed', 'passed', undefined, [savedCheck]);
    expect(anchored.staged).toHaveLength(1);
    expect(stagedTrace(anchored).startPath).toBeUndefined();
  });

  it('recognizes an unchanged alert when a newly registered secret masks its content', async () => {
    const context = fakeContext(noEntry.store.read);
    const ledger = new SecretLedger();
    const status: SemanticNode = { ref: { id: 's', revision: 'r1' }, role: 'alert', name: 'Code token-2718-value' };
    const button: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'button', name: 'Save marker' };
    const screens = [[status, button], [status, button, savedMarker]];
    const host: StepCacheHost = {
      ...makeHost(['/storage', '/storage']),
      observe: async () => ({
        kind: 'semantic' as const,
        nodes: redactedNodes((screens.length > 1 ? screens.shift() : screens[0]) ?? [], ledger),
        viewport: { width: 1280, height: 720 },
        path: '/storage',
      }),
    };
    const session = makeSession(context, host, { redact: ledger.redact, redactCut: ledger.redactCut });
    await session.begin();
    ledger.register('token', 'token-2718-value');
    session.record({ name: 'tap', node: redacted(button, ledger) });
    await session.conclude('passed', 'saved the marker', undefined, [savedCheck]);
    expect(stagedTrace(context).verify).toEqual([savedCheck]);
  });

  it('compares intermediate replay alerts after a tool registers a secret', async () => {
    const ledger = new SecretLedger();
    const alert: SemanticNode = { ref: { id: 'a', revision: '1' }, role: 'alert', name: 'Code token-2718-value' };
    const paths = ['/home', '/cart', '/done'];
    const host = makeHost(paths);
    const context = entryContext({ actions: [
      { name: 'navigate', url: '/cart', summary: 'open cart', alertDigest: alertDigest([redacted(alert)])! },
      { name: 'navigate', url: '/done', summary: 'confirm' },
    ] });
    const session = makeSession(context, {
      ...host,
      actions: { ...host.actions, navigate: async () => { ledger.register('token', 'token-2718-value'); } },
      observe: async () => {
        const path = paths.shift() ?? '/done';
        const nodes = redactedNodes(path === '/done' ? [savedMarker] : [alert], ledger);
        return { kind: 'semantic', nodes, path, viewport: { width: 1280, height: 720 } };
      },
    }, { redact: ledger.redact, redactCut: ledger.redactCut });
    expect(await session.begin()).toMatchObject({ status: 'passed' });
  });

  it('stages validated checks on the same route, across navigation and after removal', async () => {
    const heading: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'heading', name: 'Storage' };
    const button: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'button', name: 'Save marker' };
    const samePage = fakeContext(noEntry.store.read);
    const samePageSession = makeSession(
      samePage,
      makeHost(
        ['/storage', '/storage'],
        [[heading, button], [{ ...heading, ref: { id: 'h2', revision: 'r2' } }, { ...button, ref: { id: 'b2', revision: 'r2' } }, savedMarker]],
      ),
    );
    await samePageSession.begin();
    samePageSession.record({ name: 'tap', node: redacted({ ...button, ref: { id: 'b', revision: 'r2' } }) });
    await samePageSession.conclude('passed', 'saved the marker', undefined, [savedCheck]);
    expect(stagedTrace(samePage)).toMatchObject({ verify: [savedCheck], endPath: '/storage' });

    const moved = fakeContext(noEntry.store.read);
    const movedSession = makeSession(moved, makeHost(['/pricing', '/customers?ref=nav'], [[], [savedMarker]]));
    await movedSession.begin();
    movedSession.record({ name: 'navigate', url: '/customers' });
    await movedSession.conclude('passed', 'opened customers', undefined, [savedCheck]);
    expect(stagedTrace(moved)).toMatchObject({ verify: [savedCheck], endPath: '/customers?ref=nav' });

    const item: SemanticNode = { ref: { id: 'i', revision: 'r1' }, role: 'listitem', name: 'Item A' };
    const del: SemanticNode = { ref: { id: 'd', revision: 'r1' }, role: 'button', name: 'Delete' };
    const list: SemanticNode = { ref: { id: 'list', revision: 'r1' }, testId: 'items' };
    const removed = fakeContext(noEntry.store.read);
    const removedSession = makeSession(removed, makeHost(['/items', '/items'], [[{ ...list, children: [item] }, item, del], [list, del, savedMarker]]));
    await removedSession.begin();
    removedSession.record({ name: 'tap', node: redacted(del) });
    const hidden = { withinTestId: 'items', role: 'listitem', name: 'Item A', check: 'hidden' } as const;
    await removedSession.conclude('passed', 'deleted', undefined, [hidden, savedCheck]);
    expect(stagedTrace(removed).verify).toEqual([hidden, savedCheck]);
  });

  it('does not reuse the original path for two navigations chosen from the same screen', async () => {
    const cache = fakeContext(noEntry.store.read);
    const host = makeHost(['/home', '/checkout'], [[], [savedMarker]]);
    const home = { kind: 'semantic' as const, path: '/home', nodes: nodeMap([]), viewport: { width: 1280, height: 720 } };
    const session = makeSession(cache, { ...host, latest: () => home });
    await session.begin();
    for (const url of ['/cart', '/checkout']) {
      session.beforeDispatch();
      session.record({ name: 'navigate', url });
    }
    await session.conclude('passed', 'checked out', undefined, [savedCheck]);
    const replay = makeSession(entryContext(stagedTrace(cache)), makeHost(['/home', '/cart', '/checkout'], [[], [], [savedMarker]]));
    expect(await replay.begin()).toMatchObject({ status: 'passed' });
  });

  it('stops before Pay when an intermediate link opens a different order', async () => {
    const pay = redacted({ ref: { id: 'pay', revision: 'r2' }, role: 'button', name: 'Pay' });
    const cache = fakeContext(noEntry.store.read);
    const host = makeHost(['/orders', '/orders/1001', '/receipt'], [[], [pay], [savedMarker]]);
    let latest: Awaited<ReturnType<typeof host.observe>> | undefined;
    const session = makeSession(cache, { ...host, latest: () => latest });
    await session.begin();
    session.record({ name: 'navigate', url: '/orders/1001' });
    latest = await host.observe('raw');
    session.beforeDispatch();
    session.record({ name: 'tap', node: pay });
    await session.conclude('passed', 'paid', undefined, [savedCheck]);

    const tap = vi.fn();
    const replay = makeSession(entryContext(stagedTrace(cache)), {
      ...makeHost(['/orders', '/orders/1002', '/receipt'], [[], [pay], [savedMarker]]),
      actions: { navigate: async () => undefined, tap } as unknown as ExecutorActions,
    });
    await replay.begin();
    expect(tap).not.toHaveBeenCalled();
    expect(replay.cacheInfo).toMatchObject({ reason: 'target-not-found', replayedActions: 1 });
    expect(replay.verifyOnly).toBe(false);
  });

  it('acts only on the order the replay started on, even when both share a route', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const pay: SemanticNode = { ref: { id: 'pay', revision: 'r1' }, role: 'button', name: 'Pay' };
    const replay = async (paths: string[], screens: SemanticNode[][]) => {
      const tap = vi.fn();
      const session = makeSession(entryContext({
        startPath: '/orders/1001',
        endPath: '/orders/1001',
        actions: [{ name: 'tap', summary: 'pay', target: { role: 'button', name: 'Pay' } }],
      }), {
        ...makeHost([], screens),
        observe: async () => ({
          kind: 'semantic',
          path: (paths.length > 1 ? paths.shift() : paths[0])!,
          nodes: nodeMap((screens.length > 1 ? screens.shift() : screens[0])!),
          viewport: { width: 1280, height: 720 },
        }),
        remainingMs: () => 60_000,
        actions: { tap } as unknown as ExecutorActions,
      });
      return { verdict: await session.begin(), taps: tap.mock.calls.length, session };
    };
    expect(await replay(['/orders/41'], [[], [pay], [savedMarker]])).toMatchObject({ verdict: { status: 'passed' }, taps: 1 });

    const switched = await replay(['/orders/41', '/orders/42'], [[], [pay]]);
    expect(switched).toMatchObject({ verdict: undefined, taps: 0 });
    expect(switched.session.cacheInfo).toMatchObject({ reason: 'target-not-found', replayedActions: 0 });

    const landedElsewhere = await replay(['/orders/41', '/orders/42'], [[pay], [savedMarker]]);
    expect(landedElsewhere).toMatchObject({ verdict: undefined, taps: 1 });
    expect(landedElsewhere.session.cacheInfo).toMatchObject({ reason: 'end-mismatch', replayedActions: 1 });
  });

  it('stops before the first action on an opening alert the recording never saw', async () => {
    const pay: SemanticNode = { ref: { id: 'pay', revision: 'r1' }, role: 'button', name: 'Pay' };
    const alert = (text: string): SemanticNode => ({ ref: { id: 'alert', revision: 'r1' }, role: 'alert', text });
    const record = async (opening: SemanticNode[]) => {
      const cache = fakeContext(noEntry.store.read);
      const host = makeHost(['/cart', '/cart', '/cart'], [opening, [pay], [savedMarker]]);
      let latest: Awaited<ReturnType<typeof host.observe>> | undefined;
      const session = makeSession(cache, { ...host, latest: () => latest });
      await session.begin();
      latest = await host.observe('raw');
      session.beforeDispatch();
      session.record({ name: 'tap', node: redacted(pay) });
      latest = undefined;
      await session.conclude('passed', 'paid', undefined, [savedCheck]);
      return stagedTrace(cache);
    };
    const replay = async (trace: ActionTrace, opening: SemanticNode[]) => {
      const tap = vi.fn();
      const session = makeSession(entryContext(trace), {
        ...makeHost(['/cart', '/cart'], [opening, [...opening.filter(({ role }) => role === 'alert'), savedMarker]]),
        actions: { tap } as unknown as ExecutorActions,
      });
      return { verdict: await session.begin(), taps: tap.mock.calls.length, detail: session.cacheInfo?.detail };
    };
    const clean = await record([pay]);
    expect(await replay(clean, [pay, alert('Card declined')])).toEqual({
      verdict: undefined, taps: 0, detail: expect.stringContaining('unexpected alert on the opening screen'),
    });
    const fadedToast = await record([pay, alert('Added to cart')]);
    expect(await replay(fadedToast, [pay, alert('Added to cart')])).toMatchObject({ verdict: { status: 'passed' }, taps: 1 });
    expect(await replay(fadedToast, [pay, alert('Card declined')])).toMatchObject({ verdict: undefined, taps: 0 });

    const toast = alert('Added to cart');
    const toastTrace: ActionTrace = { ...clean, verify: [{ role: 'alert', check: 'exact', expected: 'Added to cart' }] };
    const shared = entryContext(toastTrace);
    const step1 = makeSession(shared, {
      ...makeHost(['/cart', '/cart'], [[pay], [toast]]),
      actions: { tap: vi.fn() } as unknown as ExecutorActions,
    });
    expect(await step1.begin()).toMatchObject({ status: 'passed' });
    await step1.conclude('passed', 'added');
    const step2Cache: AgentCacheContext = { ...entryContext(clean), settledAlerts: shared.settledAlerts };
    const step2Tap = vi.fn();
    const step2 = makeSession(step2Cache, {
      ...makeHost(['/cart', '/cart'], [[pay, toast], [toast, savedMarker]]),
      actions: { tap: step2Tap } as unknown as ExecutorActions,
    });
    expect(await step2.begin()).toMatchObject({ status: 'passed' });
    expect(step2Tap).toHaveBeenCalledTimes(1);
    const step3Tap = vi.fn();
    const step3 = makeSession(step2Cache, {
      ...makeHost(['/cart', '/cart'], [[pay, alert('Card declined')], [alert('Card declined'), savedMarker]]),
      actions: { tap: step3Tap } as unknown as ExecutorActions,
    });
    expect(await step3.begin()).toBeUndefined();
    expect(step3Tap).not.toHaveBeenCalled();
  });

  it.each(['another action', 'a scroll'])('does not save a result that already showed on the way through %s', async (source) => {
    const button = (name: string): SemanticNode => ({ ref: { id: name, revision: 'r1' }, role: 'button', name });
    const unsaved = { ...savedMarker, text: 'unsaved' };
    const cache = fakeContext(noEntry.store.read);
    const host = makeHost(Array<string>(5).fill('/settings'), [[], [button('Edit'), savedMarker], [button('Save'), unsaved], [savedMarker]]);
    let latest: Awaited<ReturnType<typeof host.observe>> | undefined;
    const session = makeSession(cache, { ...host, latest: () => latest });
    await session.begin();
    session.record({ name: 'pressKey', key: 'Enter' });
    latest = await host.observe('raw');
    if (source === 'a scroll') {
      session.observedInAction();
      session.record({ name: 'scrollUntil', text: 'Save', direction: 'down', screens: 1 });
    } else {
      session.beforeDispatch();
      session.record({ name: 'tap', node: redacted(button('Edit')) });
    }
    latest = await host.observe('raw');
    session.beforeDispatch();
    session.record({ name: 'tap', node: redacted(button('Save')) });
    latest = await host.observe('raw');
    expect(session.recordChecks([{ node: 'm1', check: 'exact', expected: 'saved' }])).toBe('already-showing');
    await session.conclude('passed', 'saved', undefined, [savedCheck]);
    expect(cache.staged.some((entry) => entry.kind === 'write')).toBe(false);
  });

  it('names the check it rejects, with a reason of its own for each cause', async () => {
    const ref = (id: string) => ({ id, revision: 'r1' });
    const twin = (id: string): SemanticNode => ({ ref: ref(id), role: 'button', name: 'Set up', testId: 'setup' });
    const cell: SemanticNode = { ref: ref('cell'), role: 'cell', text: 'Paid' };
    const screen: SemanticNode[] = [
      savedMarker,
      { ref: ref('password'), role: 'textbox', name: 'Password', inputPurpose: 'password', states: { secure: true } },
      twin('t1'),
      twin('t2'),
      { ref: ref('row'), role: 'row', children: [cell] },
      cell,
      { ref: ref('order'), text: 'Order #15086 confirmed' },
    ];
    const host = makeHost(['/settings', '/settings'], [[], screen]);
    let latest: Awaited<ReturnType<typeof host.observe>> | undefined;
    const session = makeSession(fakeContext(noEntry.store.read), { ...host, latest: () => latest });
    await session.begin();
    session.record({ name: 'pressKey', key: 'Enter' });
    latest = await host.observe('raw');
    const saved = { node: 'm1', check: 'exact', expected: 'saved' };
    const rejections = [
      { ...saved, testId: 'marker' },
      { node: 'm1', check: 'hidden' },
      { node: 'gone', check: 'visible' },
      { node: 'password', check: 'visible' },
      { node: 't1', check: 'visible' },
      { node: 'cell', check: 'exact', expected: 'Paid' },
      { node: 'order', check: 'pattern', expected: 'Order #{integer} confirmed' },
      { role: 'status', name: 'Marker', check: 'exact' },
    ].map((bad) => session.recordChecks([saved, bad]));
    for (const rejection of rejections.slice(0, -1)) expect(rejection).toMatch(/^verify\[1\] /u);
    expect(rejections.at(-1)).toMatch(/^verify\[1\]\.expected: /u);
    expect(new Set(rejections).size).toBe(rejections.length);
  });

  it.each(['/home', '/billing'])('does not save a result already showing before the final action from %s', async (start) => {
    const cache = fakeContext(noEntry.store.read);
    const host = makeHost([start, '/billing', '/billing'], [[], [savedMarker], [savedMarker]]);
    let latest: Awaited<ReturnType<typeof host.observe>> | undefined;
    const session = makeSession(cache, { ...host, latest: () => latest });
    await session.begin();
    session.record(start === '/billing' ? { name: 'pressKey', key: 'Enter' } : { name: 'navigate', url: '/billing' });
    latest = await host.observe('raw');
    session.beforeDispatch();
    session.record({ name: 'tap', node: redacted({ ref: { id: 'b', revision: 'r2' }, role: 'button', name: 'Save' }) });
    await session.conclude('passed', 'saved', undefined, [savedCheck]);
    expect(cache.staged.some((entry) => entry.kind === 'write')).toBe(false);
    expect(session.cacheInfo?.detail).toContain('already-showing');
  });

  it.each([
    { role: 'heading', name: 'Payment', check: 'visible' },
    { role: 'heading', check: 'exact', expected: 'Payment' },
    { testId: 'title', check: 'exact', expected: 'Payment' },
  ] as const)('does not accept a payment page heading as proof of payment (%j)', async (check) => {
    const cache = fakeContext(noEntry.store.read);
    const heading: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'heading', testId: 'title', name: 'Payment' };
    const session = makeSession(cache, makeHost(['/cart', '/receipt'], [[], [heading, savedMarker]]), { instruction: 'Pay the invoice' });
    await session.begin();
    session.record({ name: 'tap', node: redacted({ ref: { id: 'p', revision: 'r1' }, role: 'button', name: 'Pay' }) });
    await session.conclude('passed', 'paid', undefined, [check]);
    expect(cache.staged.some((entry) => entry.kind === 'write')).toBe(false);
    expect(session.cacheInfo?.detail).toContain('heading');
  });

  it('records a value check picked on a username field', async () => {
    const username = (value: string): SemanticNode => ({ ref: { id: 'username', revision: 'r1' }, role: 'textbox', name: 'Username', inputPurpose: 'username', value });
    const host = makeHost(['/login', '/login'], [[username('')], [username('ada')]]);
    let latest: Awaited<ReturnType<typeof host.observe>> | undefined;
    const session = makeSession(fakeContext(noEntry.store.read), { ...host, latest: () => latest });
    await session.begin();
    session.record({ name: 'typeText', value: 'ada', replace: false });
    latest = await host.observe('raw');
    expect(session.recordChecks([{ node: 'username', check: 'value', expected: 'ada' }])).toEqual([{ role: 'textbox', name: 'Username', check: 'value', expected: 'ada' }]);
  });

  it('does not record a submit that the agent verified only by the value it typed', async () => {
    const email: SemanticNode = { ref: { id: 'email', revision: 'r1' }, role: 'textbox', name: 'Email', value: 'a@b.c' };
    const cache = fakeContext(noEntry.store.read);
    const session = makeSession(cache, makeHost(['/form', '/form'], [[], [email]]));
    await session.begin();
    session.record({ name: 'typeText', value: 'a@b.c', replace: false });
    session.record({ name: 'tap', node: redacted({ ref: { id: 'go', revision: 'r2' }, role: 'button', name: 'Subscribe' }) });
    await session.conclude('passed', 'subscribed', undefined, [{ role: 'textbox', name: 'Email', check: 'value', expected: 'a@b.c' }]);
    expect(cache.staged.some((entry) => entry.kind === 'write')).toBe(false);
    expect(session.cacheInfo?.detail).toContain('cannot verify the final action');
  });

  it('withholds a recording when an unexplained alert disappeared before settlement', async () => {
    const alert: SemanticNode = { ref: { id: 'err', revision: 'r1' }, role: 'alert', text: 'Save failed' };
    const cache = fakeContext(noEntry.store.read);
    const host = makeHost(['/home', '/form', '/form'], [[], [alert, savedMarker], [savedMarker]]);
    let latest: Awaited<ReturnType<typeof host.observe>> | undefined;
    const session = makeSession(cache, { ...host, latest: () => latest });
    await session.begin();
    session.record({ name: 'navigate', url: '/form' });
    latest = await host.observe('raw');
    await session.conclude('passed', 'saved', undefined, [savedCheck]);
    expect(cache.staged.some((entry) => entry.kind === 'write')).toBe(false);
    expect(session.cacheInfo?.detail).toContain('unexpected-alert');
  });

  it.each([
    ['Receipt', 'button', 'direct'], ['Receipt', 'row', 'direct'], ['removed', 'button', 'direct'], ['Following', 'button', 'direct'],
    ['Receipt', 'button', 'dialog'], ['Receipt', 'row', 'modal'],
  ] as const)('accepts a tap changing to %s and keeps the %s title (%s)', async (change, titleRole, flow) => {
    const toggle = change === 'Following';
    const initial = toggle ? 'Follow' : 'Pay';
    const row = (title: string, done: boolean, paid = done) => {
      const ref = (id: string) => ({ id, revision: done ? 'r2' : 'r1' });
      const button = { role: 'button', ref: ref('action'), name: done ? change : initial };
      const children: SemanticNode[] = [];
      if (titleRole === 'button') {
        children.push({ role: 'text', ref: ref('label'), text: 'Active' }, { role: 'button', ref: ref('title'), name: title });
      }
      if (titleRole === 'row') children.push({ role: 'button', ref: ref('details'), name: 'Details' });
      if (!toggle) children.push({ role: 'status', ref: ref('status'), testId: 'payment', text: paid ? 'Paid' : 'Pending' });
      if (!done || change !== 'removed') children.push(button);
      const name = titleRole === 'row' ? { name: title } : {};
      return [{ role: 'row', ref: ref('row'), testId: 'item', ...name, children }, ...children];
    };
    const before = row('Budget', false);
    const after = row('Budget', true);
    const cache = fakeContext(noEntry.store.read);
    const dialog = { role: 'button', ref: { id: 'confirm', revision: 'r2' }, name: 'Confirm' };
    const background = flow === 'modal' ? [] : before;
    const middle = flow === 'direct' ? [] : [[...background, { role: 'dialog', ref: { id: 'modal', revision: 'r2' }, children: [dialog] }, dialog]];
    const host = makeHost(Array<string>(6).fill('/list'), [before, before, ...middle, row('Forecast', true), after]);
    let latest: Awaited<ReturnType<typeof host.observe>> | undefined;
    const session = makeSession(cache, { ...host, latest: () => latest });
    await session.begin();
    latest = await host.observe('raw');
    session.beforeDispatch();
    session.record({ name: 'tap', node: nodeMap(before).get('action')! });
    if (flow !== 'direct') {
      latest = await host.observe('raw');
      session.beforeDispatch();
      session.record({ name: 'tap', node: redacted(dialog) });
    }
    const proposal = [{ node: toggle ? 'action' : 'status', check: 'exact', expected: toggle ? change : 'Paid' }];
    latest = await host.observe('raw');
    expect(session.recordChecks(proposal)).toBe('ambiguous-baseline');
    latest = await host.observe('raw');
    const checks = session.recordChecks(proposal);
    if (typeof checks === 'string') throw new Error(checks);
    await session.conclude('passed', 'updated', undefined, checks);
    const trace = stagedTrace(cache);
    expect(trace.verify).toEqual(checks);

    if (toggle) return;
    const stale = row('Budget', false, true);
    const tap = vi.fn();
    const replay = makeSession(entryContext(trace), {
      ...makeHost(['/list'], [stale]),
      actions: { tap } as unknown as ExecutorActions,
    });
    await replay.begin();
    expect(tap).not.toHaveBeenCalled();
    expect(replay.cacheInfo).toMatchObject({ reason: 'end-mismatch', replayedActions: 0 });
  });

  it('requires generated checks that uniquely identify the result within the requested section', async () => {
    const other = { ...savedMarker, ref: { id: 'other', revision: 'r1' } };
    const section: SemanticNode = { role: 'region', ref: { id: 'r', revision: 'r1' }, testId: 'billing', children: [savedMarker] };
    const scoped = { ...savedCheck, withinTestId: 'billing' };
    const record = async (verify?: ActionTrace['verify']) => {
      const context = fakeContext(async () => ({ status: 'miss' }));
      const session = makeSession(context, makeHost(['/start', '/settings'], [[], [section, savedMarker, other]]));
      await session.begin();
      session.record({ name: 'navigate', url: '/settings' });
      await session.conclude('passed', 'opened settings', undefined, verify);
      return context.staged.filter((entry) => entry.kind === 'write');
    };
    expect(await record()).toEqual([]);
    expect(await record([savedCheck])).toEqual([]);
    expect(await record([{ ...scoped, expected: 'draft' }])).toEqual([]);
    expect(await record([scoped])).toMatchObject([{ trace: { verify: [scoped] } }]);
  });

  it('records nothing when a unique() value is spelled by another param, and says so in the step detail', async () => {
    const context = fakeContext(noEntry.store.read);
    const session = makeSession(context, makeHost(['/reminders', '/reminders/7'], [[], [savedMarker]]), {
      params: { title: 'Daily', frequency: 'Daily' },
      templates: [{ pointer: '/title', value: 'Daily' }],
    });
    await session.begin();
    session.record({ name: 'navigate', url: '/reminders/new?title=Daily&frequency=Daily' });
    await session.conclude('passed', 'created the Daily reminder', undefined, [savedCheck]);
    expect(context.staged).toEqual([]);
    expect(session.cacheInfo).toMatchObject({ mode: 'missed', notRecorded: 'param-collision' });


  });

  it('accepts the settled destination after a redirect between generated URLs', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const host = makeHost(['/pricing', '/projects/0c1d2e3f4a5b', '/projects/ab12cd34ef56'], [[], [], [savedMarker]]);
    const redirected = makeSession(entryContext({ endPath: '/projects/95488a620f65', verify: [savedCheck] }), { ...host, remainingMs: () => 5000 });
    expect((await redirected.begin())?.status).toBe('passed');
  });

  it('self-finalizes on a minted-id route match, and refuses non-matching end routes even when checks pass', async () => {
    const minted = makeSession(entryContext({ endPath: '/projects/95488a620f65', verify: [savedCheck] }), makeHost(['/pricing', '/projects/0c1d2e3f4a5b'], [[], [savedMarker]]));
    expect((await minted.begin())?.status).toBe('passed');
    expect(minted.cacheInfo).toMatchObject({ mode: 'self-finalized' });

    for (const [endPath, livePath] of [
      ['/projects/95488a620f65', '/customers'],
      ['/products/summer-sneaker', '/products/winter-boot'],
      ['/task?mode=safe', '/task?mode=unsafe'],
    ] as const) {
      const mismatched = makeSession(entryContext({ endPath, verify: [savedCheck] }), makeHost(['/pricing', livePath], [[], [savedMarker]]));
      expect(await mismatched.begin(), `${endPath} vs ${livePath}`).toBeUndefined();
      expect(mismatched.replayedPrefix?.stopReason).toBe('end-mismatch');
      expect(mismatched.cacheInfo?.mode).toBe('agent-concluded');
    }
  });

  it('refuses to self-finalize on missing checks or unexpected alerts and identifies the cause', async () => {
    const announcer = { role: 'alert', name: 'Acme Notes', check: 'visible' } as const;
    const declined: SemanticNode = { ref: { id: 'd1', revision: 'r1' }, role: 'alert', name: 'Card declined' };

    const missing = makeSession(entryContext({ endPath: '/customers', verify: [announcer, savedCheck] }), makeHost(['/pricing', '/customers'], [[], [savedMarker]]));
    expect(await missing.begin()).toBeUndefined();
    expect(missing.replayedPrefix).toMatchObject({ stopReason: 'end-mismatch', replayedActions: ['navigate to "/customers"'] });
    expect(missing.cacheInfo).toEqual({
      mode: 'agent-concluded',
      reason: 'end-mismatch',
      replayedActions: 1,
      totalActions: 1,
      entry: 'a'.repeat(64),
      detail: expect.stringContaining('check 1'),
    });

    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    for (const alertPath of ['/pricing', '/customers']) {
      const raised = makeSession(entryContext({ endPath: '/customers', verify: [savedCheck] }), {
        ...makeHost(['/pricing', alertPath, '/customers'], [[], [declined], [savedMarker]]),
        remainingMs: () => 30_000,
      });
      expect(await raised.begin()).toBeUndefined();
      expect(raised.cacheInfo).toMatchObject({
        reason: 'end-mismatch',
        detail: expect.stringContaining('unexpected-alert'),
      });
    }
  });

  it('stops before dispatch when the outcome already holds, but replays a change to the same status', async () => {
    const navigate = vi.fn();
    const already = makeSession(entryContext({
      endPath: '/customers',
      verify: [savedCheck, { testId: 'amount', check: 'value', expected: '25' }],
    }), {
      ...makeHost(['/customers'], [[savedMarker]]),
      actions: { navigate } as unknown as ExecutorActions,
    });
    expect(await already.begin()).toBeUndefined();
    expect(already.cacheInfo).toMatchObject({ reason: 'end-mismatch', replayedActions: 0 });
    expect(navigate).not.toHaveBeenCalled();

    const panel = (name: string, status: SemanticNode) => [{ role: 'group', name, testId: 'panel', ref: { id: 'g', revision: 'r1' }, children: [status] }, status];
    const draft: SemanticNode = { ref: { id: 'd', revision: 'r1' }, role: 'status', name: 'Marker', text: 'draft' };
    const switched = makeSession(entryContext({
      startPath: '/form', endPath: '/form',
      verify: [{ ...savedCheck, withinTestId: 'panel', withinLabel: 'Billing' }],
      actions: [
        { name: 'tap', summary: 'select billing', target: { role: 'button', name: 'Billing' } },
        { name: 'tap', summary: 'save', target: { role: 'button', name: 'Save' } },
      ],
    }), {
      ...makeHost(['/form', '/form', '/form'], [
        [...panel('Shipping', savedMarker), { role: 'button', ref: { id: 'b', revision: 'r1' }, name: 'Billing' }],
        [...panel('Billing', draft), { role: 'button', ref: { id: 's', revision: 'r2' }, name: 'Save' }],
        panel('Billing', savedMarker),
      ]),
      actions: { tap: async () => undefined } as unknown as ExecutorActions,
    });
    expect((await switched.begin())?.status).toBe('passed');
    const submit: SemanticNode = { ref: { id: 's', revision: 'r1' }, role: 'button', name: 'Submit' };
    const host = makeHost(['/form', '/form'], [[submit, draft], [submit, savedMarker]]);
    const produced = makeSession(
      entryContext({
        actions: [{ name: 'tap', summary: 'tap button "Submit"', target: { role: 'button', name: 'Submit' } }],
        startPath: '/form',
        endPath: '/form',
        verify: [savedCheck],
      }),
      { ...host, actions: { tap: async () => undefined } as unknown as ExecutorActions },
    );
    expect((await produced.begin())?.status).toBe('passed');
    expect(produced.cacheInfo?.mode).toBe('self-finalized');
  });

  it('updates stale checks when the executor settled an end-mismatch without acting, or only called a read-only tool', async () => {
    const stale = { ...savedCheck, expected: 'stored' };
    const noAction = entryContext({ endPath: '/customers', verify: [stale] });
    const settled = recordingSession(noAction, ['/pricing', '/customers', '/customers'], [[], [savedMarker]]);
    await settled.begin();
    expect(settled.replayedPrefix?.stopReason).toBe('end-mismatch');
    await settled.conclude('passed', 'the customers page is open', undefined, [savedCheck]);
    expect(stagedTrace(noAction).verify).toEqual([savedCheck]);
    expect(stagedTrace(noAction).actions.map((action) => action.name)).toEqual(['navigate']);

    for (const [completed, recorded] of [
      [undefined, 'tool'],
      [{ tool: 'read_status', input: {}, output: { saved: true } }, 'callTool'],
    ] as const) {
      const withTool = entryContext({ endPath: '/customers', verify: [stale] });
      const session = recordingSession(withTool, ['/pricing', '/customers', '/customers'], [[], [savedMarker]]);
      await session.begin();
      expect(session.replayedPrefix?.stopReason).toBe('end-mismatch');
      session.recordToolCall('read_status', completed);
      await session.conclude('passed', 'the customers page is open', undefined, [savedCheck]);
      expect(stagedTrace(withTool).actions.map((action) => action.name)).toEqual(['navigate', recorded]);
    }
  });

  it('awaits eviction when a read-only handoff cannot validate a replacement check', async () => {
    const deleted: string[] = [];
    const context = entryContext({ endPath: '/customers', verify: [savedCheck] });
    context.store.delete = async (keyHash) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      deleted.push(keyHash);
    };
    const session = recordingSession(context, ['/pricing', '/customers', '/customers']);
    await session.begin();
    expect(session.replayedPrefix?.stopReason).toBe('end-mismatch');
    await session.conclude('passed', 'saved after all', undefined, [savedCheck]);
    expect(context.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);
    expect(deleted).toEqual(['a'.repeat(64)]);
  });

  it('evicts a consumed entry on step failure, never on no-verdict, unconsumed miss, or read-only mode', async () => {
    for (const [label, context, outcome, expected] of [
      ['consumed failed', entryContext({ endPath: '/customers', verify: [savedCheck] }), 'failed', ['a'.repeat(64)]],
      ['consumed no-verdict', entryContext({ endPath: '/customers', verify: [savedCheck] }), 'no-verdict', []],
      ['miss failed', fakeContext(async () => ({ status: 'miss' })), 'failed', []],
      ['read-only failed', { ...entryContext({ endPath: '/customers', verify: [savedCheck] }), mode: 'read-only' as const }, 'failed', []],
    ] as const) {
      const deleted: string[] = [];
      context.store.delete = async (keyHash) => { deleted.push(keyHash); };
      const session = makeSession(context, makeHost(['/pricing', '/customers']));
      await session.begin();
      await session.conclude(outcome, undefined);
      expect(deleted, label).toEqual(expected);
      expect(context.staged.filter((entry) => entry.kind !== 'decided'), label).toHaveLength(0);
    }
  });

  it('does not stage an eviction outcome when deleting a consumed entry rejects', async () => {
    const context = entryContext({ endPath: '/customers', verify: [savedCheck] });
    context.store.delete = async () => { throw new Error('store unavailable'); };
    const session = makeSession(context, makeHost(['/pricing', '/customers']));
    await session.begin();
    expect(session.replayedPrefix?.stopReason).toBe('end-mismatch');
    await expect(session.conclude('failed', undefined)).resolves.toBeUndefined();
    expect(context.staged).toEqual([]);
    const writes = await settleStagedTraces(context, { lastVerifiedStepIndex: -1, implicatesUnconfirmed: true });
    expect(writes.size).toBe(0);
  });

  it('accepts a recorded intermediate toast and stops before checkout when the message changes', async () => {
    const toast = (text: string): SemanticNode => ({ ref: { id: 'a', revision: '1' }, role: 'alert', text });
    const added = toast('Added to cart');
    const cache = fakeContext(noEntry.store.read);
    const host = makeHost(['/cart', '/cart', '/receipt'], [[], [added], [savedMarker]]);
    let latest: Awaited<ReturnType<typeof host.observe>> | undefined;
    const session = makeSession(cache, { ...host, latest: () => latest });
    await session.begin();
    session.record({ name: 'pressKey', key: 'Enter' });
    latest = await host.observe('raw');
    session.beforeDispatch();
    session.record({ name: 'pressKey', key: 'Enter' });
    latest = undefined;
    await session.conclude('passed', 'checked out', undefined, [savedCheck]);
    const trace = stagedTrace(cache);
    const press = vi.fn();
    const withRetry = { ...trace, actions: [...trace.actions, trace.actions[0]!] };
    const lingering = makeSession(entryContext(withRetry), {
      ...makeHost(['/cart', '/cart', '/cart', '/receipt'], [[], [added], [added], [savedMarker]]),
      actions: { pressKey: press } as unknown as ExecutorActions,
    });
    expect(await lingering.begin()).toBeUndefined();
    expect(press).toHaveBeenCalledTimes(2);
    expect(lingering.cacheInfo?.detail).toContain('unexpected alert');

    for (const alert of [added, toast('Out of stock')]) {
      const pressKey = vi.fn();
      const replay = makeSession(entryContext(trace), {
        ...makeHost(['/cart', '/cart', '/receipt'], [[], [alert], [savedMarker]]),
        actions: { pressKey } as unknown as ExecutorActions,
      });
      const verdict = await replay.begin();
      expect(pressKey).toHaveBeenCalledTimes(alert === added ? 2 : 1);
      expect(verdict?.status).toBe(alert === added ? 'passed' : undefined);
    }

    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const missed = 'every recorded action ran, but the recorded end state did not show on /receipt: ';
    for (const [path, last, detail] of [
      ['/receipt', [savedMarker], undefined],
      ['/receipt', [added, savedMarker], `${missed}unexpected-alert`],
      ['/cart', [savedMarker], `${missed}destination unavailable`],
    ] as const) {
      const observed = makeHost(['/cart', '/cart', '/receipt', path], [[], [added], [added, savedMarker], [...last]]);
      const fading = makeSession(entryContext(trace), {
        ...observed,
        remainingMs: () => 30_000,
        actions: { pressKey: vi.fn() } as unknown as ExecutorActions,
      });
      expect((await fading.begin())?.status).toBe(detail === undefined ? 'passed' : undefined);
      expect(fading.cacheInfo?.detail).toBe(detail);
    }
  });

  it('stages nothing when a step changes nothing, and keeps a recording preflight did not exercise', async () => {
    const button: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'button', name: 'Copy link' };
    const missCtx = fakeContext(noEntry.store.read);
    const missSession = makeSession(missCtx, makeHost(['/share', '/share'], [[button]]));
    await missSession.begin();
    missSession.record({ name: 'tap', node: redacted(button) });
    await missSession.conclude('passed', 'copied', undefined, [{ role: 'button', name: 'Copy link', check: 'visible' }]);
    expect(missCtx.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);

    let deleted = 0;
    const base = entryContext({ actions: [{ name: 'tap', summary: 'tap button "Save"', target: { role: 'button', name: 'Save' } }], startPath: '/form', verify: [savedCheck] });
    const hitCtx: AgentCacheContext = { ...base, store: { ...base.store, delete: async () => { deleted += 1; } } };
    const save: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'button', name: 'Save' };
    const hitHost = makeHost(['/form', '/form', '/form'], [[save, savedMarker]]);
    const hitSession = makeSession(hitCtx, { ...hitHost, actions: { tap: async () => undefined } as unknown as ExecutorActions });
    expect(await hitSession.begin()).toBeUndefined();
    expect(hitSession.verifyOnly).toBe(false);
    expect(hitSession.recording).toBe(true);
    await hitSession.conclude('passed', 'already saved', undefined, [savedCheck]);
    expect(hitCtx.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);
    expect(deleted).toBe(0);
  });

  it('degrades observation errors at baseline or passing screen to no-stage, and propagates runtime hard stops', async () => {
    const blindCtx = fakeContext(async () => ({ status: 'miss' }));
    const blind = makeSession(blindCtx, { ...makeHost(['/', '/billing']), observe: async () => { throw new Error('no surface'); } });
    await expect(blind.begin()).resolves.toBeUndefined();
    blind.record({ name: 'navigate', url: '/billing' });
    await blind.conclude('passed', 'done', undefined, [savedCheck]);
    expect(blindCtx.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);

    const lateErrorCtx = fakeContext(async () => ({ status: 'miss' }));
    let looks = 0;
    const lateError = makeSession(lateErrorCtx, {
      ...makeHost(['/', '/billing']),
      observe: async () => {
        looks += 1;
        if (looks > 1) throw new Error('surface went away');
        return { kind: 'semantic', nodes: nodeMap([]), viewport: { width: 1280, height: 720 } };
      },
    });
    await lateError.begin();
    lateError.record({ name: 'navigate', url: '/billing' });
    await expect(lateError.conclude('passed', 'done', undefined, [savedCheck])).resolves.toBeUndefined();
    expect(lateErrorCtx.staged.filter((entry) => entry.kind !== 'decided')).toHaveLength(0);

    for (const when of ['baseline', 'passing screen'] as const) {
      let count = 0;
      const host: StepCacheHost = {
        ...makeHost(['/', '/billing']),
        observe: async () => {
          count += 1;
          if (when === 'baseline' || count > 1) throw new AgentError('CANCELLED', 'the attempt was cancelled');
          return { kind: 'semantic', nodes: nodeMap([]), viewport: { width: 1280, height: 720 } };
        },
      };
      const session = makeSession(fakeContext(async () => ({ status: 'miss' })), host);
      if (when !== 'baseline') {
        await session.begin();
        session.record({ name: 'navigate', url: '/billing' });
      }
      const pending = when === 'baseline' ? session.begin() : session.conclude('passed', 'done', undefined, [savedCheck]);
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    }
  });

  it.each(['unchanged', 'new message', 'already saved', 'new count', 'different operation'])('rechecks the recorded constraints after a stale tap (%s)', async (state) => {
    const counter = state === 'new count' || state === 'different operation';
    const taps: string[] = [];
    const location = 'https://fixture.test/settings';
    const engine = defineEngine({
      name: 'fake', version: '1', platform: 'custom', appIdentity: () => 'fake',
      start: startWith({
        actions: { kinds: LOCATOR_ACTION_KINDS },
        observe: async () => {
          if (taps.length === 2) return engineSnapshot([savedMarker], { location });
          if (counter) {
            const label = state === 'new count' ? 'Checkout (5)' : 'Refund (5)';
            return engineSnapshot([{ ref: { id: taps.length ? 'new' : 'old', revision: '' }, role: 'button', name: taps.length ? label : 'Checkout (3)', testId: 'checkout' }], { location });
          }
          const text = taps.length && state === 'new message' ? 'Share location' : 'Record voice notes';
          return engineSnapshot([{ ref: { id: 'dialog', revision: '' }, role: 'alert', name: 'Permission', children: [
            { ref: { id: 'msg', revision: '' }, role: 'text', text },
            { ref: { id: taps.length ? 'new' : 'old', revision: '' }, role: 'button', name: 'Allow', testId: 'allow' },
          ] }, ...(taps.length && state === 'already saved' ? [savedMarker] : [])], { location });
        },
        perform: async (ref) => {
          taps.push(ref.id);
          if (taps.length === 1) throw new EngineError('NODE_STALE', 'remounted', { retryable: true });
        },
      }),
    });
    const target = counter
      ? { role: 'button', testId: 'checkout', actionLabelPattern: 'Checkout ({integer})' }
      : { role: 'button', testId: 'allow', alertText: 'Record voice notes' };
    const context = entryContext({ startPath: location, actions: [{ name: 'tap', summary: 'tap', target }] });
    const { fixtures } = await attemptFixtures(engine, {
      cache: { ...context, mode: 'read-only', strict: { advice: 're-record', recordAdvice: 'record' } },
      config: { agents: { default: { executor: { name: 'test', async runStep() { throw new Error('unexpected hand-off'); } } } } },
    });
    const succeeds = state === 'unchanged' || state === 'new count';
    const [step] = await Promise.allSettled([fixtures.agent.act(counter ? 'check out' : 'allow voice notes')]);
    expect(step).toMatchObject(succeeds ? { status: 'fulfilled' } : { status: 'rejected', reason: { code: 'REPLAY_STALE' } });
    expect(taps).toEqual(succeeds ? ['old', 'new'] : ['old']);
  });

  describe('replay on an engine', () => {
    const location = 'https://fixture.test/checkout';
    const alert: SemanticNode = { ref: { id: 'declined', revision: '' }, role: 'alert', text: 'Card declined' };
    const button = (name: string): SemanticNode => ({ ref: { id: name, revision: '' }, role: 'button', name });
    const tap = (name: string) => ({ name: 'tap', summary: `tap ${name}`, target: { role: 'button', name } }) as const;

    async function replayOnEngine(options: {
      readonly actions: ActionTrace['actions'];
      readonly screen: () => SemanticNode[];
      readonly perform: (id: string, kind: string) => void;
      readonly onAction?: () => void;
    }) {
      vi.useFakeTimers();
      vi.setTimerTickMode('nextTimerAsync');
      const contexts: Pick<StepExecutorContext, 'verifyOnly' | 'replayedPrefix'>[] = [];
      const engine = defineEngine({
        name: 'fake', version: '1', platform: 'custom', appIdentity: () => 'fake',
        start: startWith({
          actions: { kinds: LOCATOR_ACTION_KINDS },
          observe: async () => engineSnapshot(options.screen(), { location }),
          perform: async (ref, action) => options.perform(ref.id, action.kind),
        }),
      });
      const { fixtures } = await attemptFixtures(engine, {
        budgetMs: 60_000,
        cache: entryContext({ startPath: location, endPath: location, actions: options.actions }),
        config: { agents: { default: { executor: {
          name: 'test',
          async runStep({ verifyOnly, replayedPrefix }) {
            contexts.push({ ...(verifyOnly === undefined ? {} : { verifyOnly }), ...(replayedPrefix === undefined ? {} : { replayedPrefix }) });
            return { status: 'passed', summary: 'checked the screen' };
          },
        } } } },
      });
      const result = await fixtures.agent.act('pay the order', options.onAction === undefined ? {} : { onAction: options.onAction });
      return { result, contexts };
    }

    it('hands over for verification only when a retried first tap finds a new alert', async () => {
      const taps: string[] = [];
      const { result, contexts } = await replayOnEngine({
        actions: [tap('Pay')],
        screen: () => taps.length ? [alert, button('Pay')] : [button('Pay')],
        perform: (id) => {
          taps.push(id);
          throw new EngineError('NODE_STALE', 'remounted', { retryable: true });
        },
      });
      expect(taps).toEqual(['Pay']);
      expect(contexts).toEqual([{ verifyOnly: true, replayedPrefix: { replayedActions: [], totalActions: 1, stopReason: 'end-mismatch' } }]);
      expect(result.cache).toMatchObject({ mode: 'agent-concluded', reason: 'end-mismatch', detail: expect.stringContaining('unexpected alert') });
    });

    it.each(['new', 'recorded'])('handles a %s alert that shows only while scrolling to a text', async (kind) => {
      let swipes = 0;
      const taps: string[] = [];
      const { contexts } = await replayOnEngine({
        actions: [
          { name: 'scrollUntil', summary: 'scroll to Pay', text: 'Pay', direction: 'down' },
          { ...tap('Pay'), ...(kind === 'recorded' ? { alertDigest: alertDigest([redacted(alert)])! } : {}) },
        ],
        screen: () => {
          if (taps.length) return [savedMarker];
          return [[button('Coupons')], [alert, button('Shipping')], [button('Pay')]][Math.min(swipes, 2)]!;
        },
        perform: (id, action) => {
          if (action === 'swipe') swipes += 1;
          if (action === 'tap') taps.push(id);
        },
      });
      expect({ swipes, taps }).toEqual(kind === 'new' ? { swipes: 1, taps: [] } : { swipes: 2, taps: ['Pay'] });
      expect(contexts.map(({ verifyOnly }) => verifyOnly)).toEqual(kind === 'new' ? [true] : []);
    });

    it.each([
      { stage: 'before the next action', actions: [tap('Review'), tap('Pay')] },
      { stage: 'at the end check', actions: [tap('Review')] },
    ])('stops on an alert that only the onAction look saw $stage', async ({ actions }) => {
      const taps: string[] = [];
      let dismissed = false;
      const { contexts } = await replayOnEngine({
        actions,
        screen: () => {
          if (!taps.length) return [button('Review')];
          return [...(dismissed ? [] : [alert]), ...(actions.length === 1 || taps.length === 2 ? [savedMarker] : [button('Pay')])];
        },
        perform: (id) => { taps.push(id); },
        onAction: () => { dismissed = true; },
      });
      expect(taps).toEqual(['Review']);
      expect(contexts).toMatchObject([{ verifyOnly: true, replayedPrefix: { replayedActions: ['tap Review'], stopReason: 'end-mismatch' } }]);
    });

    it('replays when the onAction look still saw the alert that the last action answered', async () => {
      const taps: string[] = [];
      let gone = false;
      const { result, contexts } = await replayOnEngine({
        actions: [tap('Review'), { ...tap('Allow'), alertDigest: alertDigest([redacted(alert)])! }],
        screen: () => {
          if (!taps.length) return [button('Review')];
          return [...(gone ? [] : [alert]), taps.length === 1 ? button('Allow') : savedMarker];
        },
        perform: (id) => { taps.push(id); },
        onAction: () => { gone = taps.length === 2; },
      });
      expect(taps).toEqual(['Review', 'Allow']);
      expect(contexts).toEqual([]);
      expect(result.cache).toMatchObject({ mode: 'self-finalized' });
    });
  });

  it('does not count a folded scroll stopped between repeats as a completed action', async () => {
    const list: SemanticNode = { ref: { id: 'list', revision: 'r1' }, role: 'list', name: 'Orders' };
    const declined: SemanticNode = { ref: { id: 'd', revision: 'r1' }, role: 'alert', text: 'Card declined' };
    const scroll = vi.fn();
    const session = makeSession(entryContext({
      startPath: '/orders',
      actions: [{ name: 'scroll', summary: 'scroll down x2', direction: 'down', times: 2, target: { role: 'list', name: 'Orders' } }],
    }), { ...makeHost(['/orders', '/orders'], [[list], [list, declined]]), actions: { scroll } as unknown as ExecutorActions });
    expect(await session.begin()).toBeUndefined();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(session.replayedPrefix).toEqual({ replayedActions: [], totalActions: 1, stopReason: 'end-mismatch' });
    expect(session.cacheInfo).toMatchObject({ mode: 'agent-concluded', replayedActions: 0, totalActions: 1 });
    expect(session.verifyOnly).toBe(true);
  });

  it.each([{ withinTestId: 'mic' }, { within: 'Enable microphone?' }, { alertText: 'Record voice notes' }])('accepts only the targeted alert with scope %j', async (scope) => {
    const allow: SemanticNode = { ref: { id: 'allow', revision: 'r1' }, role: 'button', testId: 'allow' };
    const message: SemanticNode = { ref: { id: 'purpose', revision: 'r1' }, role: 'text', name: 'Record voice notes' };
    const dialog: SemanticNode = {
      ref: { id: 'prompt', revision: 'r1' }, role: 'alert', testId: 'mic', name: 'Enable microphone?', children: [allow, message],
    };
    const trace: Partial<ActionTrace> = {
      actions: [
        { name: 'navigate', summary: 'navigate to "/settings"', url: '/settings' },
        { name: 'tap', summary: 'grant microphone access', target: { role: 'button', testId: 'allow', ...scope } },
      ],
      endPath: '/settings',
      verify: [savedCheck],
    };
    const taps: string[] = [];
    const run = (screen: SemanticNode[]) => makeSession(entryContext(trace), {
      ...makeHost(['/home', '/settings', '/settings'], [[], screen, [savedMarker]]),
      actions: { navigate: async () => undefined, tap: async ({ id }: { id: string }) => taps.push(id) } as unknown as ExecutorActions,
    }).begin();
    expect((await run([dialog, allow, message]))?.status).toBe('passed');
    const body: SemanticNode = { ref: { id: 'body', revision: 'r1' }, role: 'group', children: [{ ...message, role: 'paragraph' }] };
    expect((await run([{ ...dialog, children: [allow, body] }, allow, body]))?.status).toBe('passed');
    const excluded = [{ ...body, states: { hidden: true } }, { ...body, role: 'button' }, { ...body, role: 'dialog' }];
    for (const child of 'alertText' in scope ? excluded : []) {
      expect(await run([{ ...dialog, children: [allow, child] }, allow, child])).toBeUndefined();
    }
    const warning: SemanticNode = { ref: { id: 'other', revision: 'r1' }, role: 'alert', name: 'Account locked' };
    expect(await run([dialog, allow, warning])).toBeUndefined();
    expect(taps).toEqual(['allow', 'allow']);
  });

  it.each([
    { name: 'scroll', direction: 'down', summary: 'scroll down' },
    { name: 'scrollUntil', direction: 'down', text: 'Pay', summary: 'scroll to Pay' },
  ] as const)('stops before $name can move a completed payment out of view', async (scroll) => {
    const screens: SemanticNode[][] = [[], [savedMarker], []];
    const host = makeHost(['/cart', '/cart', '/cart'], screens);
    const submit = vi.fn();
    const move = vi.fn(() => screens.shift());
    const session = makeSession(entryContext({
      startPath: '/cart',
      actions: [
        { name: 'pressKey', key: 'Enter', summary: 'submit' },
        scroll,
        { name: 'pressKey', key: 'Enter', summary: 'confirm' },
      ],
      verify: [savedCheck],
    }), { ...host, actions: { pressKey: submit, scroll: move, scrollUntil: move } as unknown as ExecutorActions });
    expect(await session.begin()).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(move).not.toHaveBeenCalled();
    expect(session.verifyOnly).toBe(true);
  });

  it('measures evidence from the page a recorded navigate opened, for both targeted and free follow-up actions', async () => {
    const home: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'heading', name: 'Home' };
    const off: SemanticNode = { ref: { id: 's', revision: 'r1' }, role: 'switch', name: 'Email alerts' };
    const on: SemanticNode = { ...off, states: { checked: true } };
    const targetedTrace: Partial<ActionTrace> = {
      actions: [
        { name: 'navigate', summary: 'navigate to "/settings"', url: '/settings' },
        { name: 'tap', summary: 'tap switch "Email alerts"', target: { role: 'switch', name: 'Email alerts' } },
      ],
      endPath: '/settings',
      verify: [{ role: 'switch', name: 'Email alerts', check: 'checked' }],
    };
    const replayTargeted = (screens: (readonly SemanticNode[])[]) => {
      const host = makeHost(['/home', ...Array.from({ length: 8 }, () => '/settings')], screens);
      return makeSession(entryContext(targetedTrace), {
        ...host,
        actions: { navigate: async () => undefined, tap: async () => undefined } as unknown as ExecutorActions,
      });
    };
    expect((await replayTargeted([[home], [off], [on]]).begin())?.status).toBe('passed');
    expect((await replayTargeted([[home, on], [off], [on]]).begin())?.status).toBe('passed');
    const alreadyOn = replayTargeted([[home], [on]]);
    expect(await alreadyOn.begin()).toBeUndefined();
    expect(alreadyOn.cacheInfo).toMatchObject({ mode: 'agent-concluded', reason: 'end-mismatch', replayedActions: 1 });
    expect(alreadyOn.verifyOnly).toBe(true);
    const alert: SemanticNode = { ref: { id: 'error', revision: 'r1' }, role: 'alert', text: 'Account locked' };
    const locked = replayTargeted([[home], [off, alert], [on]]);
    expect(await locked.begin()).toBeUndefined();
    expect(locked.cacheInfo).toMatchObject({ reason: 'end-mismatch', replayedActions: 1 });
    expect(locked.verifyOnly).toBe(true);

    const field: SemanticNode = { ref: { id: 'f', revision: 'r1' }, role: 'textbox', name: 'Email' };
    const subscribed: SemanticNode = { ref: { id: 'ok', revision: 'r1' }, role: 'status', text: "You're subscribed" };
    const freeTrace: Partial<ActionTrace> = {
      actions: [
        { name: 'navigate', summary: 'navigate to "/newsletter"', url: '/newsletter' },
        { name: 'typeText', summary: 'type "a@b.c"', value: 'a@b.c', replace: false },
        { name: 'pressKey', summary: 'press "Enter"', key: 'Enter' },
      ],
      endPath: '/newsletter',
      verify: [{ role: 'status', check: 'exact', expected: "You're subscribed" }],
    };
    const replayFree = (screens: (readonly SemanticNode[])[]) => {
      const host = makeHost(['/home', ...Array.from({ length: 8 }, () => '/newsletter')], screens);
      return makeSession(entryContext(freeTrace), {
        ...host,
        actions: { navigate: async () => undefined, typeText: async () => undefined, pressKey: async () => undefined } as unknown as ExecutorActions,
      });
    };
    expect((await replayFree([[home], [field], [field], [field, subscribed]]).begin())?.status).toBe('passed');
    const alreadySubscribed = replayFree([[home], [field], [field, subscribed]]);
    expect(await alreadySubscribed.begin()).toBeUndefined();
    expect(alreadySubscribed.cacheInfo).toMatchObject({ mode: 'agent-concluded', reason: 'end-mismatch', replayedActions: 2 });
  });

  it('takes no look of the end wait as the end state once the screen moved off the recorded route', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const startedMs = Date.now();
    const context = entryContext({ endPath: '/customers', verify: [savedCheck] });
    const host = { ...makeHost(['/pricing', '/customers', ...Array.from({ length: 60 }, () => '/elsewhere')], [[], [], [savedMarker]]), remainingMs: () => 60_000 };
    const session = makeSession(context, host, { assertionTimeout: 30_000 });
    expect(await session.begin()).toBeUndefined();
    expect(session.cacheInfo).toMatchObject({ reason: 'end-mismatch' });
    expect(Date.now() - startedMs).toBeGreaterThanOrEqual(30_000);
  });

  it('stages the entry it replayed whole to keep, reuses the start capture for the first relocation, and reports the recorded verdict', async () => {
    const context = entryContext({ endPath: '/customers' });
    let captures = 0;
    const host = makeHost(['/pricing', '/customers#top'], [[], [savedMarker]]);
    const session = makeSession(context, { ...host, observe: async (mode: SettleMode) => { captures += 1; return host.observe(mode); } });
    const verdict = await session.begin();
    expect(verdict?.status).toBe('passed');
    expect(verdict?.summary).toContain('recorded verdict: opened the customers page');
    session.record({ name: 'navigate', url: '/customers' });
    await session.conclude('passed', verdict?.summary);
    expect(context.staged).toMatchObject([{ kind: 'keep', keyHash: 'a'.repeat(64), step: { index: 1, firstCheck: 2, completionOrder: 1 }, recordedFor: exampleStep }]);
    expect(captures).toBe(2);

    const upgrade: SemanticNode = { ref: { id: 'u', revision: 'r1' }, role: 'button', name: 'Upgrade' };
    const log: SettleMode[] = [];
    const tapHost = makeHost(['/pricing', '/pricing'], [[upgrade], [upgrade, savedMarker]]);
    const tapSession = makeSession(
      entryContext({
        actions: [{ name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } }],
        startPath: '/pricing',
        endPath: '/pricing',
        verify: [savedCheck],
      }),
      {
        ...tapHost,
        observe: async (mode) => { log.push(mode); return tapHost.observe(mode); },
        actions: { tap: async () => undefined } as unknown as ExecutorActions,
      },
    );
    expect((await tapSession.begin())?.status).toBe('passed');
    expect(log).toEqual(['held-still', 'raw']);
  });

  it('leaves the entry file untouched across replays, rewrites after a healed hand-off, and evicts when unconfirmed', async () => {
    const directory = await tempDir('e2e-step-cache-');
    const store = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true });
    const context = (): AgentCacheContext => ({
      mode: 'read-write',
      store,
      replayEligible: true,
      strict: false,
      claimKey: () => claimedKey('a'.repeat(64)),
      staged: [],
    });
    const run = async (paths: string[], screens: (readonly SemanticNode[])[], expected = 'saved', passed = true) => {
      const current = context();
      const session = recordingSession(current, paths, screens);
      const verdict = await session.begin();
      if (session.cacheInfo?.mode === 'missed') session.record({ name: 'navigate', url: '/customers' });
      await session.conclude('passed', verdict?.summary ?? 'opened the customers page', undefined, [{ ...savedCheck, expected }]);
      await settleStagedTraces(current, { passed, lastVerifiedStepIndex: 0, implicatesUnconfirmed: true });
      return session;
    };

    const recorded = await run(['/pricing', '/customers'], [[], [savedMarker]]);
    expect(recorded.cacheInfo?.mode).toBe('missed');
    const file = join(directory, (await store.recordings()).find((entry) => entry.keyHash === 'a'.repeat(64))!.name);
    const snapshot = async () => ({ bytes: await readFile(file, 'utf8'), mtimeMs: (await stat(file)).mtimeMs });
    const written = await snapshot();
    expect((await storedTrace(store, 'a'.repeat(64))).verify).toEqual([savedCheck]);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const replayed = await run(['/pricing', '/customers'], [[], [savedMarker]]);
    expect(replayed.cacheInfo?.mode).toBe('self-finalized');
    expect(await snapshot()).toEqual(written);

    const renamed: SemanticNode = { ...savedMarker, text: 'stored' };
    const healed = await run(['/pricing', '/customers', '/customers'], [[], [], [renamed]], 'stored');
    expect(healed.replayedPrefix?.stopReason).toBe('end-mismatch');
    const rewritten = await snapshot();
    expect(rewritten.bytes).not.toBe(written.bytes);
    expect((await storedTrace(store, 'a'.repeat(64))).verify).toEqual([{ ...savedCheck, expected: 'stored' }]);

    const unconfirmed = await run(['/pricing', '/customers'], [[], [renamed]], 'stored', false);
    expect(unconfirmed.cacheInfo?.mode).toBe('self-finalized');
    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('takes the step for live progress on a hit, and hands it over only when the model must finish it', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const log: string[] = [];
    const begin = async (context: AgentCacheContext, start: string, destination = start) => {
      log.length = 0;
      let path = start;
      const host = makeHost([]);
      const session = makeSession(context, {
        ...host,
        remainingMs: () => 1_000,
        actions: { ...host.actions, navigate: async () => { path = destination; } },
        observe: async () => {
          if (log.at(-1) !== path) log.push(path);
          return { kind: 'semantic', nodes: nodeMap(path === '/customers' ? [savedMarker] : []), viewport: { width: 1280, height: 720 }, path };
        },
        replaying: (active) => log.push(active ? 'cache' : 'model'),
      });
      const verdict = await session.begin();
      return { session, verdict };
    };

    expect((await begin(entryContext({ endPath: '/customers' }), '/pricing', '/customers')).verdict?.status).toBe('passed');
    expect(log).toEqual(['cache', '/pricing', '/customers']);

    expect((await begin(entryContext({ truncated: true }), '/pricing')).session.cacheInfo).toMatchObject({ mode: 'missed', reason: 'truncated' });
    expect(log).toEqual(['cache', '/pricing', 'model']);

    expect((await begin(entryContext({ endPath: '/customers' }), '/pricing', '/moved-away')).session.replayedPrefix?.stopReason).toBe('end-mismatch');
    expect(log).toEqual(['cache', '/pricing', '/moved-away', 'model']);

    await begin(noEntry, '/pricing');
    expect(log).toEqual(['/pricing']);
  });
});

function entryContext(overrides: Partial<ActionTrace>): AgentCacheContext {
  const payload: ActionTrace = {
    verify: [savedCheck],
    actions: [{ name: 'navigate', summary: 'navigate to "/customers"', url: '/customers' }],
    executor: { name: 'recorded-agent' },
    summary: 'opened the customers page',
    ...overrides,
  };
  return {
    mode: 'read-write',
    store: {
      writable: true,
      read: async () => ({ status: 'hit', entry: buildTraceEntry(payload), bytes: 1 }),
      write: async () => undefined,
    },
    replayEligible: true,
    strict: false,
    claimKey: () => claimedKey('a'.repeat(64)),
    staged: [],
  };
}

describe('destination path settling', () => {
  it('allows an issued number in a verified mobile title only on the recorded app', async () => {
    const endPath = 'com.example / Order #4821';
    const replay = (path: string, text: string, startPath = 'com.example / Cart') => makeSession(
      entryContext({
        startPath,
        endPath,
        verify: [{ role: 'heading', check: 'pattern', expected: 'Order #{integer}' }],
      }),
      makeHost([startPath, path], [[], [{ ...savedMarker, role: 'heading', text }]]),
    ).begin();
    expect(await replay('com.example / Order #4822', 'Order #4822')).toMatchObject({ status: 'passed' });
    expect(await replay('com.other / Order #4822', 'Order #4822')).toBeUndefined();
    expect(await replay('com.example / Order #4822', 'Order #4822', endPath)).toBeUndefined();
    expect(await replay('com.example / Order #4822', 'Order #4823')).toBeUndefined();
    expect(await replay('com.example / Order #4822', 'Order cancelled')).toBeUndefined();
  });

  it('polls for a late destination up to the assertion timeout and respects a tighter step budget', async () => {
    vi.useFakeTimers();
    vi.setTimerTickMode('nextTimerAsync');
    const hostFor = (arrivesMs: number, remainingMs: number): StepCacheHost => {
      const startMs = Date.now();
      return {
        ...makeHost([]),
        observe: async () => ({
          kind: 'semantic',
          nodes: nodeMap(Date.now() - startMs < arrivesMs ? [] : [savedMarker]),
          viewport: { width: 1280, height: 720 },
          path: Date.now() - startMs < arrivesMs ? '/pricing' : '/customers',
        }),
        remainingMs: () => remainingMs,
      };
    };

    const arrived = await makeSession(entryContext({ endPath: '/customers' }), hostFor(8_000, 60_000), { assertionTimeout: 9_000 }).begin();
    expect(arrived?.status).toBe('passed');
    expect(arrived?.summary).toContain('zero-turn');

    const neverStart = Date.now();
    const timedOut = makeSession(entryContext({ endPath: '/customers' }), hostFor(Number.POSITIVE_INFINITY, 60_000));
    expect(await timedOut.begin()).toBeUndefined();
    expect(timedOut.replayedPrefix?.stopReason).toBe('end-mismatch');
    expect(Date.now() - neverStart).toBe(5000);

    const tightStart = Date.now();
    const tight = makeSession(entryContext({ endPath: '/customers' }), hostFor(Number.POSITIVE_INFINITY, 250));
    expect(await tight.begin()).toBeUndefined();
    expect(tight.replayedPrefix?.stopReason).toBe('end-mismatch');
    expect(Date.now() - tightStart).toBeLessThan(1_000);
  });
});

describe('settleStagedTraces and a re-recorded flow', () => {
  it('leaves an entry untouched when only summary, recordedBy, or gap derived reason changes, and replaces when actions change', async () => {
    const directory = await tempDir('e2e-flush-');
    const store = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true });
    const flush = async (keyHash: string, staged: ActionTrace) => {
      const context: AgentCacheContext = {
        mode: 'read-write',
        store,
        replayEligible: true,
        strict: false,
        claimKey: () => claimedKey(keyHash),
        staged: [{ kind: 'write', keyHash, step: { index: 0, firstCheck: 1, completionOrder: 1 }, trace: staged }],
      };
      await settleStagedTraces(context, { lastVerifiedStepIndex: 1, implicatesUnconfirmed: true });
    };
    const tapTrace = (summary: string, taps: number): ActionTrace => ({
      actions: Array.from({ length: taps }, (_, index) => ({
        name: 'tap' as const,
        summary: `tap ${String(index)}`,
        target: { role: 'button', name: 'Save' },
      })),
      executor: { name: 'scripted' },
      summary,
      startPath: '/records/1',
      endPath: '/records/1',
      verify: [{ role: 'status', name: 'Record state', check: 'exact', expected: 'saved' }],
    });

    await flush('c'.repeat(64), { ...tapTrace('saved the record', 1), recordedBy: { provider: 'test', model: 'A' } });
    const file = join(directory, (await store.recordings()).find((entry) => entry.keyHash === 'c'.repeat(64))!.name);
    const snapshot = async () => ({ bytes: await readFile(file, 'utf8'), mtimeMs: (await stat(file)).mtimeMs });
    const written = await snapshot();
    expect((await storedTrace(store, 'c'.repeat(64))).summary).toBe('saved the record');

    await new Promise((resolve) => setTimeout(resolve, 20));
    await flush('c'.repeat(64), { ...tapTrace('the record reads saved now', 1), recordedBy: { provider: 'test', model: 'B' } });
    expect(await snapshot()).toEqual(written);

    await flush('c'.repeat(64), tapTrace('saved after a retry', 2));
    const replaced = await snapshot();
    expect(replaced.bytes).not.toBe(written.bytes);
    expect((await storedTrace(store, 'c'.repeat(64))).actions).toHaveLength(2);

    const gapTrace = (derived?: DerivedReason): ActionTrace => ({
      actions: [
        { name: 'tool', summary: 'tool type (run-time value)', ...(derived === undefined ? {} : { derived }) },
        { name: 'tap', summary: 'tap Apply', target: { role: 'button', name: 'Apply' } },
      ],
      executor: { name: 'scripted' },
      summary: 'applied the coupon',
      startPath: '/e/iframe-form',
      endPath: '/e/iframe-form',
      verify: [{ role: 'status', name: 'Coupon', check: 'exact', expected: 'applied' }],
    });
    await flush('d'.repeat(64), gapTrace());
    const gapFile = join(directory, (await store.recordings()).find((entry) => entry.keyHash === 'd'.repeat(64))!.name);
    const gapWritten = await readFile(gapFile, 'utf8');
    await flush('d'.repeat(64), gapTrace('pixels'));
    await flush('d'.repeat(64), gapTrace('minted-token'));
    expect(await readFile(gapFile, 'utf8')).toBe(gapWritten);
  });

  it('reports not-written when the store refuses an oversized confirmed recording', async () => {
    const directory = await tempDir('e2e-flush-too-large-');
    const trace: ActionTrace = {
      actions: [{ name: 'tap', summary: 'tap Save', target: { role: 'button', name: 'Save' } }],
      executor: { name: 'scripted' },
      summary: 'saved',
      startPath: '/',
      endPath: '/',
      verify: [{ role: 'status', name: 'State', check: 'exact', expected: 'saved' }],
    };
    const outcome = async (maxBytes: number) => {
      const context: AgentCacheContext = {
        mode: 'read-write',
        store: new FileCacheStore({ directory, maxBytes, writable: true }),
        replayEligible: true,
        strict: false,
        claimKey: () => claimedKey('e'.repeat(64)),
        staged: [{ kind: 'write', keyHash: 'e'.repeat(64), step: { index: 0, firstCheck: 1, completionOrder: 1 }, trace }],
      };
      return (await settleStagedTraces(context, { lastVerifiedStepIndex: 1, implicatesUnconfirmed: true })).get(0);
    };
    expect(await outcome(16)).toBe('not-written');
    expect(await outcome(MAX_CACHE_WIRE_BYTES)).toBe('saved');
  });
});

describe('cache.strict', () => {
  const strict = (context: AgentCacheContext): AgentCacheContext => ({ ...context, mode: 'read-only', strict: { advice: 're-record it', recordAdvice: 'record it' } });

  it('fails diverged, malformed, and wrong-context recordings with REPLAY_STALE and missed cacheInfo', async () => {
    const diverged = makeSession(strict(entryContext({ endPath: '/customers', verify: [savedCheck] })), makeHost(['/pricing', '/customers']));
    await expect(diverged.begin()).rejects.toMatchObject({ code: 'REPLAY_STALE', category: 'configuration' });
    expect(diverged.cacheInfo).toMatchObject({ mode: 'missed', reason: 'end-mismatch', replayedActions: 1 });

    const navigate = vi.fn();
    const satisfied = makeSession(strict(entryContext({ endPath: '/customers' })), {
      ...makeHost(['/customers'], [[savedMarker]]),
      actions: { navigate } as unknown as ExecutorActions,
    });
    await expect(satisfied.begin()).rejects.toMatchObject({ code: 'REPLAY_STALE' });
    expect(satisfied.cacheInfo).toMatchObject({ reason: 'end-mismatch', replayedActions: 0 });
    expect(navigate).not.toHaveBeenCalled();

    const malformed = { schemaVersion: TRACE_SCHEMA_VERSION, payload: { actions: 'not a list' } } as unknown as TraceEntry;
    const unreadable = makeSession(strict(fakeContext(async () => ({ status: 'hit', entry: malformed, bytes: 1 }))), makeHost(['/']));
    await expect(unreadable.begin()).rejects.toMatchObject({ code: 'REPLAY_STALE' });

    const elsewhere = makeSession(strict(entryContext({ startPath: '/pricing', actions: [{ name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } }] })), makeHost(['/billing']));
    await expect(elsewhere.begin()).rejects.toMatchObject({ code: 'REPLAY_STALE' });
    expect(elsewhere.cacheInfo).toMatchObject({ mode: 'missed', reason: 'wrong-context' });
  });

  it('fails truncated and gap recordings with REPLAY_MISSING, rewrite advice, and partial progress', async () => {
    const tapUpgrade = { name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } } as const;
    const truncated = makeSession(
      strict(entryContext({ actions: Array.from({ length: 50 }, () => tapUpgrade), startPath: '/pricing', truncated: true })),
      makeHost(['/pricing']),
    );
    const cut = truncated.begin();
    await expect(cut).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    await expect(cut).rejects.toThrow('split the step into smaller goals');
    await expect(cut).rejects.not.toThrow('record it');

    const open = { name: 'navigate', summary: 'navigate to "/customers"', url: '/customers' } as const;
    const gapSession = makeSession(strict(entryContext({ startPath: '/pricing', actions: [open, { name: 'tool', summary: 'call create_invoice' }] })), makeHost(['/pricing', '/customers']));
    const stopped = gapSession.begin();
    await expect(stopped).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    await expect(stopped).rejects.toThrow('reaches an action that never replays (gap)');
    await expect(stopped).rejects.not.toThrow('record it');
    expect(gapSession.cacheInfo).toMatchObject({ mode: 'missed', reason: 'gap', replayedActions: 1, totalActions: 2 });
  });

  it('names the store, not the recording, when the store read rejects', async () => {
    const session = makeSession(strict(fakeContext(async () => { throw new Error('redis is down'); })), makeHost(['/']));
    const failure = session.begin();
    await expect(failure).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    await expect(failure).rejects.toThrow('the cache store could not be read, and cache.strict hands no step to the agent; restore access to the store, then rerun');
    await expect(failure).rejects.not.toThrow('record it');
  });
});

describe('cache.strict and a step whose key changed under its recording', () => {
  const OWN_KEY = 'a'.repeat(64);
  const OLD_KEY = 'b'.repeat(64);
  const recordedPayload = (recordedFor: ActionTrace['recordedFor'], overrides: Partial<ActionTrace> = {}): ActionTrace => ({
    verify: [savedCheck],
    actions: [{ name: 'navigate', summary: 'navigate to "/customers"', url: '/customers' }],
    executor: { name: 'recorded-agent' },
    ...(recordedFor === undefined ? {} : { recordedFor }),
    summary: 'opened the customers page',
    ...overrides,
  });

  async function rekeyedContext(payload: ActionTrace): Promise<AgentCacheContext> {
    const directory = await tempDir('e2e-rekeyed-');
    const store = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: true });
    await store.write(OLD_KEY, payload);
    return {
      mode: 'read-only',
      store,
      replayEligible: true,
      strict: { advice: 're-record it', recordAdvice: 'record it', recordings: new StoredRecordings(store) },
      claimKey: () => claimedKey(OWN_KEY),
      staged: [],
    };
  }

  it('lists the store again on the next miss after a listing fails', async () => {
    const context = await rekeyedContext(recordedPayload(exampleStep));
    const recordings = vi
      .spyOn(FileCacheStore.prototype, 'recordings')
      .mockRejectedValueOnce(Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
    try {
      await expect(makeSession(context, makeHost(['/'])).begin()).rejects.toMatchObject({ code: 'REPLAY_MISSING', message: expect.stringContaining('the cache store could not be read') });
      await expect(makeSession(context, makeHost(['/'])).begin()).rejects.toMatchObject({ code: 'REPLAY_STALE' });
      expect(recordings).toHaveBeenCalledTimes(2);
    } finally {
      recordings.mockRestore();
    }
  });

  it('reads as REPLAY_MISSING when the store holds only another step, legacy provenance, a truncated entry, or no provenance', async () => {
    const { testId, targetId, instructionDigest: digest } = exampleStep;
    const tapUpgrade = { name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } } as const;
    const nonMatching: ActionTrace[] = [
      recordedPayload({ testId, targetId, instructionDigest: digest }),
      recordedPayload({ ...exampleStep, instructionDigest: instructionDigest('open the billing page') }),
      recordedPayload({ ...exampleStep, paramsDigest: paramsDigest({ plan: 'pro' }) }),
      recordedPayload({ ...exampleStep, callIndex: 1 }),
      recordedPayload({ ...exampleStep, agent: 'admin' }),
      recordedPayload({ ...exampleStep, testId: 'tests/example.e2e.ts::other' }),
      recordedPayload({ ...exampleStep, targetId: 'web-b' }),
      recordedPayload(exampleStep, { actions: Array.from({ length: 50 }, () => tapUpgrade), truncated: true }),
      recordedPayload(undefined),
    ];
    for (const payload of nonMatching) {
      await expect(makeSession(await rekeyedContext(payload), makeHost(['/'])).begin()).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    }
  });

  it('disambiguates long, ellipsis-ending, and exact-limit names across testId, targetId, and agent via identityDigest', async () => {
    const long = 'checkout for a signed in customer with a saved card '.repeat(6);
    const sessionFor = (context: AgentCacheContext, step: ClaimedKey['step']) =>
      makeSession({ ...context, claimKey: () => ({ keyHash: OWN_KEY, context: exampleContext, step }) }, makeHost(['/']));

    for (const field of ['testId', 'targetId', 'agent'] as const) {
      const stepWith = (value: string) => ({ ...exampleStep, [field]: value });
      const first = stepWith(`${long} first`);
      const stored = recordedProvenance(first, (text) => text);
      expect(stored[field]).toHaveLength(MAX_TRACE_DESCRIPTOR_CHARS);

      const different = sessionFor(await rekeyedContext(recordedPayload(stored)), stepWith(`${long} second`));
      await expect(different.begin(), `${field} prefix collision`).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
      expect(different.cacheInfo).toMatchObject({ mode: 'missed', reason: 'no-entry' });

      await expect(sessionFor(await rekeyedContext(recordedPayload(stored)), first).begin(), `${field} own`).rejects.toMatchObject({ code: 'REPLAY_STALE' });
    }

    const full = { ...exampleStep, testId: `${long} first` };
    const { identityDigest: _digest, ...legacy } = recordedProvenance(full, (text) => text);
    await expect(sessionFor(await rekeyedContext(recordedPayload(legacy)), full).begin()).rejects.toMatchObject({ code: 'REPLAY_MISSING' });
    await expect(sessionFor(await rekeyedContext(recordedPayload(legacy)), { ...exampleStep, testId: legacy.testId }).begin()).rejects.toMatchObject({ code: 'REPLAY_MISSING' });

    for (const length of [MAX_TRACE_DESCRIPTOR_CHARS - 1, MAX_TRACE_DESCRIPTOR_CHARS]) {
      const step = { ...exampleStep, testId: `${'x'.repeat(length - 1)}…` };
      const stored = recordedProvenance(step, (text) => text);
      expect(stored.identityDigest, String(length)).toMatch(/^[a-f0-9]{64}$/u);
      await expect(sessionFor(await rekeyedContext(recordedPayload(stored)), step).begin(), String(length)).rejects.toMatchObject({ code: 'REPLAY_STALE' });
    }
    const exact = { ...exampleStep, testId: 'x'.repeat(MAX_TRACE_DESCRIPTOR_CHARS) };
    const storedExact = recordedProvenance(exact, (text) => text);
    expect(storedExact).toEqual(exact);
    await expect(sessionFor(await rekeyedContext(recordedPayload(storedExact)), exact).begin()).rejects.toMatchObject({ code: 'REPLAY_STALE' });
  });

  it('compares the step with registered secrets redacted, and never leaks the secret in the error', async () => {
    const secrets = new SecretLedger();
    secrets.register('password', 'hunter2');
    const step = { ...exampleStep, testId: 'tests/example.e2e.ts::logs in with hunter2' };
    const redactedTestId = secrets.redact(step.testId);
    expect(redactedTestId).toContain('<secret:password>');
    const context = await rekeyedContext(recordedPayload({ ...step, testId: redactedTestId }));
    const session = makeSession({ ...context, claimKey: () => ({ keyHash: OWN_KEY, context: exampleContext, step }) }, makeHost(['/']), { redact: secrets.redact });
    const failure = session.begin();
    await expect(failure).rejects.toMatchObject({ code: 'REPLAY_STALE' });
    await expect(failure).rejects.not.toThrow('hunter2');
  });
});

describe('a replay whose first action may have committed', () => {
  it('hands the step over with no completed action and the uncertain action named', async () => {
    const go: SemanticNode = { ref: { id: 'go', revision: 'r1' }, role: 'button', name: 'Go' };
    const context = entryContext({ startPath: '/start', actions: [{ name: 'tap', summary: 'tap button "Go"', target: { role: 'button', name: 'Go' } }] });
    const session = makeSession(context, {
      ...makeHost(['/start'], [[go]]),
      actions: {
        tap: async () => {
          throw new Error('tap failed', { cause: Object.assign(new Error('lost the response'), { code: 'ACTION_MAY_HAVE_COMMITTED' }) });
        },
      } as unknown as ExecutorActions,
    });
    await session.begin();
    expect(session.replayedPrefix).toEqual({ replayedActions: [], totalActions: 1, stopReason: 'action-uncertain', uncertainAction: 'tap button "Go"' });
    expect(session.cacheInfo).toMatchObject({ mode: 'agent-concluded', reason: 'action-uncertain', replayedActions: 0 });
  });
});

describe('a replay that runs a tool after its last action', () => {
  it('finishes the step with no model call when a navigate or tap reached the end screen before a final tool call', async () => {
    const call = { name: 'callTool', summary: 'tool read_code', tool: 'read_code', input: {}, outputDigest: canonicalDigest({ ok: true }) } as const;
    const done: SemanticNode = { ref: { id: 'done', revision: 'r1' }, role: 'status', name: 'Status', text: 'Done' };
    const go: SemanticNode = { ref: { id: 'go', revision: 'r1' }, role: 'button', name: 'Go' };
    const actions: ActionTrace['actions'][number][] = [
      { name: 'navigate', summary: 'navigate to "/done"', url: '/done' },
      { name: 'tap', summary: 'tap button "Go"', target: { role: 'button', name: 'Go' } },
    ];

    for (const last of actions) {
      let at = '/start';
      const context = entryContext({ startPath: '/start', endPath: '/done', verify: [{ role: 'status', name: 'Status', check: 'exact', expected: 'Done' }], actions: [last, call] });
      const session = makeSession(context, {
        ...makeHost([]),
        observe: async () => ({ kind: 'semantic', nodes: nodeMap(at === '/done' ? [done] : [go]), viewport: { width: 1280, height: 720 }, path: at }),
        actions: {
          navigate: async () => { at = '/done'; },
          tap: async () => { at = '/done'; },
        } as unknown as ExecutorActions,
        callTool: async () => ({ status: 'ok', output: { ok: true } }),
      });
      const verdict = await session.begin();
      expect(session.cacheInfo).toMatchObject({ mode: 'self-finalized', replayedActions: 2 });
      expect(verdict?.status).toBe('passed');
    }
  });
});
