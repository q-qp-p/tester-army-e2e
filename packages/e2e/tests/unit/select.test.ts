import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { collectFromRegistration, type Collection } from '../../src/collect/collect.ts';
import { collectModule, test } from '../../src/collect/registry.ts';
import { consumesSession, pairRecordings, repeatEach, resolveOptions, select, type SelectionFilters } from '../../src/collect/select.ts';
import { pairRecording } from '../../src/run/recording-modes.ts';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import type { E2EConfig } from '../../src/run-types.ts';
import { startWith, stubEngine } from '../helpers/fake-engine.ts';

const noop = async () => {};
const ROOT = path.join(os.tmpdir(), 'e2e-select-no-such-root');
const ENV = { APP_URL: 'http://localhost:3000' } as NodeJS.ProcessEnv;

async function collection(
  body: () => void,
  file = 'tests/a.e2e.ts',
  unmatchedPositionals: readonly string[] = [],
): Promise<Collection> {
  const registration = await collectModule(async () => body());
  const collected = collectFromRegistration(ROOT, `${ROOT}/${file}`, registration, unmatchedPositionals.length === 0);
  return { files: [collected], tests: collected.tests, nearMisses: [], unmatchedPositionals, uncollected: [] };
}

async function collectionOf(
  modules: readonly { readonly file: string; readonly body: () => void }[],
  selected?: readonly string[],
): Promise<Collection> {
  const files = [];
  for (const module of modules) {
    const registration = await collectModule(async () => module.body());
    files.push(collectFromRegistration(ROOT, `${ROOT}/${module.file}`, registration, selected === undefined || selected.includes(module.file)));
  }
  return { files, tests: files.flatMap((entry) => entry.tests), nearMisses: [], unmatchedPositionals: [], uncollected: [] };
}

function emptyCollection(nearMisses: readonly string[] = []): Collection {
  return { files: [], tests: [], nearMisses, unmatchedPositionals: [], uncollected: [] };
}

const WEB_ENGINE = defineEngine({
  name: 'toy',
  version: '1.0.0',
  platform: 'web',
  appIdentity: () => 'toy',
  start: startWith({ storage: { get: async () => ({ data: new Blob() }), set: async () => undefined } }),
});

function config(raw: Partial<E2EConfig> = {}, env: NodeJS.ProcessEnv = ENV) {
  return resolveConfig({ targets: [{ name: 'web', engine: WEB_ENGINE }], ...raw }, { projectRoot: ROOT, env });
}

function configWith(raw: Partial<E2EConfig>, cli: NonNullable<Parameters<typeof resolveConfig>[1]['cli']>) {
  return resolveConfig({ targets: [{ name: 'web', engine: WEB_ENGINE }], ...raw }, { projectRoot: ROOT, env: ENV, cli });
}

const running = (selection: ReturnType<typeof select>) =>
  selection.pairs.filter((pair) => pair.disposition === 'run').map((pair) => pair.test.title);

describe('resolveOptions', () => {
  it('pins a test to a configured agent, innermost wins, and rejects a name agents does not define', async () => {
    const agents = { agents: { default: {}, buyer: { context: 'buyer' }, admin: { context: 'admin' } } };
    const col = await collection(() => {
      test.describe('as a buyer', { agent: 'buyer' }, () => {
        test('browses', noop);
        test.describe('refunds', { agent: 'admin' }, () => {
          test('refunds', noop);
          test('as the buyer again', { agent: 'buyer' }, noop);
        });
      });
      test('unpinned', noop);
    });
    const cfg = config(agents);
    expect(col.tests.map((entry) => resolveOptions(entry, cfg).agents)).toEqual([['buyer'], ['admin'], ['buyer'], ['default']]);

    const unknown = await collection(() => {
      test('elsewhere', { agent: 'buyr' }, noop);
    });
    expect(() => resolveOptions(unknown.tests[0]!, cfg)).toThrow(
      /test "elsewhere" in tests\/a\.e2e\.ts names agent "buyr", which agents does not define; configured: default, buyer, admin; did you mean "buyer"\?/,
    );
  });

  it('rejects an empty name, or an empty, repeated, or blank-entry agent list at registration', async () => {
    await expect(collection(() => { test('x', { agent: '' }, noop); })).rejects.toThrow(/test options: agent must be the name of a configured agent/);
    await expect(collection(() => { test('x', { agent: [] }, noop); })).rejects.toThrow(/non-empty list of names/);
    await expect(collection(() => { test('x', { agent: ['a', 'a'] }, noop); })).rejects.toThrow(/agent lists each name once/);
    await expect(collection(() => { test('x', { agent: ['a', ''] }, noop); })).rejects.toThrow(/every entry of agent must be the name/);
  });

  it('runs a test once per pinned agent; --agent narrows a pin to the names both give and leaves a pin it misses whole', async () => {
    const agents = { agents: { default: {}, buyer: {}, admin: {}, guest: {}, thorough: {} } };
    const col = await collection(() => {
      test.describe('as each persona', { agent: ['buyer', 'admin', 'guest'] }, () => {
        test('checks out', noop);
        test('as the admin only', { agent: 'admin' }, noop);
      });
      test('unpinned', noop);
    });
    const agentsOf = (cfg: ReturnType<typeof config>) => col.tests.map((entry) => resolveOptions(entry, cfg).agents);

    expect(agentsOf(config(agents))).toEqual([['buyer', 'admin', 'guest'], ['admin'], ['default']]);
    const pairs = select(col, config(agents)).pairs;
    expect(pairs.filter((pair) => pair.test.title === 'checks out').map((pair) => pair.agent)).toEqual(['buyer', 'admin', 'guest']);
    expect(pairs.map((pair) => pair.disposition)).toEqual(['run', 'run', 'run', 'run', 'run']);

    expect(agentsOf(configWith(agents, { agents: ['guest', 'admin'] }))).toEqual([['admin', 'guest'], ['admin'], ['guest', 'admin']]);
    expect(agentsOf(configWith(agents, { agents: ['thorough'] }))).toEqual([['buyer', 'admin', 'guest'], ['admin'], ['thorough']]);
  });

  it('runs a setup test once per target, as its pin or the first run agent, and rejects a list on it', async () => {
    const col = await collection(() => {
      test.setup('sign in', { sessions: ['s'] }, noop);
      test.setup('sign in as admin', { sessions: ['a'], agent: 'admin' }, noop);
    });
    const cfg = configWith({ agents: { default: {}, buyer: {}, admin: {} } }, { agents: ['buyer', 'admin'] });
    expect(col.tests.map((entry) => resolveOptions(entry, cfg).agents)).toEqual([['buyer'], ['admin']]);
    await expect(
      collection(() => { test.setup('x', { sessions: ['s'], agent: ['a', 'b'] } as never, noop); }),
    ).rejects.toThrow(/setup test runs once per target and pins at most one agent/);
  });

  it('fans a serial group out per agent and rejects a member pinned away from its group', async () => {
    const agents = { agents: { default: {}, buyer: {}, admin: {} } };
    const col = await collection(() => {
      test.describe('wizard', { serial: true, agent: ['buyer', 'admin'] }, () => {
        test('step 1', noop);
        test('step 2', noop);
      });
    });
    expect(select(col, config(agents)).pairs.map((pair) => [pair.test.title, pair.agent])).toEqual([
      ['step 1', 'buyer'],
      ['step 1', 'admin'],
      ['step 2', 'buyer'],
      ['step 2', 'admin'],
    ]);

    const uneven = await collection(() => {
      test.describe('wizard', { serial: true, agent: ['buyer', 'admin'] }, () => {
        test('step 1', noop);
        test('step 2', { agent: 'admin' }, noop);
      });
    });
    expect(() => select(uneven, config(agents))).toThrow(
      /serial group "wizard" in tests\/a\.e2e\.ts runs as agents \[buyer, admin\] but its member "step 2" pins \[admin\]; pin the agent on the serial describe/,
    );
  });

  it('resolves layer precedence (test > inner > outer > config/default), unions tags, and joins agentContext', async () => {
    const col = await collection(() => {
      test('plain', noop);
      test.describe(
        'outer',
        {
          timeout: 10_000,
          retries: 2,
          tags: ['outer'],
          platforms: ['web'],
          session: 'a',
          sessions: ['s1'],
          video: 'on',
          trace: 'on-all-retries',
          failOnAppError: true,
          agentContext: 'outer ctx',
        },
        () => {
          test.describe('inner', { timeout: 20_000, tags: ['inner'], video: 'off', failOnAppError: false }, () => {
            test('inherits', noop);
            test(
              'leaf',
              {
                timeout: 30_000,
                tags: ['leaf'],
                session: 'b',
                sessions: ['s2', 's3'],
                video: 'retain-on-failure',
                trace: 'off',
                failOnAppError: true,
                agentContext: 'leaf ctx',
              },
              noop,
            );
          });
        },
      );
    });
    const cfg = config({ timeout: 5_000 });
    const [plain, inherits, leaf] = col.tests;

    expect(resolveOptions(plain!, cfg)).toMatchObject({
      timeout: 5_000,
      retries: 0,
      platforms: undefined,
      session: undefined,
      sessions: [],
      video: undefined,
      trace: undefined,
      failOnAppError: undefined,
      agentContext: undefined,
    });
    expect(resolveOptions(inherits!, cfg)).toMatchObject({
      timeout: 20_000,
      retries: 2,
      platforms: ['web'],
      session: 'a',
      sessions: ['s1'],
      video: 'off',
      trace: 'on-all-retries',
      failOnAppError: false,
      agentContext: 'outer ctx',
    });
    expect(resolveOptions(leaf!, cfg)).toMatchObject({
      timeout: 30_000,
      retries: 2,
      platforms: ['web'],
      session: 'b',
      sessions: ['s2', 's3'],
      video: 'retain-on-failure',
      trace: 'off',
      failOnAppError: true,
      agentContext: 'outer ctx\nleaf ctx',
    });
    expect([...leaf!.tags].toSorted()).toEqual(['inner', 'leaf', 'outer']);
  });

  it('scopes serial retries, video, and trace to the chain up to the serial root while keeping each member failOnAppError', async () => {
    const col = await collection(() => {
      test.describe('outer', { video: 'retain-on-failure', trace: 'on-first-retry', retries: 2 }, () => {
        test.describe('wizard', { serial: true, failOnAppError: true }, () => {
          test.describe('nested', { retries: 0 }, () => {
            test('inherits', noop);
            test('opts out of app error', { failOnAppError: false }, noop);
          });
        });
        test.describe('recorded wizard', { serial: true, video: 'on' }, () => {
          test('step', noop);
        });
      });
    });
    const [inherits, optsOut, recorded] = col.tests;
    const cfg = config();
    expect(resolveOptions(inherits!, cfg)).toMatchObject({
      retries: 2,
      video: 'retain-on-failure',
      trace: 'on-first-retry',
      failOnAppError: true,
    });
    expect(resolveOptions(optsOut!, cfg).failOnAppError).toBe(false);
    expect(resolveOptions(recorded!, cfg).video).toBe('on');
  });

  it('falls back from unset test video and trace to the target, and computes per-attempt recordings', async () => {
    const col = await collection(() => {
      test('unset', noop);
      test('own', { video: 'off', trace: 'on-all-retries' }, noop);
    });
    const [unset, own] = col.tests;
    const plain = config();
    const target = {
      ...plain.targets[0]!,
      video: { mode: 'on-first-retry', source: 'run' } as const,
      trace: { mode: 'retain-on-failure', source: 'target' } as const,
    };

    expect(pairRecording({ options: resolveOptions(unset!, plain), target }, 'video')).toEqual({ mode: 'on-first-retry', source: 'run' });
    expect(pairRecording({ options: resolveOptions(unset!, plain), target }, 'trace')).toEqual({ mode: 'retain-on-failure', source: 'target' });
    expect(pairRecording({ options: resolveOptions(own!, plain), target }, 'video')).toEqual({ mode: 'off', source: 'test' });
    expect(pairRecording({ options: resolveOptions(own!, plain), target }, 'trace')).toEqual({ mode: 'on-all-retries', source: 'test' });

    const pair = { options: resolveOptions(own!, plain), target };
    expect([0, 1, 2].map((index) => pairRecordings(pair, index).trace)).toEqual([undefined, 'always', 'always']);
    expect(pairRecordings(pair, 0).video).toBeUndefined();
  });

  it('expects a test to fail when it or any group marks it, the innermost reason first', async () => {
    const col = await collection(() => {
      test.describe('legacy', { fail: 'legacy checkout' }, () => {
        test('inherits', noop);
        test('own reason', { fail: 'card form' }, noop);
        test('bare mark keeps the group reason', { fail: true }, noop);
        test('false does not unmark', { fail: false }, noop);
        test('blank reason keeps the group reason', { fail: ' ' }, noop);
        test.describe.fail('inner bare', () => test('nested', noop));
        test.describe('inner false', { fail: false }, () => test('still marked', noop));
        test.describe('inner reason', { fail: 'coupon API' }, () => test('nested reason', noop));
      });
      test.describe.fail('no reason', () => test('default', noop));
      test.describe('plain', () => test('unmarked', noop));
    });
    expect(col.tests.map((entry) => resolveOptions(entry, config()).expectedFailure)).toEqual([
      'legacy checkout',
      'card form',
      'legacy checkout',
      'legacy checkout',
      'legacy checkout',
      'legacy checkout',
      'legacy checkout',
      'coupon API',
      'expected to fail',
      undefined,
    ]);
  });
});

describe('select', () => {
  it('classifies explicit skip, fixme, and todo causes, and errors when only todo tests exist', async () => {
    const col = await collection(() => {
      test('runs', noop);
      test.skip('skipped', noop);
      test.fixme('registered', noop);
      test('by option', { skip: 'fixme' }, noop);
      test.todo('not yet');
      test.describe('skipped group', { skip: 'tracked in #42' }, () => {
        test.fixme('inside a skipped group', noop);
        test('plain member', noop);
      });
    });
    expect(select(col, config()).pairs.map((pair) => [pair.test.title, pair.disposition, pair.skip])).toEqual([
      ['runs', 'run', undefined],
      ['skipped', 'skip', { cause: 'explicit', reason: 'skipped' }],
      ['registered', 'skip', { cause: 'fixme', reason: 'fixme' }],
      ['by option', 'skip', { cause: 'explicit', reason: 'fixme' }],
      ['not yet', 'skip', { cause: 'todo', reason: 'todo' }],
      ['inside a skipped group', 'skip', { cause: 'fixme', reason: 'fixme' }],
      ['plain member', 'skip', { cause: 'explicit', reason: 'tracked in #42' }],
    ]);

    const todoOnly = await collection(() => {
      test.todo('not yet');
    });
    expect(() => select(todoOnly, config())).toThrow(
      '1 tests were collected but none is runnable: 1 marked todo; pass --pass-with-no-tests to allow this',
    );
  });

  it('skips only on a truthy skip option, as skipIf reads the same value', async () => {
    const col = await collection(() => {
      test('blank option', { skip: '' }, noop);
      test.describe('blank group', { skip: '' }, () => {
        test('member', noop);
      });
      test.describe('blank serial group', { serial: true, skip: '' }, () => {
        test('serial member', noop);
      });
      test.skipIf('')('blank skipIf', noop);
      test.describe('skipped group', { skip: 'tracked in #42' }, () => {
        test('blank inside', { skip: '' }, noop);
      });
      test.skipIf(true)('skipIf with a blank option', { skip: '' }, noop);
    });
    expect(select(col, config()).pairs.map((pair) => [pair.test.title, pair.disposition, pair.skip])).toEqual([
      ['blank option', 'run', undefined],
      ['member', 'run', undefined],
      ['serial member', 'run', undefined],
      ['blank skipIf', 'run', undefined],
      ['blank inside', 'skip', { cause: 'explicit', reason: 'tracked in #42' }],
      ['skipIf with a blank option', 'skip', { cause: 'explicit', reason: 'skipped' }],
    ]);
  });

  it('focuses describe.only, test.only, and serial describe.only groups, and rejects .only in CI', async () => {
    const col = await collection(() => {
      test('outside', noop);
      test.describe.only('checkout', () => {
        test('pays', noop);
        test.describe('nested', () => test('refunds', noop));
        test.skip('skipped inside', noop);
        test.fixme('fixme inside', noop);
        test.todo('todo inside');
      });
      test.describe('profile', { only: true }, () => test('renames', noop));
      test.describe.only('unit', { serial: true }, () => {
        test('first', noop);
        test('second', noop);
      });
      test.describe('settings', { only: false }, () => {
        test('sibling', noop);
        test.only('focused elsewhere', noop);
      });
    });
    expect(select(col, config()).pairs.map((pair) => [pair.test.title, pair.disposition, pair.skip?.cause])).toEqual([
      ['outside', 'filtered', 'filtered'],
      ['pays', 'run', undefined],
      ['refunds', 'run', undefined],
      ['skipped inside', 'skip', 'explicit'],
      ['fixme inside', 'skip', 'fixme'],
      ['todo inside', 'skip', 'todo'],
      ['renames', 'run', undefined],
      ['first', 'run', undefined],
      ['second', 'run', undefined],
      ['sibling', 'filtered', 'filtered'],
      ['focused elsewhere', 'run', undefined],
    ]);
    expect(() => select(col, config({}, { ...ENV, CI: '1' } as NodeJS.ProcessEnv))).toThrow(/\.only is rejected in CI/);
  });

  it('narrows a focused group to the .only inside it, as Playwright does', async () => {
    const col = await collection(() => {
      test.describe.only('outer', () => {
        test('dropped', noop);
        test.only('kept', noop);
        test.describe.only('inner', () => {
          test('kept too', noop);
          test.describe('deeper', () => test('kept deeper', noop));
        });
      });
      test.describe.only('through a plain group', () => {
        test('dropped as well', noop);
        test.describe('mid', () => {
          test('dropped in mid', noop);
          test.only('kept in mid', noop);
        });
      });
      test.describe.only('untouched', () => {
        test('kept beside', noop);
        test.describe('opted out?', { only: false }, () => test('kept anyway', noop));
      });
    });
    expect(running(select(col, config()))).toEqual(['kept', 'kept too', 'kept deeper', 'kept in mid', 'kept beside', 'kept anyway']);
  });

  it('keeps a focused group that holds only skipped tests focused, so CI and the empty run still see it', async () => {
    const skippedOnly = await collection(() => {
      test('other', noop);
      test.describe.only('focused', () => test.skip('skipped', noop));
    });
    expect(() => select(skippedOnly, config())).toThrow(
      '2 tests were collected but none is runnable: 1 not focused by .only, 1 skipped explicitly; pass --pass-with-no-tests to allow this',
    );
    const inSkippedGroup = await collection(() => {
      test('other', noop);
      test.describe('broken', { skip: 'broken' }, () => test.describe.only('focused', () => test('x', noop)));
    });
    expect(select(inSkippedGroup, config(), {}, { passWithNoTests: true }).pairs.map((pair) => pair.skip)).toEqual([
      { cause: 'filtered', reason: 'not focused by .only' },
      { cause: 'explicit', reason: 'broken' },
    ]);
    for (const col of [skippedOnly, inSkippedGroup]) {
      expect(() => select(col, config({}, { ...ENV, CI: '1' } as NodeJS.ProcessEnv))).toThrow(/\.only is rejected in CI/);
    }
  });

  it('applies tag (any/all) and excludeTag filters', async () => {
    const col = await collection(() => {
      test('smoke', { tags: ['smoke'] }, noop);
      test('smoke+billing', { tags: ['smoke', 'billing'] }, noop);
      test('plain', noop);
    });
    expect(running(select(col, config(), { tags: ['smoke', 'billing'], tagMode: 'any' }))).toEqual(['smoke', 'smoke+billing']);
    expect(running(select(col, config(), { tags: ['smoke', 'billing'], tagMode: 'all' }))).toEqual(['smoke+billing']);

    const excluded = select(col, config(), { excludeTags: ['billing'] });
    expect(running(excluded)).toEqual(['smoke', 'plain']);
    expect(excluded.pairs.find((pair) => pair.test.title === 'smoke+billing')).toMatchObject({
      disposition: 'filtered',
      skip: { reason: 'carries an excluded tag' },
    });
    expect(running(select(col, config(), { tags: ['smoke'], excludeTags: ['billing'] }))).toEqual(['smoke']);

    expect(() => select(col, config(), { tags: ['smoke'], excludeTags: ['smoke', 'nigthly'] })).toThrow(
      '3 tests were collected but none is runnable: 2 carry one of the excluded tags smoke, nigthly (no test declares it), 1 carry none of the tags smoke; pass --pass-with-no-tests to allow this',
    );
  });

  it('names the tag filter against declared tags and blames it only for tests it filtered', async () => {
    const col = await collection(() => {
      test('smoke', { tags: ['smoke'] }, noop);
      test('billing', { tags: ['billing'] }, noop);
    });
    expect(() => select(col, config(), { tags: ['smok'] })).toThrow(
      '2 tests were collected but none is runnable: 2 carry none of the tags smok (did you mean smoke?); pass --pass-with-no-tests to allow this',
    );
    expect(() => select(col, config(), { tags: ['smoke', 'billing'], tagMode: 'all' })).toThrow(
      '2 tests were collected but none is runnable: 2 do not carry all of the tags smoke, billing; pass --pass-with-no-tests to allow this',
    );
    expect(() => select(col, config(), { tags: ['nightly', 'biling'], tagMode: 'all' })).toThrow(
      '2 do not carry all of the tags nightly (no test declares it), biling (did you mean billing?); pass',
    );

    const narrowed = await collectionOf(
      [
        { file: 'tests/a.e2e.ts', body: () => { test('a', { tags: ['smoke'] }, noop); } },
        { file: 'tests/b.e2e.ts', body: () => { test('b', noop); } },
      ],
      ['tests/b.e2e.ts'],
    );
    expect(() => select(narrowed, config(), { tags: ['smoke'] })).toThrow(
      '2 tests were collected but none is runnable: 1 file not selected by a positional argument, 1 carry none of the tags smoke; pass --pass-with-no-tests to allow this',
    );
    const focused = await collection(() => {
      test.only('debug', noop);
      test('pays', { tags: ['billing'] }, noop);
    });
    expect(() => select(focused, config(), { tags: ['billing'] })).toThrow(
      '2 tests were collected but none is runnable: 1 carry none of the tags billing, 1 not focused by .only; pass --pass-with-no-tests to allow this',
    );
    const untagged = await collection(() => {
      test('plain', noop);
    });
    expect(() => select(untagged, config(), { tags: ['smoke'] })).toThrow(
      '1 tests were collected but none is runnable: 1 carry none of the tags smoke (no test declares it); pass --pass-with-no-tests to allow this',
    );
  });

  it('matches --grep and --grep-invert against the space-joined title path, any pattern of several', async () => {
    const col = await collection(() => {
      test.describe('checkout', () => {
        test('pays', noop);
        test('refunds', noop);
      });
      test('signs in', noop);
    });
    expect(running(select(col, config(), { grep: [/^checkout pays$/] }))).toEqual(['pays']);
    expect(running(select(col, config(), { grep: [/refund/, /signs/] }))).toEqual(['refunds', 'signs in']);
    expect(running(select(col, config(), { grepInvert: [/checkout/] }))).toEqual(['signs in']);
    expect(running(select(col, config(), { grep: [/checkout/], grepInvert: [/REFUND/i] }))).toEqual(['pays']);
    expect(running(select(col, config(), { grep: [/checkout/g] }))).toEqual(['pays', 'refunds']);
    expect(running(select(col, config(), { grep: [], grepInvert: [] }))).toEqual(['pays', 'refunds', 'signs in']);

    const filtered = select(col, config(), { grep: [/pays/] }).pairs.find((pair) => pair.test.title === 'refunds')!;
    expect(filtered.skip?.reason).toBe('title does not match --grep');
    expect(() => select(col, config(), { grep: [/billing/, /admin/i] })).toThrow(
      '3 tests were collected but none is runnable: 3 have titles matching none of /billing/, /admin/i; pass --pass-with-no-tests to allow this',
    );
    expect(() => select(col, config(), { grepInvert: [/./] })).toThrow(
      '3 tests were collected but none is runnable: 3 have titles matching /./; pass --pass-with-no-tests to allow this',
    );
  });

  it('keeps only the tests the last run did not pass, by result id per target and agent', async () => {
    const col = await collection(() => {
      test('passed', noop);
      test('failed', noop);
      test('crashed', noop);
    });
    const cfg = configWith({ agents: { default: {}, admin: {} } }, { agents: ['default', 'admin'] });
    const failedId = (title: string, agent: string) => resultId(col.tests.find((entry) => entry.title === title)!.id, 'web', agent);
    const selection = select(col, cfg, { lastFailed: new Set([failedId('failed', 'default'), failedId('crashed', 'admin')]) });
    expect(selection.pairs.filter((pair) => pair.disposition === 'run').map((pair) => [pair.test.title, pair.agent])).toEqual([
      ['failed', 'default'],
      ['crashed', 'admin'],
    ]);
    expect(selection.pairs[0]!.skip?.reason).toBe('did not fail in the last run');
    expect(() => select(col, config(), { lastFailed: new Set() })).toThrow(
      '3 tests were collected but none is runnable: 3 did not fail in the last run, which had no failures; pass --pass-with-no-tests to allow this',
    );
  });

  it('keeps the consumers of a setup the last run did not pass, which brings the setup back', async () => {
    const col = await collection(() => {
      test.setup('sign in', { sessions: ['member'] }, noop);
      test('signed in', { session: 'member' }, noop);
      test('signed out', noop);
    });
    const idOf = (title: string) => resultId(col.tests.find((entry) => entry.title === title)!.id, 'web', 'default');
    const rerun = (lastFailed: ReadonlySet<string>) => running(select(col, config(), { lastFailed }));
    expect(rerun(new Set([idOf('sign in')]))).toEqual(['sign in', 'signed in']);
    expect(rerun(new Set([idOf('signed out')]))).toEqual(['signed out']);
  });

  it('cuts a shard from the selected tests after every other filter, keeping a serial group together', async () => {
    const col = await collection(() => {
      test('a', noop);
      test('b', { tags: ['slow'] }, noop);
      test.describe('wizard', { serial: true }, () => {
        test('step 1', noop);
        test('step 2', noop);
      });
      test('c', noop);
      test('d', noop);
    });
    const first = select(col, config(), { excludeTags: ['slow'], shard: { index: 1, total: 2 } });
    expect(running(first)).toEqual(['a', 'step 1', 'step 2']);
    expect(first.pairs.find((pair) => pair.test.title === 'c')!.skip?.reason).toBe('outside the shard');
    expect(running(select(col, config(), { excludeTags: ['slow'], shard: { index: 2, total: 2 } }))).toEqual(['c', 'd']);
    const shards = [1, 2, 3].map((index) => running(select(col, config(), { excludeTags: ['slow'], shard: { index, total: 3 } })));
    expect(shards).toEqual([['a', 'step 1', 'step 2'], ['c'], ['d']]);
    expect(() => select(col, config(), { grep: [/^a$/], shard: { index: 2, total: 2 } })).toThrow(
      '6 tests were collected but none is runnable: 1 fall outside shard 2/2 (1 test split across 2 shards), 5 have titles matching none of /^a$/; pass --pass-with-no-tests to allow this',
    );
  });

  it('reports leading, adjacent, after-filtered, and trailing skips in one shard only', async () => {
    const col = await collection(() => {
      test('skipped first', { skip: true }, noop);
      test('a', noop);
      test('b', noop);
      test('skipped one', { skip: true }, noop);
      test('skipped two', { skip: true }, noop);
      test('left out', noop);
      test('skipped after left out', { skip: true }, noop);
      test('c', noop);
      test('d', noop);
      test('skipped last', { skip: true }, noop);
    });
    const shard = (index: number) =>
      select(col, config(), { grepInvert: [/^left out$/], shard: { index, total: 2 } }).pairs.map((pair) => [
        pair.test.title,
        pair.disposition,
        pair.skip?.cause,
      ]);
    expect(shard(1)).toEqual([
      ['skipped first', 'skip', 'explicit'],
      ['a', 'run', undefined],
      ['b', 'run', undefined],
      ['skipped one', 'skip', 'explicit'],
      ['skipped two', 'skip', 'explicit'],
      ['left out', 'filtered', 'filtered'],
      ['skipped after left out', 'skip', 'explicit'],
      ['c', 'filtered', 'filtered'],
      ['d', 'filtered', 'filtered'],
      ['skipped last', 'filtered', 'explicit'],
    ]);
    expect(shard(2)).toEqual([
      ['skipped first', 'filtered', 'explicit'],
      ['a', 'filtered', 'filtered'],
      ['b', 'filtered', 'filtered'],
      ['skipped one', 'filtered', 'explicit'],
      ['skipped two', 'filtered', 'explicit'],
      ['left out', 'filtered', 'filtered'],
      ['skipped after left out', 'filtered', 'explicit'],
      ['c', 'run', undefined],
      ['d', 'run', undefined],
      ['skipped last', 'skip', 'explicit'],
    ]);
  });

  it('brings only the setup tests a shard needs', async () => {
    const col = await collection(() => {
      test.setup('login', { sessions: ['user'] }, noop);
      test('anonymous', noop);
      test('signed in', { session: 'user' }, noop);
    });
    const setup = (selection: ReturnType<typeof select>) => selection.pairs.find((pair) => pair.test.kind === 'setup')!.disposition;
    expect(setup(select(col, config(), { shard: { index: 1, total: 2 } }))).toBe('filtered');
    expect(setup(select(col, config(), { shard: { index: 2, total: 2 } }))).toBe('run');
  });

  it('filters by targets (innermost winning) and platforms, running only where both match', async () => {
    const col = await collection(() => {
      test('clean only', { targets: ['clean'] }, noop);
      test.describe('devtools', { targets: ['devtools'] }, () => {
        test('panel', noop);
        test('both', { targets: ['devtools', 'clean'] }, noop);
      });
      test('ios on phone', { targets: ['devtools', 'phone'], platforms: ['ios'] }, noop);
    });
    const cfg = config({
      targets: [
        { name: 'devtools', engine: WEB_ENGINE },
        { name: 'clean', engine: WEB_ENGINE },
        { name: 'phone', engine: stubEngine('ios') },
        { name: 'tablet', engine: stubEngine('ios') },
      ],
    });
    const selection = select(col, cfg);
    expect(
      selection.pairs
        .filter((pair) => pair.target.name === 'devtools' || pair.target.name === 'clean')
        .map((pair) => [pair.target.name, pair.test.title, pair.disposition, pair.skip?.cause]),
    ).toEqual([
      ['devtools', 'clean only', 'filtered', 'target-unavailable'],
      ['devtools', 'panel', 'run', undefined],
      ['devtools', 'both', 'run', undefined],
      ['devtools', 'ios on phone', 'filtered', 'platform-unavailable'],
      ['clean', 'clean only', 'run', undefined],
      ['clean', 'panel', 'filtered', 'target-unavailable'],
      ['clean', 'both', 'run', undefined],
      ['clean', 'ios on phone', 'filtered', 'platform-unavailable'],
    ]);
    expect(
      selection.pairs
        .filter((pair) => pair.test.title === 'ios on phone')
        .map((pair) => [pair.target.name, pair.disposition, pair.skip?.cause]),
    ).toEqual([
      ['devtools', 'filtered', 'platform-unavailable'],
      ['clean', 'filtered', 'platform-unavailable'],
      ['phone', 'run', undefined],
      ['tablet', 'filtered', 'target-unavailable'],
    ]);
    expect(selection.pairs[0]!.skip?.reason).toBe('test declares targets [clean]');
    expect(() => select(col, cfg, { targetIds: ['clean'], grep: [/panel/] })).toThrow(
      /4 tests were collected but none is runnable: 3 have titles matching none of \/panel\/, 1 declare targets other than clean;/,
    );
  });

  it('keeps the reason of a long targets list inside the report limit', async () => {
    const names = Array.from({ length: 400 }, (_, index) => `target-${String(index).padStart(3, '0')}-${'x'.repeat(20)}`);
    const col = await collection(() => {
      test('most', { targets: names.slice(1) }, noop);
    });
    const selection = select(col, config({ targets: names.map((name) => ({ name, engine: WEB_ENGINE })) }));
    const reason = selection.pairs[0]!.skip!.reason;
    expect(reason.startsWith(`test declares targets [${names[1]}, ${names[2]}`)).toBe(true);
    expect(Buffer.byteLength(reason)).toBe(8192);
  });

  it('rejects unknown, malformed, or serial-overridden targets and sessions options', async () => {
    const unknownTarget = await collection(() => {
      test('typo', { targets: ['wbe'] }, noop);
    });
    expect(() => select(unknownTarget, config())).toThrow(
      /test "typo" in tests\/a\.e2e\.ts names target "wbe", which targets does not define; configured: web; did you mean "web"\?/,
    );

    await expect(collection(() => { test('x', { targets: [] }, noop); })).rejects.toThrow(/targets must be a non-empty list of target names/);
    await expect(collection(() => { test('x', { targets: 'web' as never }, noop); })).rejects.toThrow(/targets must be a non-empty list of target names/);
    await expect(collection(() => { test('x', { targets: ['web', 'web'] }, noop); })).rejects.toThrow(/targets lists each name once/);
    await expect(
      collection(() => {
        test.describe('flow', { serial: true }, () => {
          test('x', { targets: ['web'] }, noop);
        });
      }),
    ).rejects.toThrow(/test option "targets" cannot be overridden inside a serial group/);
    await expect(
      collection(() => {
        test.describe('flow', { serial: true }, () => {
          test.describe('inner', { targets: ['web'] }, () => { test('x', noop); });
        });
      }),
    ).rejects.toThrow(/describe option "targets" cannot be set inside a serial group/);
    await expect(
      collection(() => {
        test.describe('flow', { serial: true }, () => {
          test.describe('inner', { sessions: ['reviewer'] }, () => { test('x', noop); });
        });
      }),
    ).rejects.toThrow(/describe option "sessions" cannot be set inside a serial group/);

    await expect(collection(() => { test('x', { sessions: 'reviewer' as never }, noop); })).rejects.toThrow(/test options: sessions must be a list of session names/);
    await expect(collection(() => { test('x', { sessions: ['a b'] }, noop); })).rejects.toThrow(/every entry of sessions must be the name of a session a setup test saves/);
    await expect(collection(() => { test('x', { sessions: [7 as never] }, noop); })).rejects.toThrow(/every entry of sessions must be the name of a session a setup test saves/);
    await expect(collection(() => { test('x', { sessions: ['a', 'a'] }, noop); })).rejects.toThrow(/sessions lists each name once/);
    await expect(collection(() => { test.describe('g', { sessions: [''] }, () => { test('x', noop); }); })).rejects.toThrow(/describe options: every entry of sessions/);
  });

  it('selects the setup of every session a test consumes (session and sessions) regardless of filters', async () => {
    const col = await collection(() => {
      test.setup('author signs in', { sessions: ['author'] }, noop);
      test.setup('reviewer signs in', { sessions: ['reviewer'] }, noop);
      test.setup('stranger signs in', { sessions: ['stranger'] }, noop);
      test('two users', { session: 'author', sessions: ['reviewer'], tags: ['smoke'] }, noop);
    });
    const selection = select(col, config(), { tags: ['smoke'] });
    const dispositions = Object.fromEntries(selection.pairs.map((pair) => [pair.test.title, pair.disposition]));
    expect(dispositions).toMatchObject({ 'author signs in': 'run', 'reviewer signs in': 'run', 'two users': 'run' });
    expect(dispositions['stranger signs in']).not.toBe('run');
    expect(selection.pairs.find((pair) => pair.test.title === 'two users')!.options).toMatchObject({ session: 'author', sessions: ['reviewer'] });
  });

  it("fails when a consumed session's producer is kept off-target by targets or platforms", async () => {
    const byTarget = await collection(() => {
      test.setup('auth', { sessions: ['member'], targets: ['other'] }, noop);
      test('uses session', { session: 'member' }, noop);
    });
    const cfg = config({ targets: [{ name: 'web', engine: WEB_ENGINE }, { name: 'other', engine: WEB_ENGINE }] });
    expect(() => select(byTarget, cfg)).toThrow(/cannot run on target "web": test declares targets \[other\]/);

    const byPlatform = await collection(() => {
      test.setup('auth', { sessions: ['member'], platforms: ['ios'] }, noop);
      test('uses session', { session: 'member' }, noop);
    });
    expect(() => select(byPlatform, config())).toThrow(/cannot run on target "web"/);
  });

  it('fails on missing or duplicate session producers, naming declared setups or uncollected files', async () => {
    const typo = await collection(() => {
      test.setup('author signs in', { sessions: ['author'] }, noop);
      test('two users', { session: 'author', sessions: ['reviwer'] }, noop);
    });
    expect(() => select(typo, config())).toThrow(/consumes session "reviwer" but no setup test produces it; setup tests declare "author"/);

    const none = await collection(() => {
      test('uses session', { session: 'missing' }, noop);
    });
    expect(() => select(none, config())).toThrow(/no setup test produces it; no collected setup test declares a session$/);

    const narrowed = { ...none, uncollected: [{ file: 'tests/auth.setup.e2e.ts', reason: 'boom' }] };
    expect(() => select(narrowed, config())).toThrow(
      /no setup test produces it; no collected setup test declares a session; it may be declared in a file that failed to collect: tests\/auth\.setup\.e2e\.ts \(boom\)$/,
    );

    const duplicate = await collection(() => {
      test.setup('one', { sessions: ['member'] }, noop);
      test.setup('two', { sessions: ['member'] }, noop);
      test('t', noop);
    });
    expect(() => select(duplicate, config())).toThrow(/duplicate producers/);
  });

  it('selects a complete serial group atomically under tag and grep filters', async () => {
    const col = await collection(() => {
      test.describe('wizard', { serial: true }, () => {
        test('step 1', { tags: ['smoke'] }, noop);
        test('step 2', { tags: ['slow'] }, noop);
      });
    });
    const selection = select(col, config(), { tags: ['smoke'] });
    const step2 = selection.pairs.find((pair) => pair.test.title === 'step 2')!;
    expect(step2.disposition).toBe('run');
    expect(step2.skip).toBeUndefined();

    const grepped = select(col, config(), { grep: [/step 1/], excludeTags: ['slow'] });
    expect(grepped.pairs.map((pair) => pair.disposition)).toEqual(['run', 'run']);
    expect(() => select(col, config(), { excludeTags: ['smoke', 'slow'] })).toThrow(/2 carry one of the excluded tags smoke, slow/);
  });

  it('reports NO_TESTS with per-cause counts unless passWithNoTests', async () => {
    const skipped = await collection(() => {
      test.skip('skipped', noop);
    });
    expect(() => select(skipped, config())).toThrow(
      '1 tests were collected but none is runnable: 1 skipped explicitly; pass --pass-with-no-tests to allow this',
    );
    expect(() => select(skipped, config(), {}, { passWithNoTests: true })).not.toThrow();

    const fixme = await collection(() => {
      test.fixme('not yet', noop);
    });
    expect(() => select(fixme, config())).toThrow(
      '1 tests were collected but none is runnable: 1 marked fixme; pass --pass-with-no-tests to allow this',
    );

    const mixed = await collection(() => {
      test('mobile only', { platforms: ['ios'] }, noop);
      test.skip('later', noop);
      test.setup('login', { sessions: ['user'] }, noop);
    });
    expect(() => select(mixed, config())).toThrow(
      '3 tests were collected but none is runnable: 1 declare platforms other than web, 1 skipped explicitly, 1 setup tests, which run only for the sessions selected tests need; pass --pass-with-no-tests to allow this',
    );
    const tagged = await collection(() => {
      test('smoke', { tags: ['smoke'] }, noop);
      test('mobile only', { platforms: ['ios'] }, noop);
    });
    expect(() => select(tagged, config(), { tags: ['billing'] })).toThrow(
      '2 tests were collected but none is runnable: 2 carry none of the tags billing (no test declares it); pass --pass-with-no-tests to allow this',
    );
  });

  it('names unmatched positionals in NO_TESTS with the nearest discovered file or excluding ! entry', async () => {
    const typo = await collection(() => {}, 'tests/agent.e2e.ts', ['tests/agnet.e2e.ts', 'tests/*.spec.ts']);
    expect(() => select(typo, config())).toThrow(
      'no test file matched tests/agnet.e2e.ts (did you mean tests/agent.e2e.ts?), tests/*.spec.ts; the config globs discovered tests/agent.e2e.ts; pass --pass-with-no-tests to allow this',
    );
    expect(() => select(typo, config(), {}, { passWithNoTests: true })).not.toThrow();

    const excluded = await collection(() => {}, 'tests/wip/b.e2e.ts', ['tests/wip/a.e2e.ts']);
    expect(() => select(excluded, config({ tests: ['tests/**/*.e2e.ts', '!tests/wip/a.e2e.ts', '!tests/wip/c*'] }))).toThrow(
      'no test file matched tests/wip/a.e2e.ts (excluded by the tests entry "!tests/wip/a.e2e.ts"); the config globs discovered tests/wip/b.e2e.ts; pass --pass-with-no-tests to allow this',
    );
  });

  it('explains empty discovery with the globs, the root, and any look-alike files', () => {
    expect(() => select(emptyCollection(), config())).toThrow(
      `no test file matched "tests/**/*.e2e.ts" under ${ROOT}; create a test file such as tests/example.e2e.ts, or set tests in the config; pass --pass-with-no-tests to allow this`,
    );
    expect(() =>
      select(emptyCollection(['tests/login.test.ts', 'tests/a.spec.ts', 'tests/b.spec.ts', 'tests/c.spec.ts']), config()),
    ).toThrow(
      'found tests/login.test.ts, tests/a.spec.ts, tests/b.spec.ts and 1 more, which the pattern does not match: rename to *.e2e.ts, or set tests in the config to a glob that matches',
    );
    expect(() => select(emptyCollection(['tests/a.e2e.js', 'tests/b.e2e.js']), config())).toThrow(
      'found tests/a.e2e.js, tests/b.e2e.js, which the pattern does not match: set tests in the config to a glob such as "tests/**/*.e2e.js"',
    );
    expect(() => select(emptyCollection(['e2e/login.e2e.js']), config())).toThrow(
      'found e2e/login.e2e.js, which the pattern does not match: set tests in the config to a glob such as "e2e/**/*.e2e.js"',
    );
    expect(() => select(emptyCollection(['e2e/login.e2e.ts']), config())).toThrow(
      'found e2e/login.e2e.ts, which the pattern does not match: set tests in the config to "e2e/**/*.e2e.ts"',
    );
    expect(() => select(emptyCollection(['e2e/login.e2e.mts']), config())).toThrow(
      'found e2e/login.e2e.mts, which the pattern does not match: set tests in the config to "e2e/**/*.e2e.mts"',
    );
    expect(() => select(emptyCollection(['tests/a.e2e.js', 'tests/b.e2e.mjs']), config())).toThrow('rename to *.e2e.ts');
    expect(() => select(emptyCollection(), config(), {}, { passWithNoTests: true })).not.toThrow();
  });

  it('points at the import when a matched file registered no tests', async () => {
    const col = await collection(() => {});
    expect(() => select(col, config())).toThrow(
      "tests/a.e2e.ts registered no tests; import { test } from 'e2e' (or from the engine package) and call test() at the top level of the module",
    );
  });
});

describe('select with what the test filters left out', () => {
  function leftOut(col: Collection, entries: readonly (readonly [title: string, filter: string, reason: string])[]): NonNullable<SelectionFilters['excluded']> {
    return new Map(entries.map(([title, filter, reason]) => [col.tests.find((entry) => entry.title === title)!.id, { filter, reason }]));
  }

  it('leaves the test out on every target and agent, naming the filter and its reason', async () => {
    const col = await collection(() => {
      test('pays', noop);
      test('refunds', noop);
    });
    const cfg = resolveConfig(
      { targets: [{ name: 'web', engine: WEB_ENGINE }, { name: 'web-2', engine: WEB_ENGINE }], agents: { default: {}, admin: {} } },
      { projectRoot: ROOT, env: ENV, cli: { agents: ['default', 'admin'] } },
    );
    const selection = select(col, cfg, { excluded: leftOut(col, [['refunds', 'areas', 'the diff misses it']]) });
    const refunds = selection.pairs.filter((pair) => pair.test.title === 'refunds');
    expect(refunds.map((pair) => [pair.target.name, pair.agent])).toEqual([
      ['web', 'default'],
      ['web', 'admin'],
      ['web-2', 'default'],
      ['web-2', 'admin'],
    ]);
    for (const pair of refunds) {
      expect(pair.disposition).toBe('filtered');
      expect(pair.skip).toEqual({ cause: 'filtered', reason: 'the diff misses it', filter: 'areas' });
    }
    expect(selection.pairs.filter((pair) => pair.disposition === 'run').every((pair) => pair.test.title === 'pays' && pair.skip === undefined)).toBe(true);
  });

  it('brings a left-out serial member back with a kept one, and drops a group left out whole', async () => {
    const col = await collection(() => {
      test.describe('wizard', { serial: true }, () => {
        test('step 1', noop);
        test('step 2', noop);
      });
      test('other', noop);
    });
    const one = select(col, config(), { excluded: leftOut(col, [['step 1', 'areas', 'unaffected']]) });
    expect(running(one)).toEqual(['step 1', 'step 2', 'other']);
    expect(one.pairs.find((pair) => pair.test.title === 'step 1')!.skip).toBeUndefined();

    const both = select(col, config(), { excluded: leftOut(col, [['step 1', 'areas', 'unaffected'], ['step 2', 'areas', 'unaffected']]) });
    expect(running(both)).toEqual(['other']);
    expect(both.pairs.filter((pair) => pair.test.serialId !== undefined).map((pair) => pair.skip)).toEqual([
      { cause: 'filtered', reason: 'unaffected', filter: 'areas' },
      { cause: 'filtered', reason: 'unaffected', filter: 'areas' },
    ]);
  });

  it('runs a setup only for the consumers the filters kept', async () => {
    const col = await collection(() => {
      test.setup('sign in', { sessions: ['member'] }, noop);
      test('signed in', { session: 'member' }, noop);
      test('anonymous', noop);
    });
    const consumerOut = select(col, config(), { excluded: leftOut(col, [['signed in', 'areas', 'unaffected']]) });
    expect(running(consumerOut)).toEqual(['anonymous']);
    const consumerKept = select(col, config(), { excluded: leftOut(col, [['anonymous', 'areas', 'unaffected']]) });
    expect(running(consumerKept)).toEqual(['sign in', 'signed in']);
  });

  it("cuts --shard on the unfiltered selection, then leaves out only this shard's pairs", async () => {
    const col = await collection(() => {
      test('a', noop);
      test('b', noop);
      test('c', noop);
      test('d', noop);
    });
    const pair = (selection: ReturnType<typeof select>, title: string) => selection.pairs.find((entry) => entry.test.title === title)!;
    const outside = { cause: 'filtered', reason: 'outside the shard', otherShard: true };
    const unaffected = { cause: 'filtered', reason: 'unaffected', filter: 'areas' };
    const excluded = leftOut(col, [['b', 'areas', 'unaffected']]);
    const first = select(col, config(), { excluded, shard: { index: 1, total: 2 } });
    expect(running(first)).toEqual(['a']);
    expect(pair(first, 'b').skip).toEqual(unaffected);
    expect(pair(first, 'c').skip).toEqual(outside);
    expect(pair(first, 'd').skip).toEqual(outside);
    const second = select(col, config(), { excluded, shard: { index: 2, total: 2 } });
    expect(running(second)).toEqual(['c', 'd']);
    expect(pair(second, 'a').skip).toEqual(outside);
    expect(pair(second, 'b').skip).toEqual(outside);
  });

  it('leaves out only what would run: a platform verdict on another target stands', async () => {
    const col = await collection(() => {
      test('web only', { platforms: ['web'] }, noop);
      test('kept', noop);
    });
    const cfg = config({ targets: [{ name: 'web', engine: stubEngine('web', 'toy') }, { name: 'ios', engine: stubEngine('ios') }] });
    const filtered = select(col, cfg, { excluded: leftOut(col, [['web only', 'areas', 'unaffected']]) });
    const pair = (title: string, target: string) => filtered.pairs.find((entry) => entry.test.title === title && entry.target.name === target)!;
    expect(pair('web only', 'web').skip).toEqual({ cause: 'filtered', reason: 'unaffected', filter: 'areas' });
    expect(pair('web only', 'ios').skip?.cause).toBe('platform-unavailable');
  });
});

describe('repeatEach', () => {
  it('runs every runnable ordinary pair n times, adjacent and numbered, and setups or left-out pairs once', async () => {
    const col = await collection(() => {
      test.setup('login', { sessions: ['user'] }, noop);
      test('a', { session: 'user' }, noop);
      test('b', { tags: ['slow'] }, noop);
      test.skip('c', noop);
    });
    const once = select(col, config(), { excludeTags: ['slow'] });
    expect(repeatEach(once, 1)).toBe(once);
    const thrice = repeatEach(once, 3);
    expect(thrice.pairs.map((pair) => [pair.test.title, pair.disposition, pair.repeat])).toEqual([
      ['login', 'run', 0],
      ['a', 'run', 0],
      ['a', 'run', 1],
      ['a', 'run', 2],
      ['b', 'filtered', 0],
      ['c', 'skip', 0],
    ]);
    expect(thrice.perTarget[0]!.pairs).toEqual(thrice.pairs);
  });
});

describe('positional file selection', () => {
  const THIS_FILE = fileURLToPath(import.meta.url);
  const TESTS_ROOT = path.dirname(path.dirname(THIS_FILE));
  const THIS_RELATIVE = 'unit/select.test.ts';
  async function collectionAtLines(body: () => void, pick: (declared: readonly number[]) => readonly number[]): Promise<Collection> {
    const registration = await collectModule(async () => body());
    const declared = registration.tests.map((entry) => entry.source!.line);
    const collected = collectFromRegistration(TESTS_ROOT, THIS_FILE, registration, true, pick(declared));
    return { files: [collected], tests: collected.tests, nearMisses: [], unmatchedPositionals: [], uncollected: [] };
  }

  it('selects only tests declared at named file:line positions and pulls serial groups in whole', async () => {
    const plain = await collectionAtLines(
      () => {
        test('first', noop);
        test('second', noop);
        test('third', noop);
      },
      (declared) => [declared[1]!],
    );
    const selection = select(plain, config());
    expect(selection.pairs.map((pair) => [pair.test.title, pair.disposition])).toEqual([
      ['first', 'filtered'],
      ['second', 'run'],
      ['third', 'filtered'],
    ]);
    expect(selection.pairs[0]!.skip?.reason).toBe('not declared at a line a positional named');

    const serial = await collectionAtLines(
      () => {
        test.describe('wizard', { serial: true }, () => {
          test('step 1', noop);
          test('step 2', noop);
        });
        test('other', noop);
      },
      (declared) => [declared[1]!],
    );
    expect(select(serial, config()).pairs.map((pair) => pair.disposition)).toEqual(['run', 'run', 'filtered']);
  });

  it('names unmatched file:line positions with declared lines, and ignores imported declarations', async () => {
    const registration = await collectModule(async () => {
      test('declared elsewhere', noop);
    });
    const line = registration.tests[0]!.source!.line;
    const importer = collectFromRegistration(TESTS_ROOT, path.join(TESTS_ROOT, 'unit', 'importer.e2e.ts'), registration, true, [line]);
    expect(importer.tests[0]!.selected).toBe(false);
    expect(importer.declaredLines).toEqual([]);
    const importedCol: Collection = { files: [importer], tests: importer.tests, nearMisses: [], unmatchedPositionals: [], uncollected: [] };
    expect(() => select(importedCol, config())).toThrow(
      `1 not declared at a line a positional named: unit/importer.e2e.ts:${line} names no test (the file declares no test itself)`,
    );

    const col = await collectionAtLines(
      () => {
        test('first', noop);
        test('second', noop);
      },
      (declared) => [declared[0]! - 1, declared[1]! + 1],
    );
    const [first, second] = col.tests.map((entry) => entry.source!.line);
    expect(() => select(col, config())).toThrow(
      `2 tests were collected but none is runnable: 2 not declared at a line a positional named: ${THIS_RELATIVE}:${first! - 1}, ${THIS_RELATIVE}:${second! + 1} name no test (declared at lines ${first}, ${second}); pass --pass-with-no-tests to allow this`,
    );
  });

  it('decides focus after the lines, so a test.only they leave out does not narrow its group', async () => {
    const col = await collectionAtLines(
      () => {
        test.describe.only('group', () => {
          test('a', noop);
          test.only('b', noop);
        });
        test('c', noop);
      },
      (declared) => [declared[0]!, declared[2]!],
    );
    expect(select(col, config()).pairs.map((pair) => [pair.test.title, pair.disposition, pair.skip?.cause])).toEqual([
      ['a', 'run', undefined],
      ['b', 'filtered', 'filtered'],
      ['c', 'filtered', 'filtered'],
    ]);
    expect(() => select(col, config({}, { ...ENV, CI: '1' } as NodeJS.ProcessEnv))).toThrow(/\.only is rejected in CI/);
  });

  it("runs the setup a selected test needs from a file no positional named, and leaves that file's tests unselected", async () => {
    const col = await collectionOf(
      [
        {
          file: 'tests/auth.setup.e2e.ts',
          body: () => {
            test.setup('sign in', { sessions: ['admin'] }, async () => {});
            test('an ordinary neighbour of the setup', noop);
          },
        },
        {
          file: 'tests/dashboard.e2e.ts',
          body: () => {
            test('opens the dashboard', { session: 'admin' }, noop);
          },
        },
      ],
      ['tests/dashboard.e2e.ts'],
    );
    const selection = select(col, config());
    const byTitle = (title: string) => selection.pairs.find((pair) => pair.test.title === title)!;
    expect(byTitle('opens the dashboard').disposition).toBe('run');
    expect(byTitle('sign in').disposition).toBe('run');
    const neighbour = byTitle('an ordinary neighbour of the setup');
    expect(neighbour.disposition).toBe('filtered');
    expect(neighbour.skip).toEqual({ cause: 'filtered', reason: 'file not selected by a positional argument' });
  });

  it('keeps an explicit skip whose reason matches the internal target-grep text', async () => {
    const col = await collectionOf([
      {
        file: 'tests/a.e2e.ts',
        body: () => {
          test('runs', noop);
          test('skipped', { skip: 'excluded by target grep or grepInvert' }, noop);
        },
      },
    ]);
    const selection = select(col, config());
    expect(selection.pairs.find((pair) => pair.test.title === 'skipped')).toMatchObject({
      disposition: 'skip',
      skip: { cause: 'explicit', reason: 'excluded by target grep or grepInvert' },
    });
  });

  it('ignores a .only in a file no positional named, locally and in CI', async () => {
    const modules = [
      { file: 'tests/a.e2e.ts', body: () => { test('a', noop); } },
      { file: 'tests/b.e2e.ts', body: () => { test.only('debug', noop); } },
    ];
    const local = select(await collectionOf(modules, ['tests/a.e2e.ts']), config());
    const byTitle = (title: string) => local.pairs.find((pair) => pair.test.title === title)!;
    expect(byTitle('a').disposition).toBe('run');
    expect(byTitle('debug').disposition).toBe('filtered');
    const ci = config({}, { ...ENV, CI: '1' });
    const narrowed = await collectionOf(modules, ['tests/a.e2e.ts']);
    const whole = await collectionOf(modules);
    expect(() => select(narrowed, ci)).not.toThrow();
    expect(() => select(whole, ci)).toThrow(/\.only is rejected in CI/);
  });
});

describe('consumesSession', () => {
  const consumes = async (body: () => void): Promise<boolean> => consumesSession(await collectModule(async () => body()));

  it('detects session or sessions from the test or surrounding groups, following the innermost override', async () => {
    expect(await consumes(() => test('a', noop))).toBe(false);
    expect(await consumes(() => test('a', { session: 'user' }, noop))).toBe(true);
    expect(await consumes(() => test('a', { sessions: ['user'] }, noop))).toBe(true);
    expect(await consumes(() => test.describe('group', { sessions: ['user'] }, () => test.describe('inner', () => test('a', noop))))).toBe(true);
    expect(await consumes(() => test.describe('group', { session: 'user' }, () => test('a', noop)))).toBe(true);
    expect(await consumes(() => test.describe('group', { sessions: ['user'] }, () => test('a', { sessions: [] }, noop)))).toBe(false);
  });
});
