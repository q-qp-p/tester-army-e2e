import { describe, expect, it } from 'vitest';
import { describeTarget } from '@e2e-dev/core/lib/agent/actions';
import { TraceRecorder } from '@e2e-dev/core/lib/cache/recorder';
import { buildTraceEntry, MAX_TRACE_INPUT_CHARS } from '@e2e-dev/core/lib/cache/trace';
import { readTraceEntry } from '@e2e-dev/core/lib/cache/trace-read';
import { createRedactor, SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { redacted } from '../helpers/redacted.ts';

const upgradeButton = redacted({
  ref: { id: 'n42', revision: 'r1' },
  role: 'button',
  name: 'Upgrade',
  text: 'Upgrade',
  testId: 'upgrade-cta',
  selector: '[data-testid="upgrade-cta"]',
});

const passwordField = redacted({
  ref: { id: 'n7', revision: 'r1' },
  role: 'textbox',
  name: 'Password',
  inputPurpose: 'password',
  states: { secure: true },
});

function makeRecorder(options: { maxActions?: number; secrets?: ReadonlyMap<string, string> } = {}) {
  const redact = createRedactor(options.secrets ?? new Map());
  return new TraceRecorder({
    redact,
    ...(options.maxActions === undefined ? {} : { maxActions: options.maxActions }),
  });
}

const conclusion = {
  verify: [{ text: 'Saved', check: 'visible' }] as const,
  executor: { name: 'example-agent', version: '1' },
  recordedFor: { testId: 'tests/billing.e2e.ts::upgrade', targetId: 'web', instructionDigest: 'c'.repeat(64) },
  summary: 'done',
};

describe('TraceRecorder', () => {
  it('keeps numbered locator IDs but refuses credentials in results and known secrets in IDs', () => {
    const recorder = makeRecorder({ secrets: new Map([['token', 'secret-locator']]) });
    recorder.record({ name: 'tap', node: upgradeButton });
    const result = { testId: 'step1Item2Status', withinTestId: 'order1Section2', check: 'exact', expected: 'Saved' } as const;
    expect(recorder.finalize({ ...conclusion, verify: [result] })?.verify).toEqual([result]);
    expect(recorder.finalize({ ...conclusion, verify: [{ ...result, expected: 'Xk7q-R2p_Lm9Tz4w' }] })).toBeUndefined();
    expect(recorder.finalize({ ...conclusion, verify: [{ ...result, testId: 'secret-locator' }] })).toBeUndefined();
  });

  it('checks a cleared field through a trailing read-only call without crediting a submit', () => {
    const recorder = makeRecorder();
    const node = redacted({ ref: { id: 'search', revision: 'r1' }, role: 'textbox', name: 'Search' });
    const verify = [{ role: 'textbox', name: 'Search', check: 'value', expected: '' }] as const;
    const lookup = { tool: 'lookup', input: {}, output: 'ok' };
    recorder.record({ name: 'type', node, source: { kind: 'literal', value: '' } });
    recorder.recordToolCall('lookup', lookup);
    const trace = recorder.finalize({ ...conclusion, verify });
    expect(trace && readTraceEntry(buildTraceEntry(trace))?.payload.verify).toEqual(verify);
    recorder.record({ name: 'tap', node: upgradeButton });
    recorder.recordToolCall('lookup', lookup);
    expect(recorder.finalize({ ...conclusion, verify })).toBeUndefined();
  });

  it('omits oversized or blank recordedBy identities', () => {
    for (const recordedBy of [
      { provider: 'x'.repeat(301), model: 'A' },
      { provider: 'test', model: 'x'.repeat(301) },
      { provider: '', model: 'A' },
      { provider: 'test', model: '  ' },
    ]) {
      const recorder = makeRecorder();
      recorder.record({ name: 'tap', node: upgradeButton });
      const trace = recorder.finalize({ ...conclusion, recordedBy });
      expect(trace).toBeDefined();
      expect(trace?.recordedBy).toBeUndefined();
    }
  });

  it('poisons a trace whose target is an unnamed twin no named row tells apart, and keeps one that a row does', () => {
    const icon = redacted({ ref: { id: 'i', revision: 'r1' }, role: 'button' });
    const orphan = makeRecorder();
    orphan.record({ name: 'tap', node: icon, position: { index: 1, of: 2 } });
    expect(orphan.finalize(conclusion)?.truncated).toBe(true);
    const rowed = makeRecorder();
    rowed.record({ name: 'tap', node: icon, within: 'Alpha', position: { index: 0, of: 1 } });
    expect(rowed.finalize(conclusion)?.truncated).toBeUndefined();
  });

  it('requires the entire row identity to survive redaction and fit the descriptor limit', () => {
    const token = 'tok_live_9f8e7d6c5b4a3210';
    const icon = redacted({ ref: { id: 'i', revision: 'r1' }, role: 'button', name: 'Delete' });
    const learned = makeRecorder({ secrets: new Map([['deployToken', token]]) });
    learned.record({ name: 'tap', node: icon, within: `Deploy key ${'x'.repeat(80)} ${token}` });
    const trace = learned.finalize(conclusion);
    expect(trace?.truncated).toBe(true);
    const serialized = JSON.stringify(trace);
    expect(serialized).toContain('<secret:deployToken>');
    expect(serialized).not.toContain(token);

    const known = makeRecorder({ secrets: new Map([['deployToken', token]]) });
    known.record({ name: 'tap', node: icon, within: 'Deploy key <secret:deployToken>' });
    expect(known.finalize(conclusion)?.truncated).toBeUndefined();

    const within = 'Shared group '.repeat(25) + 'Budget';
    const oversized = makeRecorder();
    oversized.record({ name: 'tap', node: icon, within });
    const truncated = oversized.finalize(conclusion)!;
    expect(readTraceEntry(buildTraceEntry(truncated))?.payload.truncated).toBe(true);

    const unique = makeRecorder();
    unique.record({ name: 'tap', node: upgradeButton, within, idScope: {} });
    const recorded = unique.finalize(conclusion);
    expect(recorded?.actions[0]).toMatchObject({ target: { testId: 'upgrade-cta' } });
    expect(recorded?.truncated).toBeUndefined();
    expect(JSON.stringify(recorded?.actions)).not.toContain(within);
  });

  it('records durable descriptors and readable summaries, and returns undefined when nothing committed', () => {
    expect(makeRecorder().finalize(conclusion)).toBeUndefined();
    const recorder = makeRecorder();
    recorder.record({ name: 'navigate', url: '/billing' });
    recorder.record({ name: 'tap', node: upgradeButton });
    recorder.record({ name: 'type', node: upgradeButton, source: { kind: 'literal', value: 'yearly' } });
    const trace = recorder.finalize({ ...conclusion, startPath: '/settings' });
    expect(trace?.actions).toHaveLength(3);
    expect(trace?.actions[1]).toMatchObject({
      name: 'tap',
      target: {
        role: 'button',
        name: 'Upgrade',
        testId: 'upgrade-cta',
        selector: '[data-testid="upgrade-cta"]',
      },
    });
    expect(trace?.actions[0]?.summary).toBe('navigate to "/billing"');
    expect(trace?.actions[1]?.summary).toBe('tap button "Upgrade"');
    expect(trace?.actions[2]?.summary).toBe('type "yearly" into button "Upgrade"');
    expect(trace?.startPath).toBe('/settings');
    expect(recorder.finalize({ ...conclusion, summary: 'Generated aB3!kQ9#xZ2$mN7%' })?.summary).toBe('step passed');
    expect(trace?.truncated).toBeUndefined();
  });

  it('records a secret fill by name only, with page strings redacted', () => {
    const secrets = new Map([['member-password', 'hunter2']]);
    const recorder = makeRecorder({ secrets });
    recorder.record({ name: 'typeSecret', node: passwordField, secret: 'member-password' });
    const redact = createRedactor(secrets);
    recorder.record({ name: 'tap', node: redacted({ ...upgradeButton, name: 'Greeting hunter2' }, redact) });
    const trace = recorder.finalize({ ...conclusion, recordedBy: { provider: 'example', model: 'hunter2' } });
    expect(trace?.recordedBy).toEqual({ provider: 'example', model: '<secret:member-password>' });
    const serialized = JSON.stringify(trace);
    expect(serialized).toContain('<secret:member-password>');
    expect(serialized).toContain('"secret":"member-password"');
    expect(serialized).not.toContain('hunter2');
    expect(trace?.truncated).toBeUndefined();
  });

  it('masks a secret resolved after capture in both the node descriptor and its container key', () => {
    const ledger = new SecretLedger();
    const recorder = new TraceRecorder({ redact: ledger.redact });
    const field = redacted({ ...passwordField, states: {}, name: 'Code token-2718-value' }, ledger.redact);
    ledger.register('token', 'token-2718-value');
    recorder.record({ name: 'typeSecret', node: field, secret: 'token' });
    recorder.record({ name: 'tap', node: upgradeButton, within: 'Row token-2718-value' });
    const serialized = JSON.stringify(recorder.finalize(conclusion));
    expect(serialized).toContain('Code <secret:token>');
    expect(serialized).toContain('Row <secret:token>');
    expect(serialized).not.toContain('token-2718-value');
  });

  it('poisons the trace instead of bending a replay input that carries a secret or exceeds the cap', () => {
    const secrets = new Map([['pw', 'hunter2']]);
    const leaking = makeRecorder({ secrets });
    leaking.record({ name: 'type', node: upgradeButton, source: { kind: 'literal', value: 'say hunter2' } });
    const leaked = leaking.finalize(conclusion);
    expect(leaked?.truncated).toBe(true);
    const serialized = JSON.stringify(leaked);
    expect(serialized).toContain('<secret:pw>');
    expect(serialized).not.toContain('hunter2');

    const oversized = makeRecorder({});
    oversized.record({
      name: 'navigate',
      url: `/callback?token=${'x'.repeat(MAX_TRACE_INPUT_CHARS)}`,
    });
    expect(oversized.finalize(conclusion)?.truncated).toBe(true);
  });

  it('folds consecutive identical scrolls with smallest coverage, and keeps scrolls apart when target flags differ', () => {
    const list = redacted({ ref: { id: 'l1', revision: 'r1' }, role: 'group', name: 'Rows', testId: 'rows', rect: { x: 0, y: 0, width: 390, height: 500 } });
    const spansRecorder = makeRecorder();
    spansRecorder.record({ name: 'scroll', direction: 'down', node: list, spans: 0.6 });
    spansRecorder.record({ name: 'scroll', direction: 'down', node: list, spans: 0.4 });
    expect(spansRecorder.finalize(conclusion)?.actions[0]).toMatchObject({ name: 'scroll', times: 2, spans: 0.4 });

    const mixed = makeRecorder();
    mixed.record({ name: 'scroll', direction: 'down', node: list, spans: 0.6 });
    mixed.record({ name: 'scroll', direction: 'down', node: list });
    const folded = mixed.finalize(conclusion)?.actions[0];
    expect(folded).toMatchObject({ name: 'scroll', times: 2 });
    expect(folded).not.toHaveProperty('spans');

    const flagged = makeRecorder();
    flagged.record({ name: 'scroll', direction: 'down', node: list });
    flagged.record({ name: 'scroll', direction: 'down', node: list, twinsWithoutTestId: true });
    expect(flagged.finalize(conclusion)?.actions.map((action) => (action.name === 'scroll' ? action.target : undefined))).toEqual([
      { role: 'group', name: 'Rows', testId: 'rows' },
      { role: 'group', name: 'Rows', testId: 'rows', twinsWithoutTestId: true },
    ]);

    const earlier = makeRecorder();
    earlier.record({ name: 'scroll', direction: 'down', node: list, position: { index: 0, of: 2 } });
    earlier.record({ name: 'scroll', direction: 'down', node: list, position: { index: 0, of: 2 }, countedOnEarlierLook: true });
    expect(earlier.finalize(conclusion)?.actions).toHaveLength(2);

    const viewportScroll = makeRecorder({ maxActions: 3 });
    for (let i = 0; i < 5; i += 1) viewportScroll.record({ name: 'scroll', direction: 'down' });
    viewportScroll.record({ name: 'scroll', direction: 'up' });
    const trace = viewportScroll.finalize(conclusion)!;
    expect(trace.actions.map((a) => (a.name === 'scroll' ? [a.direction, a.times] : a.name))).toEqual([['down', 5], ['up', undefined]]);
    expect(trace.truncated).toBeUndefined();
    expect(readTraceEntry(JSON.parse(JSON.stringify(buildTraceEntry(trace))))?.payload.actions[0]).toMatchObject({ name: 'scroll', direction: 'down', times: 5 });
  });

  it('records scrollUntil actions and project tool gaps and reads them back', () => {
    const list = redacted({ ref: { id: 'l1', revision: 'r1' }, role: 'group', name: 'Rows', rect: { x: 0, y: 0, width: 390, height: 500 } });
    const recorder = makeRecorder();
    recorder.record({ name: 'scrollUntil', text: 'Row 4322', direction: 'down', node: list, spans: 0.6, screens: 7 });
    recorder.record({ name: 'scrollUntil', text: 'Row 12', direction: 'up', screens: 1 });
    recorder.recordGap('seed_cart');
    const trace = recorder.finalize({ ...conclusion, verify: [{ text: 'coupon from tool', check: 'visible' }] })!;
    expect(trace.verify).toEqual([]);
    expect(trace.actions).toEqual([
      expect.objectContaining({ name: 'scrollUntil', summary: 'scroll down on group "Rows" until "Row 4322" shows (7 screens)', text: 'Row 4322', direction: 'down', spans: 0.6, target: { role: 'group', name: 'Rows' } }),
      { name: 'scrollUntil', summary: 'scroll up until "Row 12" shows (1 screen)', text: 'Row 12', direction: 'up' },
      { name: 'tool', summary: 'tool seed_cart' },
    ]);
    expect(readTraceEntry(JSON.parse(JSON.stringify(buildTraceEntry(trace))))?.payload.actions).toEqual(trace.actions);
  });

  describe('gapFrom', () => {
    const digitBox = redacted({ ref: { id: 'n9', revision: 'r1' }, role: 'textbox', name: 'Digit 1' });
    const navigate = { name: 'navigate', url: 'http://localhost/one-time-code' } as const;
    const gap = { name: 'tool', summary: 'tool type (run-time value)', derived: 'minted-token' };
    const typeDigits = (recorder: TraceRecorder): void => {
      for (const digit of '482913') recorder.record({ name: 'type', node: digitBox, source: { kind: 'literal', value: digit } });
    };

    it('collapses pieces (including an inner tool gap) from index on into one derived gap', () => {
      const recorder = makeRecorder();
      recorder.record(navigate);
      typeDigits(recorder);
      recorder.gapFrom(1, 'minted-token');
      expect(recorder.finalize(conclusion)?.actions).toEqual([expect.objectContaining({ name: 'navigate' }), gap]);

      const inner = makeRecorder();
      inner.record({ name: 'type', node: digitBox, source: { kind: 'literal', value: '4' } });
      inner.recordGap('read_inbox');
      inner.record({ name: 'type', node: digitBox, source: { kind: 'literal', value: '8' } });
      inner.gapFrom(0, 'minted-token');
      expect(inner.finalize(conclusion)?.actions).toEqual([gap]);
    });

    it('is a no-op when an earlier gap already ends the recording or the recording is truncated', () => {
      const afterGap = makeRecorder();
      afterGap.recordGap('seed_cart');
      typeDigits(afterGap);
      afterGap.gapFrom(1, 'minted-token');
      expect(afterGap.finalize(conclusion)?.actions).toEqual([{ name: 'tool', summary: 'tool seed_cart' }]);

      const truncated = makeRecorder({ maxActions: 3 });
      typeDigits(truncated);
      truncated.gapFrom(0, 'minted-token');
      const trace = truncated.finalize(conclusion);
      expect(trace?.truncated).toBe(true);
      expect(trace?.actions.map((action) => action.name)).toEqual(['type', 'type', 'type']);
    });
  });

  it('truncates when actions or a gap exceed maxActions, and ignores actions after a gap without truncating', () => {
    const overActions = makeRecorder({ maxActions: 2 });
    overActions.record({ name: 'tap', node: upgradeButton });
    overActions.record({ name: 'tap', node: upgradeButton });
    overActions.record({ name: 'tap', node: upgradeButton });
    expect(overActions.finalize(conclusion)).toMatchObject({ actions: [expect.any(Object), expect.any(Object)], truncated: true });

    const overGap = makeRecorder({ maxActions: 2 });
    overGap.record({ name: 'tap', node: upgradeButton });
    overGap.record({ name: 'tap', node: upgradeButton });
    overGap.recordGap('read_inbox');
    const gapTruncated = overGap.finalize(conclusion);
    expect(gapTruncated?.actions.map((action) => action.name)).toEqual(['tap', 'tap']);
    expect(gapTruncated?.truncated).toBe(true);

    const icon = redacted({ ref: { id: 'i', revision: 'r1' }, role: 'button' });
    const afterGap = makeRecorder({ maxActions: 2 });
    afterGap.record({ name: 'tap', node: upgradeButton });
    afterGap.recordGap('read_inbox');
    afterGap.record({ name: 'tap', node: upgradeButton });
    afterGap.record({ name: 'tap', node: icon, position: { index: 1, of: 2 } });
    afterGap.record({ name: 'type', node: upgradeButton, source: { kind: 'literal', value: 'x'.repeat(MAX_TRACE_INPUT_CHARS + 1) } });
    const prefix = afterGap.finalize(conclusion);
    expect(prefix?.actions.map((action) => action.name)).toEqual(['tap', 'tool']);
    expect(prefix?.truncated).toBeUndefined();
  });

  it('records every node verb, state, drag, upload, navigation, resize, and tab action and reads them back', () => {
    const doneColumn = redacted({ ref: { id: 'n9', revision: 'r1' }, role: 'region', name: 'Done column' });
    const recorder = makeRecorder();
    recorder.record({ name: 'hover', node: upgradeButton });
    recorder.record({ name: 'doubleTap', node: upgradeButton });
    recorder.record({ name: 'longPress', node: upgradeButton });
    recorder.record({ name: 'secondaryTap', node: upgradeButton });
    recorder.record({ name: 'scrollTo', node: upgradeButton });
    recorder.record({ name: 'check', node: upgradeButton, checked: false });
    recorder.record({ name: 'drag', node: upgradeButton, destination: { node: doneColumn, within: 'Board' } });
    recorder.record({ name: 'upload', node: upgradeButton, paths: ['fixtures/a.txt', 'fixtures/b.txt'] });
    recorder.record({ name: 'back' });
    recorder.record({ name: 'resize', size: { width: 390, height: 844 } });
    recorder.record({ name: 'hoverAt', point: { x: 10, y: 20 }, viewport: { width: 1280, height: 720 } });
    recorder.record({ name: 'switchTab', tab: 0 });
    recorder.record({ name: 'closeTab', tab: 1 });
    const trace = recorder.finalize({ ...conclusion, startPath: '/board' })!;
    expect(trace.truncated).toBeUndefined();
    expect(trace.actions).toMatchObject([
      { name: 'hover' },
      { name: 'doubleTap' },
      { name: 'longPress' },
      { name: 'secondaryTap' },
      { name: 'scrollTo' },
      { name: 'check', checked: false },
      { name: 'drag', destination: { role: 'region', name: 'Done column', within: 'Board' } },
      { name: 'upload', paths: ['fixtures/a.txt', 'fixtures/b.txt'] },
      { name: 'back' },
      { name: 'resize', size: { width: 390, height: 844 } },
      { name: 'hoverAt', point: { x: 10, y: 20 }, viewport: { width: 1280, height: 720 } },
      { name: 'switchTab', tab: 0 },
      { name: 'closeTab', tab: 1 },
    ]);
    expect(readTraceEntry(JSON.parse(JSON.stringify(buildTraceEntry(trace))))?.payload.actions).toEqual(trace.actions);
  });

  it('rejects stored actions with missing or malformed required fields', () => {
    const recorder = makeRecorder();
    recorder.record({ name: 'check', node: upgradeButton, checked: true });
    recorder.record({ name: 'upload', node: upgradeButton, paths: ['fixtures/a.txt'] });
    recorder.record({ name: 'drag', node: upgradeButton, destination: { node: upgradeButton } });
    recorder.record({ name: 'resize', size: { width: 390, height: 844 } });
    recorder.record({ name: 'switchTab', tab: 1 });
    recorder.record({ name: 'closeTab', tab: 1 });
    const entry = JSON.parse(JSON.stringify(buildTraceEntry(recorder.finalize(conclusion)!)));
    const broken = (index: number, patch: (action: Record<string, unknown>) => void) => {
      const copy = JSON.parse(JSON.stringify(entry));
      patch(copy.payload.actions[index]);
      return readTraceEntry(copy);
    };
    expect(broken(0, (action) => { action['checked'] = 'yes'; })).toBeUndefined();
    expect(broken(1, (action) => { action['paths'] = []; })).toBeUndefined();
    expect(broken(1, (action) => { action['paths'] = ['']; })).toBeUndefined();
    expect(broken(2, (action) => { delete action['destination']; })).toBeUndefined();
    expect(broken(3, (action) => { delete action['size']; })).toBeUndefined();
    expect(broken(3, (action) => { action['size'] = { width: 390.5, height: 844 }; })).toBeUndefined();
    expect(broken(4, (action) => { delete action['tab']; })).toBeUndefined();
    expect(broken(5, (action) => { action['tab'] = -1; })).toBeUndefined();
    expect(broken(4, (action) => { action['tab'] = 1.5; })).toBeUndefined();
    expect(broken(0, (action) => { action['name'] = 'fly'; })).toBeUndefined();
  });
});

describe('describeTarget', () => {
  it('drops text duplicating the name, never records values, and returns undefined for empty nodes', () => {
    expect(describeTarget(upgradeButton)?.text).toBeUndefined();
    const described = describeTarget({ ...passwordField, value: 's3cr3t' });
    expect(described).toEqual({ role: 'textbox', name: 'Password', inputPurpose: 'password' });
    expect(JSON.stringify(described)).not.toContain('s3cr3t');
    expect(describeTarget(redacted({ ref: { id: 'n1', revision: 'r1' } }))).toBeUndefined();
  });
});

describe('TraceRecorder: bare-point actions', () => {
  const viewport = { width: 1280, height: 720 };
  const map = redacted({ ref: { id: 'm1', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 100, y: 200, width: 400, height: 200 } });
  const board = redacted({ ref: { id: 'b1', revision: 'r1' }, role: 'img', name: 'Board', rect: { x: 100, y: 200, width: 400, height: 200 } });

  it('records tapAt relative to a relocatable container, and viewport-only for anonymous containers or bare points', () => {
    const merged = redacted({ ref: { id: 'g1', revision: 'r1' }, role: 'group', rect: { x: 0, y: 0, width: 1280, height: 720 } });
    const recorder = makeRecorder();
    recorder.record({ name: 'tapAt', point: { x: 400, y: 260 }, viewport, under: map });
    recorder.record({ name: 'tapAt', point: { x: 400, y: 260 }, viewport, under: merged });
    recorder.record({ name: 'tapAt', point: { x: 300, y: 60 }, viewport });
    const trace = recorder.finalize({ ...conclusion, startPath: '/canvas' })!;
    expect(trace.truncated).toBeUndefined();
    expect(trace.actions).toEqual([
      { name: 'tapAt', summary: 'tap the point (400, 260) on img "Map"', point: { x: 400, y: 260 }, viewport, within: { target: { role: 'img', name: 'Map' }, fx: 0.75, fy: 0.3 } },
      { name: 'tapAt', summary: 'tap the point (400, 260) on group', point: { x: 400, y: 260 }, viewport },
      { name: 'tapAt', summary: 'tap the point (300, 60)', point: { x: 300, y: 60 }, viewport },
    ]);
    expect(readTraceEntry(JSON.parse(JSON.stringify(buildTraceEntry(trace))))?.payload.actions).toEqual(trace.actions);
  });

  it('records dragAt with relative boxes, placement metadata, or bare ends, and swipeAt with start-only box placement', () => {
    const recorder = makeRecorder();
    recorder.record({ name: 'dragAt', from: { point: { x: 200, y: 250 }, under: board, within: 'Sprint 1', position: { index: 0, of: 2 } }, to: { point: { x: 400, y: 350 }, under: board, within: 'Sprint 2' }, viewport });
    recorder.record({ name: 'dragAt', from: { point: { x: 200, y: 250 }, under: board }, to: { point: { x: 700, y: 600 } }, viewport });
    recorder.record({ name: 'swipeAt', from: { point: { x: 400, y: 250 }, under: board }, to: { point: { x: 200, y: 250 }, under: board }, viewport });
    const trace = recorder.finalize({ ...conclusion, startPath: '/canvas' })!;
    expect(trace.truncated).toBeUndefined();
    expect(trace.actions).toEqual([
      {
        name: 'dragAt',
        summary: 'drag from the point (200, 250) on img "Board" in "Sprint 1" (1 of 2) to the point (400, 350) on img "Board" in "Sprint 2"',
        from: { point: { x: 200, y: 250 }, within: { target: { role: 'img', name: 'Board', within: 'Sprint 1', position: { index: 0, of: 2 } }, fx: 0.25, fy: 0.25 } },
        to: { point: { x: 400, y: 350 }, within: { target: { role: 'img', name: 'Board', within: 'Sprint 2' }, fx: 0.75, fy: 0.75 } },
        viewport,
      },
      {
        name: 'dragAt',
        summary: 'drag from the point (200, 250) on img "Board" to the point (700, 600)',
        from: { point: { x: 200, y: 250 }, within: { target: { role: 'img', name: 'Board' }, fx: 0.25, fy: 0.25 } },
        to: { point: { x: 700, y: 600 } },
        viewport,
      },
      {
        name: 'swipeAt',
        summary: 'swipe from the point (400, 250) on img "Board" to the point (200, 250) on img "Board"',
        from: { point: { x: 400, y: 250 }, within: { target: { role: 'img', name: 'Board' }, fx: 0.75, fy: 0.25 } },
        to: { point: { x: 200, y: 250 } },
        viewport,
      },
    ]);
    expect(readTraceEntry(JSON.parse(JSON.stringify(buildTraceEntry(trace))))?.payload.actions).toEqual(trace.actions);
  });

  it('rejects stored bare-point taps and drags whose point, viewport, or fraction is malformed', () => {
    const recorder = makeRecorder();
    recorder.record({ name: 'tapAt', point: { x: 300, y: 60 }, viewport });
    recorder.record({ name: 'dragAt', from: { point: { x: 200, y: 250 } }, to: { point: { x: 700, y: 600 } }, viewport });
    const entry = JSON.parse(JSON.stringify(buildTraceEntry(recorder.finalize({ ...conclusion, startPath: '/canvas' })!)));
    const broken = (index: number, patch: (action: Record<string, unknown>) => void) => {
      const copy = JSON.parse(JSON.stringify(entry));
      patch(copy.payload.actions[index]);
      return readTraceEntry(copy);
    };
    expect(broken(0, (action) => { action['viewport'] = { width: 0, height: 720 }; })).toBeUndefined();
    expect(broken(0, (action) => { action['within'] = { target: { role: 'img' }, fx: 1.5, fy: 0 }; })).toBeUndefined();
    expect(broken(0, (action) => { action['point'] = { x: 'left', y: 60 }; })).toBeUndefined();
    expect(broken(1, (action) => { delete action['to']; })).toBeUndefined();
    expect(broken(1, (action) => { action['viewport'] = { width: 1280, height: -1 }; })).toBeUndefined();
    expect(broken(1, (action) => { action['from'] = { x: 200, y: 250 }; })).toBeUndefined();
    expect(broken(1, (action) => { action['to'] = { point: { x: 700, y: 600 }, within: { target: { role: 'img' }, fx: 0, fy: 2 } }; })).toBeUndefined();
  });
});
