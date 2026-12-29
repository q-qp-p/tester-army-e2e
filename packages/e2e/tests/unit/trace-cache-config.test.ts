import os from 'node:os';
import path from 'node:path';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { createAgentCacheContext, settleStagedTraces } from '@e2e-dev/core/lib/cache/context';
import { web } from '@e2e-dev/web/engine';
import { replayIdentity, targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import { recordedProvenance } from '@e2e-dev/core/lib/cache/recorder';
import { FileCacheStore } from '@e2e-dev/core/lib/cache/store';
import { buildTraceEntry } from '@e2e-dev/core/lib/cache/trace';
import { readTraceEntry } from '@e2e-dev/core/lib/cache/trace-read';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import type { ActionTrace, CacheStore } from '@e2e-dev/core/lib/types';
import type { E2EConfig } from '../../src/run-types.ts';
import { stubEngine } from '../helpers/fake-engine.ts';

const ROOT = path.resolve('/tmp/e2e-cache-config-tests');
const BASE_ENV = {} as NodeJS.ProcessEnv;

function resolve(
  raw: Partial<E2EConfig>,
  env: NodeJS.ProcessEnv = BASE_ENV,
  cli: Parameters<typeof resolveConfig>[1]['cli'] = {},
) {
  return resolveConfig({ targets: [{ name: 'web', engine: stubEngine('web') }], ...raw }, { projectRoot: ROOT, env, cli });
}

const APP = {};

it('keys web replays by effective settings and keeps saved storage independent of the profile', () => {
  const profile = { viewport: { width: 390, height: 844 }, locale: 'pl-PL', timezoneId: 'Europe/Warsaw' };
  const app = { url: 'https://shop.test' };
  const target = (engine: ReturnType<typeof web>) => resolve({ targets: [{ engine }] }).targets[0]!;
  const base = target(web({ app }));
  const narrow = target(web({ ...profile, app }));
  const key = replayIdentity(narrow);
  expect(replayIdentity(base, profile)).toEqual(key);
  expect(replayIdentity(base, { dedicatedProcess: true })).toEqual(replayIdentity(base));
  expect(replayIdentity(target(web({ ...profile, dedicatedProcess: true, app })))).toEqual(key);
  expect(replayIdentity(narrow, {})).toEqual(key);
  expect(replayIdentity(base, { viewport: { width: 1280, height: 720 } })).toEqual(replayIdentity(base));
  for (const change of [{ viewport: { width: 1280, height: 844 } }, { locale: 'de-DE' }, { timezoneId: 'UTC' }]) {
    expect(replayIdentity(narrow, change)).not.toEqual(key);
  }
  expect(targetIdentity(narrow)).toEqual(targetIdentity(base));
});

it('rejects non-JSON replay profiles instead of silently sharing the default recordings', () => {
  const target = resolve({ targets: [{ engine: web({ app: { url: 'https://shop.test' } }) }] }).targets[0]!;
  const engine = { ...target.engine, replayProfile: () => new Map([['locale', 'de-DE']]) };
  expect(() => replayIdentity({ ...target, engine })).toThrow(/replayProfile.*JSON-safe/u);
});

function memoryStore(): CacheStore & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    writable: true,
    read: async (keyHash) => {
      const serialized = entries.get(keyHash);
      if (serialized === undefined) return { status: 'miss' };
      const entry = readTraceEntry(JSON.parse(serialized));
      return entry === undefined
        ? { status: 'invalid', reason: 'not a trace-2 entry', bytes: serialized.length }
        : { status: 'hit', entry, bytes: serialized.length };
    },
    write: async (keyHash, payload) => {
      const serialized = JSON.stringify(buildTraceEntry(payload));
      entries.set(keyHash, serialized);
      return { bytes: serialized.length };
    },
    delete: async (keyHash) => {
      entries.delete(keyHash);
    },
  };
}

const STEP = {
  testId: 'tests/a.e2e.ts::a',
  targetId: 'web',
  instructionDigest: 'd'.repeat(64),
  paramsDigest: 'e'.repeat(64),
  callIndex: 0,
  agent: 'default',
};

const trace = (summary: string): ActionTrace => ({
  verify: [{ text: 'Done', check: 'visible' }],
  actions: [{ name: 'tap', summary: 'tap button "X"', target: { role: 'button', name: 'X' } }],
  executor: { name: 'test' },
  recordedFor: STEP,
  summary,
});

describe('cache config resolution', () => {
  it('defaults to read-write under .e2e/cache, honors config mode/dir, and lets --no-cache win over config and CI', () => {
    const resolved = resolve(APP).cache;
    expect(resolved.mode).toBe('read-write');
    expect(resolved.store).toBeUndefined();
    expect(resolved.dir).toBe(path.join(ROOT, '.e2e', 'cache'));
    expect(resolve({ ...APP, cache: { dir: 'shared' } }).cache.dir).toBe(path.join(ROOT, 'shared'));
    expect(resolve({ ...APP, cache: { mode: 'read-only' } }).cache.mode).toBe('read-only');
    expect(resolve({ ...APP, cache: { mode: 'off' } }).cache.mode).toBe('off');
    expect(resolve({ ...APP, cache: 'read-write' }, BASE_ENV, { cache: 'off' }).cache.mode).toBe('off');
    expect(resolve(APP, { ...BASE_ENV, CI: '1' }, { cache: 'off' }).cache.mode).toBe('off');
  });

  it('resolves directory precedence (--cache-dir > E2E_CACHE_DIR > cache.dir), keeps mode independent, and expands leading ~', () => {
    const configured = { ...APP, cache: { mode: 'read-only' as const, dir: 'configured' } };
    const env = { ...BASE_ENV, E2E_CACHE_DIR: '../shared/e2e' };
    expect(resolve(configured, env, { cacheDir: '/abs/flag' }).cache.dir).toBe(path.resolve('/abs/flag'));
    expect(resolve(configured, env).cache).toMatchObject({ mode: 'read-only', dir: path.resolve(ROOT, '../shared/e2e') });
    expect(resolve(configured, { ...BASE_ENV, E2E_CACHE_DIR: ' ' }).cache.dir).toBe(path.join(ROOT, 'configured'));
    expect(resolve(APP, env, { cache: 'off', cacheDir: 'flag' }).cache).toMatchObject({ mode: 'off', dir: path.join(ROOT, 'flag') });
    expect(resolve(APP, { ...env, CI: '1' }).cache.mode).toBe('read-only');
    expect(resolve(APP, { ...BASE_ENV, E2E_CACHE_DIR: '~/x' }).cache.dir).toBe(path.join(os.homedir(), 'x'));
    expect(resolve(APP, BASE_ENV, { cacheDir: '~' }).cache.dir).toBe(os.homedir());
    expect(resolve(APP, BASE_ENV, { cacheDir: '~x' }).cache.dir).toBe(path.join(ROOT, '~x'));
  });

  it('refuses --cache-dir beside cache.store, ignores E2E_CACHE_DIR there, and rejects blank or output-overlapping dirs', () => {
    const stored = { cache: { store: memoryStore() } };
    expect(() => resolve(stored, BASE_ENV, { cacheDir: 'shared' })).toThrow(
      '--cache-dir names a file store directory, but cache.store replaces the file store; drop one',
    );
    expect(resolve(stored, { ...BASE_ENV, E2E_CACHE_DIR: '.e2e' }).cache).toMatchObject({ store: stored.cache.store, dir: path.join(ROOT, '.e2e', 'cache') });
    expect(() => resolve(APP, BASE_ENV, { cacheDir: ' ' })).toThrow('--cache-dir must be a non-empty path');
    expect(() => resolve(APP, { ...BASE_ENV, E2E_CACHE_DIR: '.e2e' })).toThrow('output ".e2e" (the default) is the cache directory .e2e or inside it');
    expect(() => resolve(APP, BASE_ENV, { cacheDir: '.e2e/results/cache' })).toThrow(
      'output ".e2e" (the default) would hold --cache-dir .e2e/results/cache under results/, which the run owns; move --cache-dir or the output',
    );
  });

  it('demotes only an unset mode in CI, honoring explicit modes and host-supplied stores', () => {
    const ci = { ...BASE_ENV, CI: '1' };
    const store = memoryStore();
    expect(resolve(APP, ci).cache.mode).toBe('read-only');
    expect(resolve({ ...APP, cache: { dir: 'shared' } }, ci).cache.mode).toBe('read-only');
    expect(resolve({ ...APP, cache: 'off' }, ci).cache.mode).toBe('off');
    expect(resolve({ ...APP, cache: 'read-write' }, ci).cache.mode).toBe('read-write');
    expect(resolve({ ...APP, cache: { mode: 'read-write' } }, ci).cache.mode).toBe('read-write');
    expect(resolve({ ...APP, cache: { mode: 'read-write', store } }, ci).cache).toMatchObject({ mode: 'read-write', store });
  });

  it('tracks strict sources and rejects strict with cache off unless overridden by --no-cache', () => {
    expect(resolve(APP).cache.strict).toBe(false);
    expect(resolve({ cache: { strict: true } }).cache).toMatchObject({ mode: 'read-write', strict: { config: true, flag: false } });
    expect(resolve({ cache: 'read-only' }, BASE_ENV, { cacheStrict: true }).cache).toMatchObject({ mode: 'read-only', strict: { config: false, flag: true } });
    expect(() => resolve({ cache: { mode: 'off', strict: true } })).toThrow("cache.strict replays recordings, so it needs the replay cache: cache mode is 'off'");
    expect(() => resolve({ cache: 'off' }, BASE_ENV, { cacheStrict: true })).toThrow("--strict-cache replays recordings, so it needs the replay cache: cache mode is 'off'");
    expect(() => resolve({}, BASE_ENV, { cacheStrict: true, cache: 'off' })).toThrow('--strict-cache replays recordings, so it needs the replay cache: drop --no-cache');
    expect(resolve({ cache: { strict: true } }, BASE_ENV, { cache: 'off' }).cache.mode).toBe('off');
  });

  it('rejects unknown modes, unknown keys, non-boolean strict, and non-store store values', () => {
    expect(() => resolve({ ...APP, cache: 'aggressive' as never })).toThrow(/cache mode/);
    expect(() => resolve({ ...APP, cache: { mode: 'off', ttl: 5 } as never })).toThrow(/unknown cache config key "ttl"/);
    expect(() => resolve({ cache: { strict: 'yes' as unknown as boolean } })).toThrow(/cache\.strict must be a boolean/);
    expect(() => resolve({ ...APP, cache: { store: { read: true } } as never })).toThrow(/cache.store must implement CacheStore/);
  });
});

describe('REPLAY_STALE advice', () => {
  const TARGET = {
    targetId: 'web',
    platform: 'web',
    engineName: 'playwright',
    appIdentity: 'a'.repeat(64),
  } as const;
  const adviceFor = (raw: Partial<E2EConfig>, cli: Parameters<typeof resolveConfig>[1]['cli'] = {}) => {
    const config = resolve(raw, BASE_ENV, cli);
    const context = createAgentCacheContext({
      cache: config.cache, projectRoot: config.projectRoot, projectId: 'p', testId: 't', target: TARGET,
    });
    return context?.strict === false || context?.strict === undefined ? undefined : context.strict.advice;
  };

  it('adapts strict advice to project-relative dirs, external dirs, and custom stores', () => {
    const relative = adviceFor({ cache: { strict: true, dir: 'recordings/replays' } }, { cacheStrict: true });
    expect(relative).toContain('without --strict-cache');
    expect(relative).toContain('with cache.strict set to false');
    expect(relative).toMatch(/commit .* under recordings\/replays$/u);

    const dir = path.resolve('/shared/e2e').split(path.sep).join('/');
    const external = adviceFor({}, { cacheStrict: true, cacheDir: dir });
    expect(external).toContain(dir);
    expect(external).not.toContain('commit');

    expect(adviceFor({ cache: { strict: true, store: memoryStore() } })).toContain('configured cache.store');
  });
});

describe('settleStagedTraces', () => {
  function contextWith(store: CacheStore) {
    const context = createAgentCacheContext({
      cache: { mode: 'read-write', store, dir: '/unused', strict: false },
      projectRoot: ROOT,
      projectId: 'p',
      testId: 't',
      target: {
        targetId: 'web',
        platform: 'web',
        engineName: 'playwright',
        appIdentity: 'a'.repeat(64),
      },
    });
    expect(context).toBeDefined();
    return context!;
  }

  function completed(index: number) {
    return { index, firstCheck: index + 1, completionOrder: index + 1 };
  }

  const KEY_A = 'a'.repeat(64);
  const KEY_B = 'b'.repeat(64);

  it('writes only traces confirmed by a later verification step, and evicts unconfirmed implicated ones', async () => {
    const store = memoryStore();
    store.entries.set(KEY_B, JSON.stringify(buildTraceEntry(trace('stale trailing flow'))));
    const context = contextWith(store);
    context.staged.push({ kind: 'write', keyHash: KEY_A, trace: trace('one'), step: completed(1) });
    context.staged.push({ kind: 'write', keyHash: KEY_B, trace: trace('two'), step: completed(3) });
    await settleStagedTraces(context, { lastVerifiedStepIndex: 2, implicatesUnconfirmed: true });
    expect([...store.entries.keys()]).toEqual([KEY_A]);
    expect(context.staged).toHaveLength(0);

    const empty = memoryStore();
    const unverified = contextWith(empty);
    unverified.staged.push({ kind: 'write', keyHash: KEY_A, trace: trace('unchecked'), step: completed(1) });
    await settleStagedTraces(unverified, { lastVerifiedStepIndex: -1, implicatesUnconfirmed: true });
    expect(empty.entries.size).toBe(0);
  });

  it('leaves a confirmed kept entry untouched and evicts an unconfirmed kept entry', async () => {
    const store = memoryStore();
    const stored = JSON.stringify(buildTraceEntry(trace('replayed flow')));
    store.entries.set(KEY_A, stored);
    store.entries.set(KEY_B, stored);
    const context = contextWith(store);
    context.staged.push({ kind: 'keep', keyHash: KEY_A, step: completed(1), recordedFor: STEP });
    context.staged.push({ kind: 'keep', keyHash: KEY_B, step: completed(3), recordedFor: STEP });
    const writes = await settleStagedTraces(context, { lastVerifiedStepIndex: 2, implicatesUnconfirmed: true });
    expect(store.entries.get(KEY_A)).toBe(stored);
    expect(store.entries.has(KEY_B)).toBe(false);
    expect([...writes]).toEqual([[1, 'kept'], [3, 'evicted']]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not report default-store eviction when the entry directory denies deletion', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'e2e-cache-delete-'));
    try {
      const store = new FileCacheStore({ directory, maxBytes: 1_048_576, writable: true });
      await store.write(KEY_B, trace('stale trailing flow'));
      const entryPath = path.join(directory, (await store.recordings())[0]!.name);
      const before = await readFile(entryPath, 'utf8');
      await chmod(directory, 0o500);
      const context = contextWith(store);
      context.staged.push({ kind: 'keep', keyHash: KEY_B, step: completed(3), recordedFor: STEP });
      const writes = await settleStagedTraces(context, { lastVerifiedStepIndex: 2, implicatesUnconfirmed: true });
      expect(await readFile(entryPath, 'utf8')).toBe(before);
      expect(writes.get(3)).toBe('unconfirmed');
      await expect(store.delete('c'.repeat(64))).resolves.toBeUndefined();
    } finally {
      await chmod(directory, 0o700);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('isolates custom store write and delete rejections without failing sibling entries', async () => {
    const writeStore = memoryStore();
    const rejectingWrite: CacheStore = {
      ...writeStore,
      write: async (keyHash, payload) => {
        if (keyHash === KEY_A) throw new Error('store unavailable');
        return writeStore.write(keyHash, payload);
      },
    };
    const writeCtx = contextWith(rejectingWrite);
    writeCtx.staged.push({ kind: 'write', keyHash: KEY_A, trace: trace('rejected'), step: completed(1) });
    writeCtx.staged.push({ kind: 'write', keyHash: KEY_B, trace: trace('healthy'), step: completed(2) });
    const writeResults = await settleStagedTraces(writeCtx, { lastVerifiedStepIndex: 3, implicatesUnconfirmed: true });
    expect(writeResults.get(1)).toBe('not-written');
    expect(writeResults.get(2)).toBe('saved');
    expect(writeStore.entries.has(KEY_A)).toBe(false);
    expect(writeStore.entries.has(KEY_B)).toBe(true);

    const deleteStore = memoryStore();
    const stored = JSON.stringify(buildTraceEntry(trace('replayed flow')));
    deleteStore.entries.set(KEY_B, stored);
    const deleteCtx = contextWith({ ...deleteStore, delete: async () => { throw new Error('store unavailable'); } });
    deleteCtx.staged.push({ kind: 'write', keyHash: KEY_A, trace: trace('confirmed'), step: completed(1) });
    deleteCtx.staged.push({ kind: 'keep', keyHash: KEY_B, step: completed(3), recordedFor: STEP });
    deleteCtx.staged.push({ kind: 'write', keyHash: 'c'.repeat(64), trace: trace('unconfirmed'), step: completed(4) });
    const deleteResults = await settleStagedTraces(deleteCtx, { lastVerifiedStepIndex: 2, implicatesUnconfirmed: true });
    expect(deleteStore.entries.get(KEY_B)).toBe(stored);
    expect([...deleteResults]).toEqual([[1, 'saved'], [3, 'unconfirmed'], [4, 'unconfirmed']]);
    expect(deleteStore.entries.has(KEY_A)).toBe(true);
  });

  it('completes kept provenance when occurrence fields or identityDigest differ, and skips writing when already complete', async () => {
    const legacyStore = memoryStore();
    const { paramsDigest: _params, callIndex: _index, agent: _agent, ...legacy } = STEP;
    const legacyRecorded = { ...trace('replayed flow'), recordedFor: legacy };
    legacyStore.entries.set(KEY_A, JSON.stringify(buildTraceEntry(legacyRecorded)));
    const legacyCtx = contextWith(legacyStore);
    legacyCtx.staged.push({ kind: 'keep', keyHash: KEY_A, step: completed(1), recordedFor: STEP });
    await settleStagedTraces(legacyCtx, { lastVerifiedStepIndex: 2, implicatesUnconfirmed: true });
    expect(readTraceEntry(JSON.parse(legacyStore.entries.get(KEY_A)!))?.payload).toEqual({ ...legacyRecorded, recordedFor: STEP });

    const longStep = { ...STEP, testId: `${STEP.testId}${'x'.repeat(400)} as hunter2` };
    const plainProv = recordedProvenance(longStep, (text) => text);
    const { identityDigest: _missing, ...cutWithoutDigest } = plainProv;
    const secrets = new SecretLedger();
    secrets.register('password', 'hunter2');
    const redactedProv = recordedProvenance(longStep, secrets.redact);

    for (const [storedProv, nextProv] of [
      [cutWithoutDigest, plainProv],
      [plainProv, redactedProv],
      [recordedProvenance({ ...STEP, testId: `${'x'.repeat(290)}hunter2` }, secrets.redact), recordedProvenance({ ...STEP, testId: `${'x'.repeat(290)}hunter2` }, (text) => text)],
    ] as const) {
      const store = memoryStore();
      store.entries.set(KEY_A, JSON.stringify(buildTraceEntry({ ...trace('replayed flow'), recordedFor: storedProv })));
      const ctx = contextWith(store);
      ctx.staged.push({ kind: 'keep', keyHash: KEY_A, step: completed(1), recordedFor: nextProv });
      await settleStagedTraces(ctx, { lastVerifiedStepIndex: 2, implicatesUnconfirmed: true });
      expect(readTraceEntry(JSON.parse(store.entries.get(KEY_A)!))?.payload.recordedFor).toEqual(nextProv);
    }

    const cleanStore = memoryStore();
    const stored = JSON.stringify(buildTraceEntry({ ...trace('replayed flow'), recordedFor: plainProv }));
    cleanStore.entries.set(KEY_A, stored);
    const written: string[] = [];
    const cleanCtx = contextWith({
      ...cleanStore,
      write: async (keyHash, payload) => {
        written.push(keyHash);
        return cleanStore.write(keyHash, payload);
      },
    });
    cleanCtx.staged.push({ kind: 'keep', keyHash: KEY_A, step: completed(1), recordedFor: plainProv });
    const writes = await settleStagedTraces(cleanCtx, { lastVerifiedStepIndex: 2, implicatesUnconfirmed: true });
    expect(written).toEqual([]);
    expect(cleanStore.entries.get(KEY_A)).toBe(stored);
    expect(writes.get(1)).toBe('kept');
  });

  it('writes what was confirmed and leaves every unconfirmed entry as stored when the failure implicates nothing', async () => {
    const KEY_C = 'c'.repeat(64);
    const store = memoryStore();
    const stored = JSON.stringify(buildTraceEntry(trace('recorded flow')));
    store.entries.set(KEY_B, stored);
    store.entries.set(KEY_C, stored);
    const context = contextWith(store);
    context.staged.push({ kind: 'write', keyHash: KEY_A, trace: trace('confirmed'), step: completed(1) });
    context.staged.push({ kind: 'write', keyHash: KEY_B, trace: trace('re-recorded, unconfirmed'), step: completed(3) });
    context.staged.push({ kind: 'keep', keyHash: KEY_C, step: completed(4), recordedFor: STEP });
    const writes = await settleStagedTraces(context, { lastVerifiedStepIndex: 2, implicatesUnconfirmed: false });
    expect(store.entries.has(KEY_A)).toBe(true);
    expect(store.entries.get(KEY_B)).toBe(stored);
    expect(store.entries.get(KEY_C)).toBe(stored);
    expect([...writes]).toEqual([[1, 'saved'], [3, 'unconfirmed'], [4, 'unconfirmed']]);
  });

  it('invalidates later acts when an earlier prompt or parameter changes', () => {
    const payment = (instruction: string, quantity: number) => {
      const context = contextWith(memoryStore());
      const agent = { name: 'buyer', context: undefined };
      context.claimKey('act', instruction, { quantity }, agent);
      context.claimKey('act', 'open cart', undefined, agent);
      return context.claimKey('act', 'pay', undefined, agent).keyHash;
    };
    expect(payment('add mugs', 3)).toBe(payment('add mugs', 3));
    expect(payment('add mugs', 3)).not.toBe(payment('add mugs', 4));
    expect(payment('add mugs', 3)).not.toBe(payment('add books', 3));
  });

  it('claims keys isolated by agent, agent context, occurrence, and params', () => {
    const fresh = () => contextWith(memoryStore());
    const buyer = fresh().claimKey('act', 'approve the order', undefined, { name: 'buyer', context: undefined }).keyHash;
    const admin = fresh().claimKey('act', 'approve the order', undefined, { name: 'admin', context: undefined }).keyHash;
    const monthly = fresh().claimKey('act', 'approve the order', undefined, { name: 'buyer', context: 'Monthly' }).keyHash;
    expect(buyer).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set([buyer, admin, monthly]).size).toBe(3);
    expect(fresh().claimKey('act', 'approve the order', undefined, { name: 'buyer', context: undefined }).keyHash).toBe(buyer);

    const shared = fresh();
    shared.claimKey('act', 'approve the order', undefined, { name: 'admin', context: undefined });
    const following = shared.claimKey('act', 'approve the order', undefined, { name: 'buyer', context: undefined });
    expect(following.step.callIndex).toBe(0);
    expect(following.keyHash).not.toBe(buyer);

    const repeat = shared.claimKey('act', 'approve the order', undefined, { name: 'buyer', context: undefined }).keyHash;
    const withParams = shared.claimKey('act', 'approve the order', { fast: true }, { name: 'buyer', context: undefined }).keyHash;
    expect(repeat).not.toBe(buyer);
    expect(withParams).not.toBe(buyer);
  });
});

describe('recorded provenance', () => {
  it('redacts testId, targetId, and agent before taking the identity digest, so it never depends on secret values', () => {
    const long = `${STEP.testId}${'x'.repeat(400)}`;
    const record = (field: 'testId' | 'targetId' | 'agent', value: string) => {
      const secrets = new SecretLedger();
      secrets.register('password', value);
      return recordedProvenance(
        { ...STEP, testId: long, [field]: field === 'testId' ? `${long} as ${value}` : `staging-${value}` },
        secrets.redact,
      );
    };
    for (const field of ['testId', 'targetId', 'agent'] as const) {
      const first = record(field, 'hunter2');
      const second = record(field, 'swordfish');
      expect(first[field]).not.toContain('hunter2');
      expect((first[field] ?? '').includes('<secret:password>')).toBe(field !== 'testId');
      expect(first.identityDigest).toMatch(/^[a-f0-9]{64}$/u);
      expect(first.identityDigest).toBe(second.identityDigest);
    }
  });

  it('measures the redacted names, so a name a secret expands past the limit gets an identity digest', () => {
    const secrets = new SecretLedger();
    secrets.register('password', 'hunter2');
    const variant = (title: string) => recordedProvenance({ ...STEP, testId: `${'x'.repeat(280)} hunter2 ${title}` }, secrets.redact);
    const [first, second] = [variant('first'), variant('second')];
    expect(first.testId).toBe(second.testId);
    expect(first.testId).toContain('<secret:password>');
    expect(first.testId).not.toContain('hunter2');
    expect(first.identityDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(second.identityDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.identityDigest).not.toBe(second.identityDigest);
  });
});

describe('reading provenance and optional trace fields', () => {
  const stored = (payload: Record<string, unknown>, action?: Record<string, unknown>) => {
    const entry = JSON.parse(JSON.stringify(buildTraceEntry({ ...trace('recorded flow'), recordedFor: STEP })));
    Object.assign(entry.payload, payload);
    if (action !== undefined) entry.payload.actions[0] = action;
    return entry;
  };
  const scroll = { name: 'scroll', summary: 'scroll down', direction: 'down' };
  const tool = { name: 'tool', summary: 'call a tool' };

  it('reads valid optional payload and action fields back', () => {
    expect(readTraceEntry(stored({ truncated: true }))?.payload).toMatchObject({ truncated: true });
    expect(readTraceEntry(stored({}, { ...scroll, times: 2 }))?.payload.actions[0]).toMatchObject({ times: 2 });
    expect(readTraceEntry(stored({}, { ...tool, derived: 'whole-node' }))?.payload.actions[0]).toMatchObject({ derived: 'whole-node' });
  });

  it('refuses entries with malformed provenance, payload, or optional action fields', () => {
    const badProvenance: readonly (readonly [string, unknown])[] = [
      ['paramsDigest', 'not-a-digest'],
      ['identityDigest', 'not-a-digest'],
      ['identityDigest', 42],
      ['callIndex', -1],
      ['callIndex', 1.5],
      ['actor', 42],
    ];
    for (const [field, value] of badProvenance) {
      const entry = stored({});
      entry.payload.recordedFor[field] = value;
      expect(readTraceEntry(entry), `recordedFor.${field}=${JSON.stringify(value)}`).toBeUndefined();
    }

    const badPayload: readonly (readonly [string, unknown])[] = [
      ['truncated', 'yes'],
    ];
    for (const [field, value] of badPayload) {
      expect(readTraceEntry(stored({ [field]: value })), `${field}=${JSON.stringify(value)}`).toBeUndefined();
    }

    const badActions = [
      { ...scroll, times: 1 },
      { ...scroll, times: 2.5 },
      { ...scroll, times: '2' },
      { ...tool, derived: 'unknown' },
      { ...tool, derived: 7 },
    ];
    for (const action of badActions) {
      expect(readTraceEntry(stored({}, action)), JSON.stringify(action)).toBeUndefined();
    }
  });
});
