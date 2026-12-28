import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { collectFromRegistration, type Collection } from '../../src/collect/collect.ts';
import { collectModule, test } from '../../src/collect/registry.ts';
import { select } from '../../src/collect/select.ts';
import type { ResolvedRunConfig as ResolvedConfig } from '../../src/config/resolve-run.ts';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { ConfigurationError, type E2EError } from '@e2e-dev/core/lib/internal/errors';
import { registerProviderKey } from '@e2e-dev/core/lib/run/secrecy';
import {
  applyTestFilters,
  changeBase,
  FILTER_TIMEOUT_MS,
  filterCandidates,
  filterRecords,
  filterSelection,
  filterSummary,
  rankingNotice,
  type FilterSelectionOptions,
  type TestFilterScope,
} from '../../src/run/test-filters.ts';
import type { RunNotice } from '../../src/run/events.ts';
import type { E2EConfig, TestFilter, TestFilterCandidate, TestFilterContext, TestFilterResult } from '../../src/run-types.ts';
import { invalid } from '../helpers/invalid.ts';
import { startWith, stubEngine } from '../helpers/fake-engine.ts';

const leaveWorkBehind = vi.hoisted(() => vi.fn());
vi.mock('@e2e-dev/core/lib/internal/abandoned', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@e2e-dev/core/lib/internal/abandoned')>()),
  leaveWorkBehind,
}));

const noop = async () => {};
const ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const ENV = {} as NodeJS.ProcessEnv;
const CHANGES = Object.freeze({ base: 'a'.repeat(40), root: ROOT, files: Object.freeze(['src/app.ts']) });
const SECRET = 'sk-live-0123456789';
const PASSWORD = 'correct-horse-battery';
const ENGINE = defineEngine({ name: 'toy', version: '1.0.0', platform: 'web', appIdentity: () => 'toy', start: startWith({ storage: { get: async () => ({ data: new Blob() }), set: async () => undefined } }) });

async function collection(body: () => void, file = 'tests/a.e2e.ts'): Promise<Collection> {
  const registration = await collectModule(async () => body());
  const collected = collectFromRegistration(ROOT, `${ROOT}/${file}`, registration, true);
  return { files: [collected], tests: collected.tests, nearMisses: [], unmatchedPositionals: [], uncollected: [] };
}

function config(raw: Partial<E2EConfig> = {}): ResolvedConfig {
  return resolveConfig(
    {
      targets: [{ name: 'web', engine: stubEngine('web') }],
      secrets: { apiKey: SECRET },
      credentials: { admin: { username: 'admin', password: PASSWORD } },
      ...raw,
    },
    { projectRoot: ROOT, env: ENV },
  );
}

function filterOf(name: string, decide: TestFilter['filter']): TestFilter {
  return { name, filter: decide };
}

function scope(overrides: Partial<TestFilterScope> = {}) {
  const notices: RunNotice[] = [];
  const steps: string[] = [];
  const value: TestFilterScope = {
    projectRoot: ROOT,
    changes: CHANGES,
    configFile: 'e2e.ci.config.ts',
    secrets: config().allSecrets,
    collectedIds: new Set(),
    timeoutMs: FILTER_TIMEOUT_MS,
    signal: new AbortController().signal,
    notice: (notice) => notices.push(notice),
    step: async (name, work) => {
      steps.push(name);
      return work();
    },
    ...overrides,
  };
  return { scope: value, notices, steps };
}

async function candidatesOf(...titles: string[]): Promise<readonly TestFilterCandidate[]> {
  const col = await collection(() => {
    for (const title of titles) test(title, noop);
  });
  return filterCandidates(select(col, config()));
}

function titleOf(candidate: TestFilterCandidate): string {
  return candidate.titlePath.at(-1)!;
}

function idOf(candidates: readonly TestFilterCandidate[], title: string): string {
  const candidate = candidates.find((entry) => titleOf(entry) === title);
  if (candidate === undefined) throw new Error(`no candidate titled ${title}`);
  return candidate.id;
}

async function rejection(work: Promise<unknown>): Promise<E2EError> {
  try {
    await work;
  } catch (error) {
    return error as E2EError;
  }
  throw new Error('expected a rejection');
}

function hanging(name: string) {
  const seen: TestFilterContext[] = [];
  const filter = filterOf(name, (_tests, context) => {
    seen.push(context);
    return new Promise<TestFilterResult>(() => undefined);
  });
  return { filter, seen };
}

describe('changeBase', () => {
  it('resolves the options to a ref or the last run, and to nothing when they name neither', () => {
    expect(changeBase({})).toBeUndefined();
    expect(changeBase({ sinceLastRun: false })).toBeUndefined();
    expect(changeBase({ changedSince: 'origin/main' })).toEqual({ kind: 'ref', ref: 'origin/main' });
    expect(changeBase({ sinceLastRun: true })).toEqual({ kind: 'last-run' });
    expect(changeBase({ sinceLastRun: false, changedSince: 'main' })).toEqual({ kind: 'ref', ref: 'main' });
  });

  it('refuses a sinceLastRun that is not a boolean, a ref git cannot take, and both at once', () => {
    expect(() => changeBase({ sinceLastRun: 'yes' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^sinceLastRun must be a boolean, got /u) }));
    expect(() => changeBase({ changedSince: '--upload-pack' })).toThrow(expect.objectContaining({ code: 'INVALID_CHANGED_SINCE' }));
    expect(() => changeBase({ sinceLastRun: true, changedSince: 'main' })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });
});

describe('filterSelection', () => {
  function options(col: Collection, cfg: ResolvedConfig, overrides: Partial<FilterSelectionOptions> = {}) {
    const notices: RunNotice[] = [];
    const value: FilterSelectionOptions = {
      config: cfg,
      collection: col,
      selectionFilters: {},
      since: { kind: 'ref', ref: 'no-such-ref' },
      signal: new AbortController().signal,
      notice: (notice) => notices.push(notice),
      ...overrides,
    };
    return { value, notices };
  }

  it('keeps the selection it was handed when the config has no filter, warning unless interrupted, and asks no git', async () => {
    const col = await collection(() => test('a', noop));
    const cfg = config();
    const first = select(col, cfg);
    const { value, notices } = options(col, cfg);
    const kept = await filterSelection(first, value);
    expect(kept).toEqual({ selection: first, records: [], changes: undefined, relevance: new Map() });
    expect(kept.selection).toBe(first);
    expect(notices).toEqual([{ source: { kind: 'filter' }, level: 'warning', message: '--changed-since: the config has no filters, so every test runs' }]);

    const controller = new AbortController();
    controller.abort();
    const interrupted = options(col, cfg, { signal: controller.signal });
    expect((await filterSelection(first, interrupted.value)).selection).toBe(first);
    expect(interrupted.notices).toEqual([]);
  });

  it('keeps the selection it was handed when the gate calls no filter, recording why', async () => {
    const col = await collection(() => test('a', noop));
    const never = vi.fn(() => ({ exclude: {} }));
    const cfg = config({ filters: [filterOf('areas', never)] });
    const first = select(col, cfg);
    const { value, notices } = options(col, cfg, { selectionFilters: { lastFailed: new Set() } });
    const kept = await filterSelection(first, value);
    expect(kept).toEqual({ selection: first, records: [], changes: { skipped: '--last-failed' }, relevance: new Map() });
    expect(kept.selection).toBe(first);
    expect(notices).toEqual([{ source: { kind: 'filter' }, level: 'info', message: '--last-failed: the tests the last run owes run without filters' }]);
    expect(never).not.toHaveBeenCalled();
  });
});

describe('filterCandidates', () => {
  it('hands over each test the selection runs once, in report order, frozen, by id, file, title path, and tags', async () => {
    const col = await collection(() => {
      test.setup('sign in', { sessions: ['member'] }, noop);
      test('signed in', { session: 'member', tags: ['auth'] }, noop);
      test.describe('checkout', { tags: ['billing'] }, () => {
        test('pays', { tags: ['smoke'] }, noop);
      });
      test.skip('later', noop);
      test('on ios only', { platforms: ['ios'] }, noop);
      test('slow', { tags: ['slow'] }, noop);
    });
    const cfg = resolveConfig(
      {
        targets: [
          { name: 'web', engine: ENGINE },
          { name: 'web-2', engine: ENGINE },
        ],
        agents: { default: {}, admin: {} },
      },
      { projectRoot: ROOT, env: ENV, cli: { agents: ['default', 'admin'] } },
    );
    const candidates = filterCandidates(select(col, cfg, { excludeTags: ['slow'] }));

    expect(candidates.map(titleOf)).toEqual(['signed in', 'pays']);
    const pays = candidates[1]!;
    expect(pays).toEqual({
      id: col.tests.find((entry) => entry.title === 'pays')!.id,
      file: 'tests/a.e2e.ts',
      titlePath: ['checkout', 'pays'],
      tags: ['billing', 'smoke'],
    });
    expect(Object.isFrozen(candidates)).toBe(true);
    for (const candidate of candidates) {
      expect(Object.isFrozen(candidate)).toBe(true);
      expect(Object.isFrozen(candidate.titlePath)).toBe(true);
      expect(Object.isFrozen(candidate.tags)).toBe(true);
    }
  });

  it('orders candidates by file, then declaration, whichever target runs them first', async () => {
    const a = await collection(() => {
      test('a ios only', { platforms: ['ios'] }, noop);
      test('a anywhere', noop);
    }, 'tests/a.e2e.ts');
    const b = await collection(() => {
      test('b anywhere', noop);
      test('b ios only', { platforms: ['ios'] }, noop);
    }, 'tests/b.e2e.ts');
    const col: Collection = { ...a, files: [...a.files, ...b.files], tests: [...a.tests, ...b.tests] };
    const cfg = config({ targets: [{ name: 'web', engine: stubEngine('web') }, { name: 'ios', engine: stubEngine('ios') }] });
    expect(filterCandidates(select(col, cfg)).map((candidate) => candidate.id)).toEqual([
      'tests/a.e2e.ts::a%20ios%20only',
      'tests/a.e2e.ts::a%20anywhere',
      'tests/b.e2e.ts::b%20anywhere',
      'tests/b.e2e.ts::b%20ios%20only',
    ]);
  });

  it('names the file of the setup test that saves each candidate session, and none for a test without one', async () => {
    const setups = await collection(() => {
      test.setup('sign in', { sessions: ['member', 'admin'] }, noop);
    }, 'tests/auth.setup.e2e.ts');
    const pages = await collection(() => {
      test('member page', { session: 'member' }, noop);
      test('admin page', { session: 'admin', tags: ['slow'] }, noop);
      test('guest page', noop);
      test('two users', { session: 'member', sessions: ['reviewer', 'admin'] }, noop);
      test('second user only', { sessions: ['reviewer'] }, noop);
    }, 'tests/pages.e2e.ts');
    const reviews = await collection(() => {
      test.setup('sign the reviewer in', { sessions: ['reviewer'] }, noop);
    }, 'tests/review.setup.e2e.ts');
    const col: Collection = { ...setups, files: [...setups.files, ...reviews.files, ...pages.files], tests: [...setups.tests, ...reviews.tests, ...pages.tests] };
    const selection = select(col, config({ targets: [{ name: 'web', engine: ENGINE }] }), { excludeTags: ['slow'] });
    expect(filterCandidates(selection).map(({ titlePath, setupFile, setupFiles }) => [titlePath.at(-1), setupFile, setupFiles])).toEqual([
      ['member page', 'tests/auth.setup.e2e.ts', ['tests/auth.setup.e2e.ts']],
      ['guest page', undefined, undefined],
      ['two users', 'tests/auth.setup.e2e.ts', ['tests/auth.setup.e2e.ts', 'tests/review.setup.e2e.ts']],
      ['second user only', undefined, ['tests/review.setup.e2e.ts']],
    ]);
  });
});

describe('applyTestFilters', () => {
  it('calls each filter in order on the tests the ones before it kept, inside its step, and records each decision', async () => {
    const candidates = await candidatesOf('a', 'b', 'c');
    const seen: string[][] = [];
    const exclude = Object.assign(Object.create(null) as Record<string, string>, { [idOf(candidates, 'a')]: '  the diff misses it  ' });
    const first = filterOf('areas', (tests) => {
      seen.push(tests.map(titleOf));
      return { exclude, note: '   ' };
    });
    const second = filterOf('jev', async (tests) => {
      seen.push(tests.map(titleOf));
      return { exclude: { [idOf(candidates, 'c')]: 'Jev: 4% likely affected' }, note: 'one call' };
    });
    const { scope: value, steps } = scope();
    const applied = await applyTestFilters([first, second], candidates, value);

    expect(seen).toEqual([['a', 'b', 'c'], ['b', 'c']]);
    expect(steps).toEqual(['areas', 'jev']);
    expect([...applied.excluded]).toEqual([
      [idOf(candidates, 'a'), { filter: 'areas', reason: 'the diff misses it' }],
      [idOf(candidates, 'c'), { filter: 'jev', reason: 'Jev: 4% likely affected' }],
    ]);
    expect(applied.decisions).toEqual([
      { name: 'areas', candidates: 3 },
      { name: 'jev', candidates: 2, note: 'one call' },
    ]);
    expect(applied.decisions[0]).not.toHaveProperty('note');
  });

  it('does not call a filter once the ones before it left nothing, and says so', async () => {
    const candidates = await candidatesOf('a', 'b');
    const all = filterOf('all', (tests) => ({ exclude: Object.fromEntries(tests.map((entry) => [entry.id, 'not needed'])) }));
    const later = vi.fn(() => ({ exclude: {} }));
    const { scope: value, notices, steps } = scope();
    const applied = await applyTestFilters([all, filterOf('later', later)], candidates, value);
    expect(later).not.toHaveBeenCalled();
    expect(steps).toEqual(['all']);
    expect(notices).toEqual([{ source: { kind: 'filter', name: 'later' }, level: 'info', message: 'no tests left to judge' }]);
    expect(applied.decisions.map((decision) => decision.name)).toEqual(['all']);
    expect(applied.excluded.size).toBe(2);
  });

  it('hands a filter a frozen list and a context of the project root, the change, the loaded config, the signal, log, and redact', async () => {
    const candidates = await candidatesOf('a');
    const controller = new AbortController();
    let received: { tests: readonly TestFilterCandidate[]; context: TestFilterContext } | undefined;
    const { scope: value } = scope({ signal: controller.signal });
    await applyTestFilters(
      [
        filterOf('areas', (tests, context) => {
          received = { tests, context };
          return { exclude: {} };
        }),
      ],
      candidates,
      value,
    );
    expect(received!.tests).toEqual(candidates);
    expect(Object.isFrozen(received!.tests)).toBe(true);
    expect(Object.keys(received!.context).toSorted()).toEqual(['changes', 'configFile', 'log', 'projectRoot', 'redact', 'signal']);
    expect(received!.context.projectRoot).toBe(ROOT);
    expect(received!.context.changes).toBe(CHANGES);
    expect(received!.context.configFile).toBe('e2e.ci.config.ts');
    expect(Object.isFrozen(received!.context)).toBe(true);
    expect(received!.context.signal.aborted).toBe(false);
    controller.abort();
    expect(received!.context.signal.aborted).toBe(true);
  });

  it('redacts static secrets, credential passwords, and provider keys across reasons, notes, log lines, and redact()', async () => {
    const key = 'sk-proj-filter-9e2b7d4a1c6f8035';
    registerProviderKey('filter.model-key', key);
    const candidates = await candidatesOf('a', 'b');
    let redactedStatic = '';
    let redactedKey = '';
    const { scope: value, notices } = scope();
    const applied = await applyTestFilters(
      [
        filterOf('areas', (_tests, { log, redact }) => {
          log(`diffing with key ${SECRET}`);
          redactedStatic = redact(`password ${PASSWORD}`);
          return { exclude: { [idOf(candidates, 'a')]: `the key ${SECRET} says so` }, note: `signed in with ${PASSWORD}` };
        }),
        filterOf('jev', (_tests, { log, redact }) => {
          log(`the provider rejected ${key}`);
          redactedKey = redact(`a diff line naming sk-proj-another-key and ${key}`);
          return { exclude: { [idOf(candidates, 'b')]: `rejected ${key}` }, note: `asked with ${key}` };
        }),
      ],
      candidates,
      value,
    );
    const written = JSON.stringify({ applied: [...applied.excluded], decisions: applied.decisions, notices, redactedStatic, redactedKey });
    expect(written).not.toContain(SECRET);
    expect(written).not.toContain(PASSWORD);
    expect(written).not.toContain(key);
    expect(notices).toEqual([
      { source: { kind: 'filter', name: 'areas' }, level: 'info', message: expect.stringMatching(/^diffing with key <secret:[^>]+>$/) },
      { source: { kind: 'filter', name: 'jev' }, level: 'info', message: 'the provider rejected <secret:filter.model-key>' },
    ]);
    expect(redactedStatic).toMatch(/^password <secret:[^>]+>$/);
    expect(redactedKey).toBe('a diff line naming sk-proj-another-key and <secret:filter.model-key>');
    expect(applied.excluded.get(idOf(candidates, 'a'))!.reason).toMatch(/^the key <secret:[^>]+> says so$/);
    expect(applied.excluded.get(idOf(candidates, 'b'))!.reason).toBe('rejected <secret:filter.model-key>');
    expect(applied.decisions[0]!.note).toMatch(/^signed in with <secret:[^>]+>$/);
    expect(applied.decisions[1]!.note).toBe('asked with <secret:filter.model-key>');
  });

  it('keeps a reason, a note, and a log line on one line, cut to 1024 code points, never through an emoji', async () => {
    const candidates = await candidatesOf('a', 'b');
    const long = `Gateway failed:\n\n  no key\n\t${'😀'.repeat(2000)}`;
    const { scope: value, notices } = scope();
    const applied = await applyTestFilters(
      [
        filterOf('areas', (_tests, { log }) => {
          log(long);
          return { exclude: { [idOf(candidates, 'a')]: long }, note: long };
        }),
      ],
      candidates,
      value,
    );
    const cut = `Gateway failed: no key ${'😀'.repeat(1000)}…`;
    expect(applied.excluded.get(idOf(candidates, 'a'))!.reason).toBe(cut);
    expect(applied.decisions[0]!.note).toBe(cut);
    expect(notices).toEqual([{ source: { kind: 'filter', name: 'areas' }, level: 'info', message: cut }]);
    expect([...applied.decisions[0]!.note!]).toHaveLength(1024);
    const exact = 'x'.repeat(1024);
    const kept = await applyTestFilters([filterOf('areas', () => ({ exclude: { [idOf(candidates, 'b')]: exact } }))], candidates, scope().scope);
    expect(kept.excluded.get(idOf(candidates, 'b'))!.reason).toBe(exact);
  });

  it('drops a log line a filter writes after its call returned or threw', async () => {
    const candidates = await candidatesOf('a');
    const logs: TestFilterContext['log'][] = [];
    const { scope: value, notices } = scope();
    const returned = filterOf('areas', (_tests, { log }) => {
      logs.push(log);
      return { exclude: {} };
    });
    await applyTestFilters([returned], candidates, value);
    const threw = filterOf('jev', (_tests, { log }) => {
      logs.push(log);
      throw new Error('no diff');
    });
    await applyTestFilters([threw], candidates, value);
    for (const log of logs) log('too late');
    expect(logs).toHaveLength(2);
    expect(notices).toEqual([{ source: { kind: 'filter', name: 'jev' }, level: 'warning', message: 'failed, so it leaves nothing out: no diff' }]);
  });

  it('ignores an id it was not given whose test is collected, since that test\'s fate is settled: a setup test, a test another flag left out, and one an earlier filter left out, which keeps that filter\'s reason', async () => {
    const candidates = await candidatesOf('a', 'b');
    const b = idOf(candidates, 'b');
    const setup = 'tests/auth.setup.e2e.ts::sign%20in';
    const sharded = 'tests/z.e2e.ts::outside%20the%20shard';
    const { scope: value } = scope({ collectedIds: new Set([...candidates.map((candidate) => candidate.id), setup, sharded]) });
    const filters = [filterOf('areas', () => ({ exclude: { [setup]: 'not needed', [b]: 'unaffected', [sharded]: 'unaffected' } })), filterOf('jev', () => ({ exclude: { [b]: 'again' } }))];
    const applied = await applyTestFilters(filters, candidates, value);
    expect([...applied.excluded]).toEqual([[b, { filter: 'areas', reason: 'unaffected' }]]);
    expect(applied.decisions).toEqual([
      { name: 'areas', candidates: 2 },
      { name: 'jev', candidates: 1 },
    ]);
  });

  describe('scores', () => {
    it('collects scores including 0, 1, and null-prototype maps, keeps the highest across filters, and drops collected tests not handed over', async () => {
      const candidates = await candidatesOf('a', 'b', 'c');
      const [a, b, c] = ['a', 'b', 'c'].map((title) => idOf(candidates, title)) as [string, string, string];
      const outside = 'tests/z.e2e.ts::outside%20the%20shard';
      const firstRelevance = Object.assign(Object.create(null) as Record<string, number>, { [a]: 0.9, [b]: 0, [outside]: 1 });
      const { scope: value } = scope({ collectedIds: new Set([...candidates.map((candidate) => candidate.id), outside]) });
      const applied = await applyTestFilters(
        [
          filterOf('areas', () => ({ exclude: { [c]: 'unaffected' }, relevance: firstRelevance })),
          filterOf('jev', () => ({ exclude: {}, relevance: { [a]: 0.4, [b]: 1, [c]: 1 } })),
          filterOf('silent', () => ({ exclude: {} })),
        ],
        candidates,
        value,
      );
      expect([...applied.relevance]).toEqual([
        [a, 0.9],
        [b, 1],
      ]);
      expect(applied.decisions).toEqual([
        { name: 'areas', candidates: 3 },
        { name: 'jev', candidates: 2 },
        { name: 'silent', candidates: 2 },
      ]);
    });

    it('scores nothing for a filter that throws without scores or is refused, even when its scores were valid', async () => {
      const candidates = await candidatesOf('a', 'b');
      const a = idOf(candidates, 'a');
      const { scope: value } = scope();
      const applied = await applyTestFilters(
        [
          filterOf('refused', () => invalid<TestFilterResult>({ exclude: { nope: 'x' }, relevance: { [a]: 1 } })),
          filterOf('threw', () => {
            throw new Error('no diff');
          }),
          filterOf('thrown text', () => Promise.reject('no key')),
        ],
        candidates,
        value,
      );
      expect(applied.relevance.size).toBe(0);
    });

    describe('of a filter that fails', () => {
      const failing = (message: string, relevance: unknown): Error => Object.assign(new Error(message), { relevance });

      it('scores the tests its error names, keeping the highest across filters, and still warns and records the failure', async () => {
        const candidates = await candidatesOf('a', 'b', 'c');
        const [a, b, c] = ['a', 'b', 'c'].map((title) => idOf(candidates, title)) as [string, string, string];
        const outside = 'tests/z.e2e.ts::outside%20the%20shard';
        const { scope: value, notices } = scope({ collectedIds: new Set([...candidates.map((candidate) => candidate.id), outside]) });
        const applied = await applyTestFilters(
          [
            filterOf('answers', () => ({ exclude: {}, relevance: { [c]: 0.9 } })),
            filterOf('throws', () => {
              throw failing('no key', { [a]: 1, [b]: 0.5, [outside]: 1 });
            }),
            filterOf('rejects', () => Promise.reject(failing('offline', { [b]: 0.7, [c]: 0.2 }))),
          ],
          candidates,
          value,
        );
        expect([...applied.relevance]).toEqual([
          [c, 0.9],
          [a, 1],
          [b, 0.7],
        ]);
        expect(applied.excluded.size).toBe(0);
        expect(applied.decisions).toEqual([
          { name: 'answers', candidates: 3 },
          { name: 'throws', candidates: 3, note: 'failed, so it leaves nothing out: no key', outcome: 'failed' },
          { name: 'rejects', candidates: 3, note: 'failed, so it leaves nothing out: offline', outcome: 'failed' },
        ]);
        expect(notices).toEqual([
          { source: { kind: 'filter', name: 'throws' }, level: 'warning', message: 'failed, so it leaves nothing out: no key' },
          { source: { kind: 'filter', name: 'rejects' }, level: 'warning', message: 'failed, so it leaves nothing out: offline' },
        ]);
      });

      it('drops invalid or unreadable relevance on a thrown error and says so before the failure', async () => {
        const candidates = await candidatesOf('a', 'b');
        const a = idOf(candidates, 'a');
        const unreadable = Object.defineProperty(new Error('no key'), 'relevance', {
          get() {
            throw new Error('getter broke');
          },
        });
        const { scope: value, notices } = scope();
        const applied = await applyTestFilters(
          [
            filterOf('bad-score', () => {
              throw failing('no key', { [a]: 2 });
            }),
            filterOf('bad-shape', () => {
              throw failing('no key', []);
            }),
            filterOf('unreadable', () => {
              throw unreadable;
            }),
          ],
          candidates,
          value,
        );
        expect(applied.relevance.size).toBe(0);
        const notes = [
          `failed, ignoring its relevance (the relevance of "${a}" must be a number from 0 to 1, got 2), so it leaves nothing out: no key`,
          'failed, ignoring its relevance (relevance must be a plain object of test ids to numbers from 0 to 1, got an array), so it leaves nothing out: no key',
          'failed, ignoring its relevance (getter broke), so it leaves nothing out: no key',
        ];
        expect(applied.decisions).toEqual([
          { name: 'bad-score', candidates: 2, note: notes[0], outcome: 'failed' },
          { name: 'bad-shape', candidates: 2, note: notes[1], outcome: 'failed' },
          { name: 'unreadable', candidates: 2, note: notes[2], outcome: 'failed' },
        ]);
        expect(notices).toEqual([
          { source: { kind: 'filter', name: 'bad-score' }, level: 'warning', message: notes[0] },
          { source: { kind: 'filter', name: 'bad-shape' }, level: 'warning', message: notes[1] },
          { source: { kind: 'filter', name: 'unreadable' }, level: 'warning', message: notes[2] },
        ]);
      });

      it('redacts a secret in why the scores were dropped, whether a score quotes it or the error that stopped the read does', async () => {
        const candidates = await candidatesOf('a');
        const a = idOf(candidates, 'a');
        const hostile = Object.defineProperty(new Error('no key'), 'relevance', {
          get() {
            throw new Error(`reading it failed with ${SECRET}`);
          },
        });
        const { scope: value } = scope();
        const applied = await applyTestFilters(
          [
            filterOf('quotes', () => {
              throw failing('no key', { [a]: SECRET });
            }),
            filterOf('reads', () => {
              throw hostile;
            }),
          ],
          candidates,
          value,
        );
        const [quotes, reads] = applied.decisions.map((decision) => decision.note ?? '') as [string, string];
        expect(quotes).toMatch(/got "<secret:[^>]+>"\), so it leaves nothing out: no key$/u);
        expect(reads).toMatch(/ignoring its relevance \(reading it failed with <secret:[^>]+>\), so it leaves nothing out: no key$/u);
        for (const note of [quotes, reads]) expect(note).not.toContain(SECRET);
      });

      it('keeps the failure in the note when the reason the scores were dropped is long, and cuts a long failure after that reason, to one line of 1024 code points', async () => {
        const candidates = await candidatesOf('a');
        const a = idOf(candidates, 'a');
        const long = 'x'.repeat(5000);
        const { scope: value } = scope();
        const applied = await applyTestFilters(
          [
            filterOf('quiet', () => {
              throw failing('no key', { [a]: long });
            }),
            filterOf('verbose', () => {
              throw failing(long, { nope: 1 });
            }),
          ],
          candidates,
          value,
        );
        const [quiet, verbose] = applied.decisions.map((decision) => decision.note ?? '') as [string, string];
        const reason = /^failed, ignoring its relevance \((.*)\), so it leaves nothing out: no key$/u.exec(quiet)?.[1] ?? '';
        expect(reason).toMatch(/^the relevance of ".*…$/u);
        expect([...reason]).toHaveLength(300);
        expect(verbose).toMatch(/^failed, ignoring its relevance \(relevance names "nope", which no collected test has; relevance takes test\.id\), so it leaves nothing out: x+…$/u);
        expect([...verbose]).toHaveLength(1024);
      });
    });
  });

  describe('refuses a result that is not { exclude, relevance?, note? }, warning and leaving nothing out', () => {
    async function refusal(answer: (candidates: readonly TestFilterCandidate[]) => unknown, overrides: Partial<TestFilterScope> = {}): Promise<string> {
      const candidates = await candidatesOf('signs in', 'pays', 'refunds');
      const filter = filterOf('areas', () => invalid<TestFilterResult>(answer(candidates)));
      const { scope: value, notices } = scope(overrides);
      const applied = await applyTestFilters([filter], candidates, value);
      const note = applied.decisions[0]?.note ?? '';
      expect(applied.decisions).toEqual([{ name: 'areas', candidates: 3, note, outcome: 'failed' }]);
      expect(applied.excluded.size).toBe(0);
      expect(applied.relevance.size).toBe(0);
      expect(notices).toEqual([{ source: { kind: 'filter', name: 'areas' }, level: 'warning', message: note }]);
      return note;
    }
    const PREFIX = 'returned an invalid result, so it leaves nothing out: ';
    const UNKNOWN = ": a filter returns { exclude: { [test.id]: reason }, relevance?: { [test.id]: 0 to 1 }, note? }, and every test it doesn't name runs";
    const STRANGER = ', which no collected test has; exclude takes test.id';
    const UNSCORED = ', which no collected test has; relevance takes test.id';

    it.each([
      ['an array', () => [], 'expected { exclude, relevance?, note? }, got an array'],
      ['an unknown key', () => ({ keep: [] }), `unknown key "keep"${UNKNOWN}`],
      ['missing or non-plain exclude', () => ({ exclude: new Map() }), 'exclude must be a plain object of test ids to reasons, got an object'],
      ['non-plain relevance', () => ({ exclude: {}, relevance: new Map() }), 'relevance must be a plain object of test ids to numbers from 0 to 1, got an object'],
      ['a non-string note', () => ({ exclude: {}, note: 3 }), 'note must be a string, got 3'],
    ])('%s', async (_label, answer, issue) => {
      expect(await refusal(answer)).toBe(`${PREFIX}${issue}`);
    });

    it('inside the filter\'s step, which then ends failed, as it does for a throw', async () => {
      const candidates = await candidatesOf('a');
      const ended: string[] = [];
      const { scope: value } = scope({
        step: async (name, work) => {
          const call = await work();
          ended.push(`${name}: ${call.outcome}`);
          return call;
        },
      });
      const refused = filterOf('areas', () => invalid<TestFilterResult>({ exclude: { nope: 'x' } }));
      const threw = filterOf('jev', () => {
        throw new Error('no diff');
      });
      await applyTestFilters([refused, threw, filterOf('quick', () => ({ exclude: {} }))], candidates, value);
      expect(ended).toEqual(['areas: failed', 'jev: failed', 'quick: answered']);
    });

    it('invalid exclude entries: unknown ids and blank or non-string reasons', async () => {
      const candidates = await candidatesOf('signs in', 'pays', 'refunds');
      const id = idOf(candidates, 'pays');
      expect(await refusal(() => ({ exclude: { [`${id}x`]: 'nope' } }), { collectedIds: new Set(candidates.map((c) => c.id)) })).toBe(
        `${PREFIX}exclude names ${JSON.stringify(`${id}x`)}${STRANGER}`,
      );
      expect(await refusal(() => ({ exclude: { pays: 'unaffected' } }))).toBe(`${PREFIX}exclude names "pays"${STRANGER}`);
      for (const reason of ['', '   ', 42, null]) {
        const note = await refusal((list) => ({ exclude: { [idOf(list, 'pays')]: reason } }));
        expect(note).toMatch(new RegExp(`^${PREFIX}the reason for ".+::pays" must be a non-empty string, got `));
      }
    });

    it('invalid relevance entries: unknown ids and out-of-range or non-numeric scores', async () => {
      const candidates = await candidatesOf('signs in', 'pays', 'refunds');
      const pays = idOf(candidates, 'pays');
      expect(await refusal(() => ({ exclude: {}, relevance: { pays: 1 } }))).toBe(`${PREFIX}relevance names "pays"${UNSCORED}`);
      for (const [score, got] of [
        [-0.01, '-0.01'],
        [2, '2'],
        [Number.NaN, 'NaN'],
        ['0.5', '"0.5"'],
      ] as const) {
        const note = await refusal(() => ({ exclude: {}, relevance: { [pays]: score } }));
        expect(note).toBe(`${PREFIX}the relevance of ${JSON.stringify(pays)} must be a number from 0 to 1, got ${got}`);
      }
    });

    it('redacts and cuts what it echoes, like a reason: a secret as an id or a key, quoting at most 200 code points of either, or the whole answer', async () => {
      const capped = (note: string) => {
        const marker = /<secret:[^>]+>/u.exec(note)?.[0] ?? '<no secret marker>';
        return `"${marker}${'😀'.repeat(199 - [...marker].length)}…"`;
      };
      const long = '😀'.repeat(20_000);
      const id = await refusal(() => ({ exclude: { [`${SECRET}${long}`]: 'r' } }));
      expect(id).toBe(`${PREFIX}exclude names ${capped(id)}${STRANGER}`);
      const key = await refusal(() => ({ exclude: {}, [`${PASSWORD}${long}`]: 'r' }));
      expect(key).toBe(`${PREFIX}unknown key ${capped(key)}${UNKNOWN}`);
      const score = await refusal(() => ({ exclude: {}, relevance: { [`${SECRET}${long}`]: 1 } }));
      expect(score).toBe(`${PREFIX}relevance names ${capped(score)}${UNSCORED}`);
      const answer = await refusal(() => `${SECRET}\n${'x'.repeat(5000)}`);
      expect(answer).toMatch(new RegExp(`^${PREFIX}expected \\{ exclude, relevance\\?, note\\? \\}, got "<secret:[^>]+>\\\\nx+…$`));
      expect([...answer]).toHaveLength(1024);
      for (const note of [id, key, score, answer]) expect(note).not.toContain(SECRET);
    });

    it('a result that throws as it is read, redacted', async () => {
      const configuration = await refusal(() => ({
        get exclude(): never {
          throw new ConfigurationError('INVALID_CONFIG', `bad token ${SECRET}`);
        },
      }));
      expect(configuration).toMatch(new RegExp(`^${PREFIX}bad token <secret:[^>]+>$`));
    });
  });

  it('leaves nothing out when a filter throws (sync, async, or E2EError), recording a redacted 1024-char note and calling the next filter on every candidate', async () => {
    const thrown = `git diff failed with ${SECRET}\n${'x'.repeat(2000)}`;
    const candidates = await candidatesOf('a', 'b');
    const later = vi.fn(() => ({ exclude: {} }));
    const { scope: value, notices } = scope();
    leaveWorkBehind.mockClear();
    const applied = await applyTestFilters(
      [
        filterOf('sync', () => {
          throw new TypeError(thrown);
        }),
        filterOf('agent', () => Promise.reject(new AgentError('MODEL_OUTPUT_INVALID', thrown))),
        filterOf('later', later),
      ],
      candidates,
      value,
    );
    for (const [index, name] of ['sync', 'agent'].entries()) {
      const note = applied.decisions[index]?.note ?? '';
      expect(note).toMatch(/^failed, so it leaves nothing out: git diff failed with <secret:[^>]+> x+…$/u);
      expect([...note]).toHaveLength(1024);
      expect(applied.decisions[index]).toEqual({ name, candidates: 2, note, outcome: 'failed' });
      expect(notices[index]).toEqual({ source: { kind: 'filter', name }, level: 'warning', message: note });
    }
    expect(applied.decisions[2]).toEqual({ name: 'later', candidates: 2 });
    expect(later).toHaveBeenCalledWith(candidates, expect.anything());
    expect(applied.excluded.size).toBe(0);
    expect(leaveWorkBehind).not.toHaveBeenCalled();
  });

  it('abandons a filter that ignores its signal when the run is interrupted, as INTERRUPTED with no warning, drops what it logs after, and records the call as work left behind, so the CLI exits once a watch session that cancelled it quits', async () => {
    const candidates = await candidatesOf('a');
    const controller = new AbortController();
    const slow = hanging('slow');
    const { scope: value, notices } = scope({ signal: controller.signal });
    leaveWorkBehind.mockClear();
    const pending = rejection(applyTestFilters([slow.filter], candidates, value));
    await vi.waitFor(() => expect(slow.seen).toHaveLength(1));
    const { log, signal } = slow.seen[0]!;
    log('asking about a');
    expect(leaveWorkBehind).not.toHaveBeenCalled();
    controller.abort();
    expect(await pending).toMatchObject({ code: 'INTERRUPTED', category: 'interrupted', message: 'interrupted while filter "slow" ran' });
    expect(signal.reason).not.toMatchObject({ name: 'TimeoutError' });
    expect(leaveWorkBehind).toHaveBeenCalledTimes(1);
    log('still asking about a');
    expect(notices).toEqual([{ source: { kind: 'filter', name: 'slow' }, level: 'info', message: 'asking about a' }]);

    leaveWorkBehind.mockClear();
    const never = vi.fn(() => ({ exclude: {} }));
    const error = await rejection(applyTestFilters([filterOf('areas', never)], candidates, scope({ signal: controller.signal }).scope));
    expect(error).toMatchObject({ code: 'INTERRUPTED', message: 'interrupted while filter "areas" ran' });
    expect(never).not.toHaveBeenCalled();
    expect(leaveWorkBehind).not.toHaveBeenCalled();
  });
});

describe('a filter past the deadline', () => {
  it('is abandoned at its deadline with a TimeoutError on its signal, leaves nothing out, and the next filter judges every test', async () => {
    const candidates = await candidatesOf('a', 'b');
    const slow = hanging('slow');
    const later = vi.fn((tests: readonly TestFilterCandidate[]) => ({ exclude: { [tests[0]!.id]: 'unaffected' } }));
    const ended: string[] = [];
    const { scope: value, notices, steps } = scope({
      timeoutMs: 50,
      step: async (name, work) => {
        steps.push(name);
        const call = await work();
        ended.push(`${name}: ${call.outcome}`);
        return call;
      },
    });
    vi.useFakeTimers();
    try {
      const pending = applyTestFilters([slow.filter, filterOf('later', later)], candidates, value);
      await vi.advanceTimersByTimeAsync(49);
      expect(later).not.toHaveBeenCalled();
      expect(slow.seen[0]!.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const applied = await pending;
      expect(slow.seen[0]!.signal.aborted).toBe(true);
      expect(slow.seen[0]!.signal.reason).toMatchObject({ name: 'TimeoutError', message: 'filter "slow" did not finish within 50ms' });
      expect(later).toHaveBeenCalledWith(candidates, expect.anything());
      expect(steps).toEqual(['slow', 'later']);
      expect(ended).toEqual(['slow: timed-out', 'later: answered']);
      expect(notices).toEqual([{ source: { kind: 'filter', name: 'slow' }, level: 'warning', message: 'did not finish within 50ms, so it leaves nothing out' }]);
      expect(applied.decisions[0]).toEqual({ name: 'slow', candidates: 2, note: 'did not finish within 50ms, so it leaves nothing out', outcome: 'timed-out' });
      expect([...applied.excluded.keys()]).toEqual([idOf(candidates, 'a')]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a filter that rejects with its own deadline as timed out, never failed, and ignores any scores it attached', async () => {
    const candidates = await candidatesOf('a');
    const obedient = filterOf(
      'jev',
      (_tests, { signal }) =>
        new Promise<TestFilterResult>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(signal.reason as Error, { relevance: { [idOf(candidates, 'a')]: 1 } })), { once: true });
        }),
    );
    const { scope: value, notices } = scope({ timeoutMs: 20 });
    const applied = await applyTestFilters([obedient], candidates, value);
    expect(applied.relevance.size).toBe(0);
    expect(applied.decisions).toEqual([{ name: 'jev', candidates: 1, note: 'did not finish within 20ms, so it leaves nothing out', outcome: 'timed-out' }]);
    expect(notices).toEqual([{ source: { kind: 'filter', name: 'jev' }, level: 'warning', message: 'did not finish within 20ms, so it leaves nothing out' }]);
  });

  it('warns and records the work it left behind at once, before the next filter is called, and leaves none behind for a filter that answers or fails', async () => {
    const candidates = await candidatesOf('a', 'b');
    leaveWorkBehind.mockClear();
    await applyTestFilters([filterOf('quick', () => ({ exclude: {} }))], candidates, scope().scope);
    expect(leaveWorkBehind).not.toHaveBeenCalled();

    const { scope: value, notices } = scope({ timeoutMs: 10 });
    let called: { leftBehind: number; notices: RunNotice[] } | undefined;
    const refused = filterOf('refused', () => {
      called = { leftBehind: leaveWorkBehind.mock.calls.length, notices: [...notices] };
      return invalid<TestFilterResult>({ exclude: [] });
    });
    await applyTestFilters([hanging('slow').filter, refused], candidates, value);
    const warning = { source: { kind: 'filter', name: 'slow' }, level: 'warning', message: 'did not finish within 10ms, so it leaves nothing out' };
    expect(called).toEqual({ leftBehind: 1, notices: [warning] });
    expect(notices).toEqual([
      warning,
      { source: { kind: 'filter', name: 'refused' }, level: 'warning', message: 'returned an invalid result, so it leaves nothing out: exclude must be a plain object of test ids to reasons, got an array' },
    ]);
    expect(leaveWorkBehind).toHaveBeenCalledTimes(1);
  });
});

describe('rankingNotice', () => {
  it('says how many of the tests the selection runs were scored, counting each test once across targets, when the scores tell them apart', async () => {
    const col = await collection(() => {
      test('a', noop);
      test('b', noop);
      test('c', { tags: ['slow'] }, noop);
      test.skip('d', noop);
    });
    const cfg = config({ targets: [{ name: 'web', engine: stubEngine('web') }, { name: 'web-2', engine: stubEngine('web') }] });
    const selection = select(col, cfg, { excludeTags: ['slow'] });
    const candidates = filterCandidates(selection);
    const [a, b] = [idOf(candidates, 'a'), idOf(candidates, 'b')] as [string, string];
    expect(candidates.map(titleOf)).toEqual(['a', 'b']);

    expect(rankingNotice(selection, new Map([[a, 1]]))).toBe('ranked 1 of 2 tests by relevance, likeliest first');
    expect(rankingNotice(selection, new Map([[a, 0.8], [b, 0.1]]))).toBe('ranked 2 of 2 tests by relevance, likeliest first');
    expect(rankingNotice(selection, new Map())).toBeUndefined();
    const slow = col.tests.find((entry) => entry.title === 'c')!.id;
    const skipped = col.tests.find((entry) => entry.title === 'd')!.id;
    expect(rankingNotice(selection, new Map([[slow, 1], [skipped, 1], ['tests/z.e2e.ts::gone', 1]]))).toBeUndefined();
  });

  it('says nothing when the scores leave every test in one band, since the order is the one without them', async () => {
    const col = await collection(() => {
      test('a', noop);
      test('b', noop);
    });
    const selection = select(col, config());
    const [a, b] = [idOf(filterCandidates(selection), 'a'), idOf(filterCandidates(selection), 'b')] as [string, string];
    expect(rankingNotice(selection, new Map([[a, 0.8], [b, 0.9]]))).toBeUndefined();
    expect(rankingNotice(selection, new Map([[a, 0], [b, 0.24]]))).toBeUndefined();
    expect(rankingNotice(selection, new Map([[a, 0.5]]))).toBe('ranked 1 of 2 tests by relevance, likeliest first');
    const alone = select(await collection(() => test('only', noop)), config());
    expect(rankingNotice(alone, new Map([[idOf(filterCandidates(alone), 'only'), 1]]))).toBeUndefined();
  });
});

describe('filterRecords and filterSummary', () => {
  async function decided(filters: readonly TestFilter[]) {
    const col = await collection(() => {
      test.describe('wizard', { serial: true }, () => {
        test('step 1', noop);
        test('step 2', noop);
      });
      test('pays', noop);
      test('refunds', noop);
    });
    const cfg = config({ targets: [{ name: 'web', engine: stubEngine('web') }, { name: 'web-2', engine: stubEngine('web') }] });
    const applied = await applyTestFilters(filters, filterCandidates(select(col, cfg)), scope().scope);
    const records = filterRecords(applied.decisions, select(col, cfg, { excluded: applied.excluded }, { passWithNoTests: true }));
    return { records, summaries: records.map((record) => filterSummary(record)) };
  }
  const leaving = (name: string, titles: readonly string[], note?: string): TestFilter =>
    filterOf(name, (tests) => ({
      exclude: Object.fromEntries(tests.filter((entry) => titles.includes(titleOf(entry))).map((entry) => [entry.id, 'unaffected'])),
      ...(note === undefined ? {} : { note }),
    }));

  it('counts distinct tests the final selection leaves out, once across targets, after the serial group took its member back, each filter on its own input, with no summary for one that failed or timed out', async () => {
    const boom = filterOf('boom', () => {
      throw new Error('kaboom');
    });
    const { records, summaries } = await decided([leaving('areas', ['step 1', 'pays'], 'src/todos changed'), leaving('jev', ['refunds']), boom]);
    expect(records).toEqual([
      { name: 'areas', candidates: 4, excluded: 1, note: 'src/todos changed' },
      { name: 'jev', candidates: 2, excluded: 1 },
      { name: 'boom', candidates: 1, excluded: 0, note: 'failed, so it leaves nothing out: kaboom', outcome: 'failed' },
    ]);
    expect(summaries).toEqual(['kept 3 of 4 tests, left out 1 (src/todos changed)', 'kept 1 of 2 tests, left out 1', undefined]);
    expect(filterSummary({ name: 'slow', candidates: 2, excluded: 0, outcome: 'timed-out' })).toBeUndefined();
  });
});
