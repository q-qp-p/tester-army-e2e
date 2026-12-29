import fs, { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES, readRecording } from '@e2e-dev/core/lib/cache/store';
import { buildTraceEntry, type ActionTrace } from '@e2e-dev/core/lib/cache/trace';

const KEY = 'a'.repeat(64);
const FILE = `billing-upgrades-the-plan.${'a'.repeat(16)}.replay.yaml`;

const payload: ActionTrace = {
  actions: [{ name: 'tap', summary: 'tap button "Upgrade"', target: { role: 'button', name: 'Upgrade' } }],
  executor: { name: 'example-agent' },
  recordedFor: { testId: 'tests/billing.e2e.ts::upgrades%20the%20plan', targetId: 'web', instructionDigest: 'd'.repeat(64) },
  summary: 'upgraded the plan',
  startPath: '/settings',
  verify: [{ testId: 'receipt', check: 'exact', expected: 'Paid' }],
};

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeStore(options: { maxBytes?: number; writable?: boolean } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'e2e-trace-cache-'));
  tempDirs.push(directory);
  return {
    directory,
    store: new FileCacheStore({
      directory,
      maxBytes: options.maxBytes ?? MAX_CACHE_WIRE_BYTES,
      writable: options.writable ?? true,
    }),
  };
}

describe('FileCacheStore', () => {
  it('round-trips one entry as a flat YAML file named for its test and key', async () => {
    const { directory, store } = await makeStore();
    const checks = [...payload.verify, { role: 'heading', name: 'Pro', check: 'visible' } as const];
    const written = await store.write(KEY, { ...payload, verify: checks });
    expect(written?.bytes).toBeGreaterThan(0);
    expect(await readdir(directory)).toEqual([FILE]);
    const text = await readFile(path.join(directory, FILE), 'utf8');
    expect(text).toContain('# Edit checks and steps here. Delete this file to record again.\n');
    expect(text).toContain(`

verify:
  - testId: receipt
    check: exact
    expected: Paid

  - role: heading
    name: Pro
    check: visible

steps:
  - name: tap
`);
    expect(text).toContain(`\nmetadata:\n  key: ${KEY}\n`);
    expect(text).not.toMatch(/recordedFor|executor|instructionDigest|keyedBy/u);
    expect(text).not.toMatch(/[{}]/u);
    const read = await store.read(KEY);
    expect(read).toMatchObject({ status: 'hit', entry: { payload: {
      actions: payload.actions, verify: checks, summary: payload.summary, startPath: payload.startPath,
      recordedFor: { testId: 'tests/billing.e2e.ts::upgrades the plan', targetId: 'web' },
    } } });
    expect(read.status === 'hit' && read.edited).toBeUndefined();
  });

  it('writes review-only headers for assertion and gap recordings', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, {
      ...payload, recordedFor: { testId: 'tests/total.ts', targetId: 'web', callDigest: null },
      actions: [], assertionDigest: 'c'.repeat(64),
    });
    const gapKey = 'b'.repeat(64);
    await store.write(gapKey, {
      ...payload, recordedFor: { testId: 'tests/chart.ts', targetId: 'web', callDigest: null },
      actions: [{ name: 'tool', derived: 'pixels', summary: 'read a chart' }], verify: [],
    });
    const files = (await readdir(directory)).toSorted();
    expect(files).toEqual([`chart.${'b'.repeat(16)}.replay.yaml`, `total.${'a'.repeat(16)}.replay.yaml`]);
    for (const file of files) {
      expect(await readFile(path.join(directory, file), 'utf8')).toMatch(/^# Review only\. Delete this file to record again\.\n/u);
    }
  });

  it('finds a recording whose title has letters outside a-z', async () => {
    const { directory, store } = await makeStore();
    const title = encodeURIComponent('Zażółć gęślą jaźń: Straße, Køb æbler');
    await store.write(KEY, { ...payload, recordedFor: { testId: `tests/koszyk.e2e.ts::${title}`, targetId: 'web', instructionDigest: 'd'.repeat(64) } });
    expect(await readdir(directory)).toEqual([`koszyk-zazo-c-gesla-jazn-stra-e-k-b-bler.${'a'.repeat(16)}.replay.yaml`]);
    expect(await store.read(KEY)).toMatchObject({ status: 'hit' });
  });

  it('misses on an absent entry and rejects a malformed key hash', async () => {
    const { store } = await makeStore();
    expect((await store.read(KEY)).status).toBe('miss');
    expect((await store.read('../escape')).status).toBe('invalid');
    expect(await store.write('../escape', payload)).toBeUndefined();
  });

  it('fails closed on unparseable, aliased, oversized, and misnamed recordings', async () => {
    const { directory, store } = await makeStore({ maxBytes: 4_096 });
    await store.write(KEY, payload);
    const recorded = await readFile(path.join(directory, FILE), 'utf8');
    const cases = [
      'steps: [torn',
      recorded.replace('summary: upgraded the plan', 'summary: &summary upgraded the plan\nagain: *summary'),
      recorded.replace('format: ', 'format: !custom '),
      `${recorded}pad: ${'x'.repeat(8_192)}\n`,
      recorded.replace(`key: ${KEY}`, `key: ${'a'.repeat(16)}${'b'.repeat(48)}`),
    ];
    for (const text of cases) {
      await writeFile(path.join(directory, FILE), text, 'utf8');
      expect((await store.read(KEY)).status).toBe('invalid');
    }
  });

  it('ignores a JSON entry an earlier release wrote, so the step records again', async () => {
    const { directory, store } = await makeStore();
    const legacy = path.join(directory, `${KEY}.json`);
    await writeFile(legacy, JSON.stringify({ schemaVersion: 'trace-1', createdAt: '2026-01-01T00:00:00.000Z', payload }), 'utf8');
    expect((await store.read(KEY)).status).toBe('miss');
    await store.write(KEY, payload);
    expect((await readdir(directory)).toSorted()).toEqual([FILE, `${KEY}.json`].toSorted());
  });

  it('replays a hand-edited recording but never overwrites or evicts it', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    const file = path.join(directory, FILE);
    const edited = (await readFile(file, 'utf8')).replace('expected: Paid', 'expected: Confirmed');
    await writeFile(file, edited, 'utf8');

    const read = await store.read(KEY);
    expect(read.status === 'hit' && read.edited).toBe(true);
    expect(await store.write(KEY, { ...payload, summary: 'recorded again' })).toBeUndefined();
    await expect(store.delete(KEY)).rejects.toThrow('kept');
    expect(await readFile(file, 'utf8')).toBe(edited);

    await writeFile(file, 'steps: [torn', 'utf8');
    expect(await store.write(KEY, payload)).toBeUndefined();
    await expect(store.delete(KEY)).rejects.toThrow('kept');
    expect(await readFile(file, 'utf8')).toBe('steps: [torn');
  });

  it('names the field and the broken rule in a hand-edited check without printing its value', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    const file = path.join(directory, FILE);
    const recorded = await readFile(file, 'utf8');
    const check = '  - testId: receipt\n    check: exact\n    expected: Paid\n';
    expect(recorded).toContain(check);
    for (const [edited, reason] of [
      [check.replace('Paid', '654321'), 'verify[0].expected: must be a quoted string'],
      [check.replace('exact', 'exactly'), 'verify[0].check: must be one of visible, hidden'],
      [`${check}    note: "654321"\n`, 'verify[0]: has an unknown field'],
      [check.replace('exact', 'contains'), 'verify: needs a positive check such as exact'],
      [check.repeat(7), 'verify: must be a list of 1 to 6 checks'],
    ] as const) {
      await writeFile(file, recorded.replace(check, edited));
      const read = await store.read(KEY);
      expect(read).toMatchObject({ status: 'invalid', reason: expect.stringContaining(reason), edited: true });
      expect(read.status === 'invalid' ? read.reason : '').not.toContain('654321');
    }
  });

  it('accepts custom store provenance extensions but rejects extra action and target fields', async () => {
    const extended = { ...payload, recordedFor: { ...payload.recordedFor!, customSource: 'sync' } };
    let trace = extended;
    const store = {
      writable: false,
      read: async () => ({ status: 'hit' as const, entry: buildTraceEntry(trace), bytes: 42 }),
      write: async () => undefined,
    };
    expect(await readRecording(store, KEY)).toMatchObject({ status: 'hit', entry: { payload: { verify: payload.verify } } });
    const action = { name: 'tap' as const, summary: 'tap Upgrade', target: { role: 'button', name: 'Upgrade' } };
    const extraAction = { ...action, unexpected: 'this cannot constrain replay' };
    const extraTarget = { ...action, target: { ...action.target, withIn: 'Billing' } };
    for (const invalid of [extraAction, extraTarget]) {
      trace = { ...extended, actions: [invalid] };
      expect(await readRecording(store, KEY)).toMatchObject({ status: 'invalid', reason: expect.stringContaining('steps[0]') });
    }
  });

  it('refuses to replay, overwrite, or evict when a second recording shares the key', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    expect((await store.read(KEY)).status).toBe('hit');
    const other = `another-${FILE}`;
    await fs.copyFile(path.join(directory, FILE), path.join(directory, other));
    expect((await store.read(KEY)).status).toBe('invalid');
    expect((await store.recordings()).map(({ read }) => read.status)).toEqual(['invalid', 'invalid']);
    expect(await store.write(KEY, payload)).toBeUndefined();
    await expect(store.delete(KEY)).rejects.toThrow('none was evicted');
    expect((await readdir(directory)).toSorted()).toEqual([other, FILE]);
  });

  it('replaces a recording in place, and keeps the old one when the replacement fails', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    expect(await store.write(KEY, { ...payload, summary: 'updated' })).toBeDefined();
    expect(await readdir(directory)).toEqual([FILE]);
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    syncBuiltinESMExports();
    try {
      await expect(store.write(KEY, { ...payload, summary: 'updated again' })).rejects.toThrow('busy');
    } finally {
      rename.mockRestore();
      syncBuiltinESMExports();
    }
    expect(await readdir(directory)).toEqual([FILE]);
    expect(await store.read(KEY)).toMatchObject({ status: 'hit', entry: { payload: { summary: 'updated' } } });
  });

  it('rejects an edited target or route whose misspelling would remove a replay constraint', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, { ...payload, endPath: '/billing' });
    const file = path.join(directory, FILE);
    const yaml = await readFile(file, 'utf8');
    for (const changed of [yaml.replace('endPath:', 'endpath:'), yaml.replace('role: button', 'role: button\n      withIn: trial')]) {
      await writeFile(file, changed, 'utf8');
      expect(await store.read(KEY)).toMatchObject({ status: 'invalid' });
      expect(await store.write(KEY, payload)).toBeUndefined();
      expect(await readFile(file, 'utf8')).toBe(changed);
    }
  });

  it('does not count reformatting, comments, or converted line endings as an edit', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    const file = path.join(directory, FILE);
    const reformatted = (await readFile(file, 'utf8'))
      .replace('expected: Paid', 'expected: "Paid" # formatted')
      .replace('startPath: /billing', 'startPath: "/billing"\n')
      .replaceAll('\n', '\r\n') + '\r\n# reviewed\r\n';
    await writeFile(file, reformatted, 'utf8');
    const read = await store.read(KEY);
    expect(read.status === 'hit' && read.edited).toBeUndefined();
    expect(await store.write(KEY, payload)).toBeDefined();
  });

  it('writes no line that ends in whitespace, so a tool that trims them leaves the recording unedited', async () => {
    const { directory, store } = await makeStore();
    const note = 'Dear team, \n\t\nthanks for the long and detailed review ';
    const typed: ActionTrace = {
      ...payload,
      actions: [{ name: 'type', summary: 'type into textbox "Note"', target: { role: 'textbox', name: 'Note' }, value: note }],
    };
    await store.write(KEY, typed, 'Fill in the form with these values: \n- name: Ada\n  ');
    expect(await readFile(path.join(directory, FILE), 'utf8')).not.toMatch(/[ \t]$/mu);
    expect(await store.read(KEY)).toMatchObject({ status: 'hit', entry: { payload: { actions: [{ value: note }] } } });
  });

  it('refuses to write an entry over its byte cap', async () => {
    const { store } = await makeStore({ maxBytes: 64 });
    expect(await store.write(KEY, payload)).toBeUndefined();
    expect((await store.read(KEY)).status).toBe('miss');
  });

  it('never writes when not writable', async () => {
    const { directory, store } = await makeStore({ writable: false });
    expect(await store.write(KEY, payload)).toBeUndefined();
    expect(await readdir(directory)).toEqual([]);
  });

  it('evicts an entry on delete, tolerating absence and read-only mode', async () => {
    const { directory, store } = await makeStore();
    await store.write(KEY, payload);
    await store.delete(KEY);
    expect(await store.read(KEY)).toEqual({ status: 'miss' });
    await store.delete(KEY);
    const readOnly = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false });
    await store.write(KEY, payload);
    await readOnly.delete(KEY);
    expect(await store.read(KEY)).toMatchObject({ status: 'hit' });
  });
});
