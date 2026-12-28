import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import type { EngineCall } from '@e2e-dev/core/engine';
import { decodePng, encodePng } from '../helpers/png.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { cleanup, harness, openHandle, operation, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, named, observed, sleep, toggling, walk } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('perform', () => {
  it('maps every supported action onto one agent-device command', async () => {
    const h = harness();
    const airplane = toggling(SETTINGS_NODES, { '@e6': [6] });
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() }));
    h.fake.respond('interactions.press', airplane.press);
    await openHandle(h);
    const op = operation();
    const { root } = await h.handle.observe!({}, op);
    const [about, toggle, search, scroller, back] = ['About', 'Airplane Mode', 'Search', 'Scroller', 'Back'].map((name) =>
      named(root, name),
    );
    const before = h.fake.calls.length;
    await h.handle.perform!(about!.ref, { kind: 'tap' }, op);
    await h.handle.perform!(about!.ref, { kind: 'doubleTap' }, op);
    await h.handle.perform!(about!.ref, { kind: 'multiTap', count: 3 }, op);
    await h.handle.perform!(about!.ref, { kind: 'longPress', durationMs: 900 }, op);
    await h.handle.perform!(about!.ref, { kind: 'longPress' }, op);
    await h.handle.perform!(search!.ref, { kind: 'focus' }, op);
    await h.handle.perform!(about!.ref, { kind: 'hover' }, op);
    await h.handle.perform!(search!.ref, { kind: 'fill', value: 'blue', sensitive: false }, op);
    await h.handle.perform!(search!.ref, { kind: 'clear' }, op);
    await h.handle.perform!(toggle!.ref, { kind: 'uncheck' }, op);
    await h.handle.perform!(toggle!.ref, { kind: 'check' }, op);
    await h.handle.perform!(search!.ref, { kind: 'press', key: 'Enter' }, op);
    await h.handle.perform!(search!.ref, { kind: 'press', key: 'a' }, op);
    await h.handle.perform!(search!.ref, { kind: 'press', key: 'Space' }, op);
    await h.handle.perform!(scroller!.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, op);
    await h.handle.perform!(root.ref, { kind: 'swipe', direction: 'up', distance: 0.65, durationMs: 150 }, op);
    await h.handle.perform!(about!.ref, { kind: 'dragTo', target: back!.ref }, op);
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.press', { ref: '@e4', settle: true, settleQuietMs: 150 }],
      ['interactions.press', { ref: '@e4', count: 2, settle: true, settleQuietMs: 150 }],
      ['interactions.press', { ref: '@e4', count: 3, settle: true, settleQuietMs: 150 }],
      ['interactions.longPress', { ref: '@e4', settle: true, settleQuietMs: 150, durationMs: 900 }],
      ['interactions.longPress', { ref: '@e4', settle: true, settleQuietMs: 150, durationMs: 1000 }],
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['interactions.hover', { ref: '@e4' }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.fill', { ref: '@e7', text: 'blue', settle: true, settleQuietMs: 150 }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.fill', { ref: '@e7', text: '', settle: true, settleQuietMs: 150 }],
      ['interactions.press', { ref: '@e6', settle: true, settleQuietMs: 150 }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['command.keyboard', { action: 'status' }],
      ['command.keyboard', { action: 'enter' }],
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['interactions.type', { text: 'a' }],
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['interactions.type', { text: ' ' }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.pan', { x: 195, y: 620, dx: 0, dy: -200, durationMs: 400, settle: true, settleQuietMs: 150 }],
      ['capture.snapshot', { interactiveOnly: false }],
      ['interactions.pan', { x: 195, y: 211, dx: 0, dy: 548.6, durationMs: 150, settle: true, settleQuietMs: 150 }],
      ['interactions.drag', { source: '@e4', destination: '@e3' }],
    ]);
    const presses = h.fake.calls.filter((call) => call.method === 'interactions.press');
    expect(presses).not.toHaveLength(0);
    expect(presses.every((call) => call.signal instanceof AbortSignal)).toBe(true);
  });

  it('refuses a multiTap above agent-device\'s 200 presses before any wait or device call, and sends 200', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(about.ref, { kind: 'multiTap', count: 201 }, { ...operation(), origin: 'test' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('at most 200'),
    });
    expect(h.fake.calls.slice(before)).toEqual([]);
    await h.handle.perform!(about.ref, { kind: 'multiTap', count: 200 }, operation());
    expect(h.fake.calls.slice(before).filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([
      { ref: '@e4', count: 200, settle: true, settleQuietMs: 150 },
    ]);
  });

  it.each(['Enter', 'a'])('sends %s to a focused field without tapping it first', async (key) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      keyboard: { kind: 'visible', frame: { x: 0, y: 550, width: 390, height: 294 } },
      nodes: SETTINGS_NODES.map((node) => (node.label === 'Search' ? { ...node, focused: true } : node)),
    }));
    await openHandle(h);
    const search = await observed(h, 'Search');
    const before = h.fake.calls.length;
    await h.handle.perform!(search.ref, { kind: 'press', key }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.type']);
  });

  it('presses Backspace on a field as the delete key agent-device types for \\b, tapping an unfocused field first', async () => {
    const h = harness();
    await openHandle(h);
    const search = await observed(h, 'Search');
    const before = h.fake.calls.length;
    await h.handle.perform!(search.ref, { kind: 'press', key: 'Backspace' }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.press', { ref: '@e7', settle: true, settleQuietMs: 150 }],
      ['interactions.type', { text: '\b' }],
    ]);
  });

  it('refuses Backspace on a control that is not a text field, so it cannot delete from the field that kept focus', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Search', value: 'abc', focused: true },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'Button', label: 'Done' },
      ],
    }));
    await openHandle(h);
    const done = await observed(h, 'Done');
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(done.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('only press Backspace on an enabled, editable field'),
    });
    expect(h.fake.calls.slice(before).map((call) => call.method)).not.toContain('interactions.type');
  });

  it.each([
    ['a disabled textbox', { type: 'TextField', enabled: false }],
    ['a read-only textbox', { type: 'android.widget.EditText', editable: false }],
  ] as const)('refuses Backspace on %s, which a tap cannot focus', async (name, field) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Search', value: 'abc', focused: true },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, label: 'Code', value: '42', ...field },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(code.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining(`is ${name}`),
    });
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([]);
  });

  it.each([
    ['a searchbox', { type: 'searchbox', editable: true }],
    ['an editable combobox', { type: 'android.widget.Spinner', editable: true }],
  ] as const)('taps %s before Backspace, as it does a textbox', async (_name, field) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, label: 'Find', value: 'abc', ...field },
      ],
    }));
    await openHandle(h);
    const find = await observed(h, 'Find');
    const before = h.fake.calls.length;
    await h.handle.perform!(find.ref, { kind: 'press', key: 'Backspace' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'interactions.type']);
  });

  it.each([
    ['filled', { value: 'Grace' }, []],
    ['empty, over its placeholder', {}, [{ ref: 'e3', index: 2, parentIndex: 1, depth: 2, type: 'StaticText', label: 'Ada Lovelace' }]],
  ] as const)('taps an unclassified iOS element that fill takes, %s, before Enter, and refuses Backspace on it', async (_name, field, inside) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'Other', label: 'Account', ...field },
        ...inside,
      ],
    }));
    await openHandle(h);
    const account = await observed(h, 'Account');
    let before = h.fake.calls.length;
    await h.handle.perform!(account.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.press', { ref: '@e2', settle: true, settleQuietMs: 150 }],
      ['command.keyboard', { action: 'status' }],
      ['command.keyboard', { action: 'enter' }],
    ]);
    before = h.fake.calls.length;
    await expect(h.handle.perform!(account.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('use fill() or clear()'),
    });
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([]);
  });

  it('presses Enter on a picker combobox where focus already is, without tapping it open', async () => {
    const h = harness({ platform: 'android' });
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.Spinner', label: 'Country', value: 'Poland' },
      ],
    }));
    await openHandle(h);
    const country = await observed(h, 'Country');
    const before = h.fake.calls.length;
    await h.handle.perform!(country.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['command.keyboard']);
  });

  it.each([
    ['Android', { type: 'android.widget.EditText', enabled: false }],
    ['unclassified iOS', { type: 'Other', value: 'Grace', enabled: false }],
  ] as const)('refuses a character, Space, and Enter on a disabled %s field without focus, so none reaches the field that kept focus', async (_platform, field) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Search', value: 'abc', focused: true },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, label: 'Code', value: '42', ...field },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    for (const key of ['a', 'Enter', 'Space']) {
      await expect(h.handle.perform!(code.ref, { kind: 'press', key }, operation())).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining(', which a tap does not focus'),
      });
    }
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual([]);
  });

  it('sends Enter on a disabled button to the focused field, as before, since it is no field', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      keyboard: { kind: 'visible', frame: { x: 0, y: 550, width: 390, height: 294 } },
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Search', value: 'abc', focused: true },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'Button', label: 'Done', enabled: false },
      ],
    }));
    await openHandle(h);
    const done = await observed(h, 'Done');
    const before = h.fake.calls.length;
    await h.handle.perform!(done.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.type']);
  });

  it('taps a read-only Android field before Enter, since the tap may focus it', async () => {
    const h = harness({ platform: 'android' });
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Code', value: '42', editable: false },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    await h.handle.perform!(code.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.press', 'command.keyboard']);
  });

  it('sends Enter to a disabled field that already holds focus, as before', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      keyboard: { kind: 'visible', frame: { x: 0, y: 550, width: 390, height: 294 } },
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'TextField', label: 'Code', value: '42', enabled: false, focused: true },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    await h.handle.perform!(code.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.calls.slice(before).map((call) => call.method)).toEqual(['interactions.type']);
  });

  it.each([
    ['Enter', [['command.keyboard', { action: 'status' }], ['command.keyboard', { action: 'enter' }]]],
    ['Backspace', [['interactions.type', { text: '\b' }]]],
    ['Space', [['interactions.type', { text: ' ' }]]],
    ['a', [['interactions.type', { text: 'a' }]]],
  ] as const)('presses %s on the focused field', async (key, expected) => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await h.handle.keyboard!.press({ key: key }, operation());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual(expected);
  });

  it('refuses keys without a soft-keyboard equivalent on the focused field before any device call', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    for (const key of ['ArrowLeft', 'Shift+Backspace']) {
      await expect(h.handle.keyboard!.press({ key }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(h.fake.calls).toHaveLength(before);
  });

  it.each(['e2', ''])('presses the innermost control even when the row ref is %j', async (rowRef) => {
    const h = harness();
    const switches = toggling(
      [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: rowRef, index: 1, parentIndex: 0, depth: 1, type: 'Switch', label: 'Haptic Feedback', value: '1' },
        { ref: 'e3', index: 2, parentIndex: 1, depth: 2, type: 'Button', label: 'Haptic Feedback' },
        { ref: 'e4', index: 3, parentIndex: 1, depth: 2, type: 'Switch', value: '1' },
        { ref: 'e5', index: 4, parentIndex: 0, depth: 1, type: 'Switch', label: 'Sound', value: '0' },
      ],
      { '@e4': [1, 3], '@e5': [4] },
    );
    h.fake.respond('capture.snapshot', () => ({ nodes: switches.nodes() }));
    h.fake.respond('interactions.press', switches.press);
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const haptic = named(root, 'Haptic Feedback');
    const sound = named(root, 'Sound');
    const before = h.fake.calls.length;
    await h.handle.perform!(haptic.ref, { kind: 'uncheck' }, operation());
    await h.handle.perform!(haptic.ref, { kind: 'tap' }, operation());
    await h.handle.perform!(sound.ref, { kind: 'check' }, operation());
    await h.handle.perform!(haptic.ref, { kind: 'check' }, operation());
    const [located] = await h.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'switch', exact: true }, name: { kind: 'string', value: 'Haptic Feedback', exact: true } } }, operation());
    await h.handle.perform!(located!.ref, { kind: 'uncheck' }, operation());
    expect(h.fake.calls.slice(before).filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([
      { ref: '@e4', settle: true, settleQuietMs: 150 },
      { ref: '@e4', settle: true, settleQuietMs: 150 },
      { ref: '@e5', settle: true, settleQuietMs: 150 },
      { ref: '@e4', settle: true, settleQuietMs: 150 },
    ]);
  });

  it.each([
    { nested: 'an unnamed button', inner: {}, names: ['Sort', 'Export', undefined], pressed: '@e6' },
    { nested: 'a named button', inner: { label: 'Clear' }, names: ['Sort', 'Export', 'Clear', undefined], pressed: '@e4' },
    { nested: 'a button with an identifier', inner: { identifier: 'clear' }, names: ['Sort', 'Export', undefined, undefined], pressed: '@e4' },
    { nested: 'an unnamed button without a ref', inner: { ref: '' }, names: ['Sort', 'Export', undefined], pressed: '@e4' },
  ])('taps the second SwiftUI menu on a screen, with $nested inside', async ({ inner, names, pressed }) => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'PopUpButton', label: 'Sort', rect: { x: 16, y: 45, width: 370, height: 52 } },
        { ref: 'e3', index: 2, parentIndex: 1, depth: 2, type: 'Button', rect: { x: 32, y: 61, width: 32, height: 20 } },
        { ref: 'e4', index: 3, parentIndex: 0, depth: 1, type: 'PopUpButton', label: 'Export', rect: { x: 16, y: 97, width: 370, height: 52 } },
        { ref: 'e5', index: 4, parentIndex: 3, depth: 2, type: 'Image', rect: { x: 340, y: 113, width: 20, height: 20 } },
        { ref: 'e6', index: 5, parentIndex: 3, depth: 2, type: 'Button', rect: { x: 32, y: 113, width: 47, height: 20 }, ...inner },
        { ref: 'e7', index: 6, parentIndex: 0, depth: 1, type: 'Button', rect: { x: 16, y: 200, width: 40, height: 40 } },
      ],
    }));
    await openHandle(h);
    const button = { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } as const;
    const buttons = await h.handle.locate!({ kind: 'query', query: button }, operation());
    expect(buttons.map((node) => node.name)).toEqual(names);
    await h.handle.perform!(buttons[1]!.ref, { kind: 'tap' }, operation());
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toMatchObject([{ ref: pressed }]);
  });

  it('refuses to uncheck a checked radio without pressing it, and checks it as any toggle', async () => {
    const h = harness();
    let medium = 'unchecked';
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'Application' },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'Other', label: 'Small', value: 'radio button, checked', rect: { x: 0, y: 100, width: 100, height: 44 } },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'Other', label: 'Medium', value: `radio button, ${medium}`, rect: { x: 100, y: 100, width: 100, height: 44 } },
      ],
    }));
    h.fake.respond('interactions.press', () => {
      medium = 'checked';
    });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    await expect(h.handle.perform!(named(root, 'Small').ref, { kind: 'uncheck' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
      message: expect.stringContaining('uncheck cannot clear a radio button'),
    });
    expect(h.fake.methods()).not.toContain('interactions.press');
    await h.handle.perform!(named(root, 'Medium').ref, { kind: 'uncheck' }, operation());
    expect(h.fake.methods()).not.toContain('interactions.press');
    await h.handle.perform!(named(root, 'Medium').ref, { kind: 'check' }, operation());
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([
      { ref: '@e3', settle: true, settleQuietMs: 150 },
    ]);
  });

  it('fails a check whose press the toggle ignores once the budget ends, without pressing again', async () => {
    const h = harness();
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    const short: EngineCall = { ...operation(), timeoutMs: 400 };
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, short)).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
      message: expect.stringContaining('its checked state did not change'),
    });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot').length).toBeGreaterThan(2);
  });

  it('stops reading a toggle once another read as long as the last no longer fits, failing it as unchanged', async () => {
    const h = harness();
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 150)));
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 600 })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('its checked state did not change'),
    });
  });

  it('reads once more in the last stretch of the budget, so a toggle that flips late still counts as checked', async () => {
    autoAdvanceTimers();
    const h = harness();
    const airplane = toggling(SETTINGS_NODES, { '@e6': [6] });
    let pressed = false;
    h.fake.respond('capture.snapshot', () => {
      if (!pressed) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      return new Promise((resolve) => setTimeout(() => resolve({ ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() }), 40));
    });
    h.fake.respond('interactions.press', () => {
      pressed = true;
      setTimeout(() => airplane.press({ ref: '@e6' }), 225);
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 300 })).resolves.toBeUndefined();
  });

  it('checks from a test without settling the tap, then reads the toggle back', async () => {
    const h = harness({ transition: 0 });
    const airplane = toggling(SETTINGS_NODES, { '@e6': [6] });
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() }));
    h.fake.respond('interactions.press', airplane.press);
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    const before = h.fake.calls.length;
    await h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), origin: 'test' });
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.press', { ref: '@e6' }],
      ['capture.snapshot', { interactiveOnly: false }],
    ]);
  });

  it('counts a check that fails as unchanged as an action, so the next control waits out the transition from its tap', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 5_000 });
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 300 })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } },
      ],
    }));
    const startedAt = Date.now();
    const submit = await observed(h, 'Submit');
    await h.handle.perform!(submit.ref, { kind: 'tap' }, { ...operation(), origin: 'test' });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4_000);
  });

  it('does not read a truncated capture without the toggle as the control being replaced', async () => {
    const withoutAirplane = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const h = harness();
    const airplane = toggling(SETTINGS_NODES, { '@e6': [6] });
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (!pressed) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      reads += 1;
      return reads === 1 ? { ...SETTINGS_SNAPSHOT, nodes: withoutAirplane, truncated: true } : { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES };
    });
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    const performed = h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 });
    await expect(performed).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(reads).toBeGreaterThan(1);
  });

  it('counts a toggle gone at any read after the press as done, since nothing can confirm it', async () => {
    const withoutAirplane = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    for (const readsBeforeGone of [0, 1]) {
      const h = harness();
      let pressed = false;
      let reads = 0;
      h.fake.respond('capture.snapshot', () => {
        if (!pressed) return SETTINGS_SNAPSHOT;
        reads += 1;
        return { ...SETTINGS_SNAPSHOT, nodes: reads > readsBeforeGone ? withoutAirplane : SETTINGS_NODES };
      });
      h.fake.respond('interactions.press', () => {
        pressed = true;
      });
      await openHandle(h);
      const toggle = await observed(h, 'Airplane Mode');
      const performed = h.handle.perform!(toggle.ref, { kind: 'check' }, operation());
      await expect(performed).resolves.toBeUndefined();
    }
  });

  it('follows the toggle that was tapped, not a sibling that still carries the old label', async () => {
    const h = harness();
    const rows = (first: boolean) => [
      ...SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode'),
      { ref: '@e6', index: 6, parentIndex: 0, depth: 1, type: 'switch', label: first ? 'On' : 'Off', value: first ? '1' : '0', rect: { x: 0, y: 170, width: 390, height: 44 } },
      { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'switch', label: 'Off', value: '0', rect: { x: 0, y: 700, width: 390, height: 44 } },
    ];
    let pressed = false;
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: rows(pressed) }));
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const first = [...walk(root)].find((node) => node.role === 'switch')!;
    await expect(h.handle.perform!(first.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('follows a toggle that reads the new label while another toggle already shows it', async () => {
    const h = harness();
    const row = (ref: string, index: number, label: string, y: number) => ({
      ref, index, parentIndex: 0, depth: 1, type: 'switch', label, value: label === 'On' ? '1' : '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    let pressed = false;
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...base, row('@e6', 6, pressed ? 'On' : 'Off', 170), row('@e7', 7, 'On', 400), row('@e8', 8, 'Off', 700)],
    }));
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const first = [...walk(root)].find((node) => node.role === 'switch')!;
    await expect(h.handle.perform!(first.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
  });

  it('does not read a sibling that moved into the tapped switch\'s bounds as the control', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (ref: string, index: number, label: string, y: number, on: boolean) => ({
      ref, index, parentIndex: 0, depth: 1, type: 'switch', label, value: on ? '1' : '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const layouts = {
      removed: [row('@e7', 7, 'Bluetooth', 170, false), row('@e8', 8, 'Cellular', 214, false)],
      reordered: [row('@e7', 7, 'Bluetooth', 170, false), row('@e6', 6, 'Wi-Fi', 214, true)],
    };
    for (const [name, after] of Object.entries(layouts)) {
      const h = harness();
      let pressed = false;
      const first = [row('@e6', 6, 'Wi-Fi', 170, false), row('@e7', 7, 'Bluetooth', 214, false), row('@e8', 8, 'Cellular', 258, false)];
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...base, ...(pressed ? after : first)] }));
      h.fake.respond('interactions.press', () => {
        pressed = true;
      });
      await openHandle(h);
      const toggle = await observed(h, 'Wi-Fi');
      await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 }), name).resolves.toBeUndefined();
    }
  });

  it('reports an unchanged toggle when the deadline cuts off a later read', async () => {
    const h = harness({ transition: 0 });
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (!pressed) return SETTINGS_SNAPSHOT;
      if (++reads === 1) return SETTINGS_SNAPSHOT;
      return new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 500));
    });
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), origin: 'test', timeoutMs: 400 })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('its checked state did not change'),
      cause: expect.objectContaining({ code: 'ACTION_MAY_HAVE_COMMITTED' }),
    });
  });

  it('passes a tapped switch the tap removed while another one with its name stays', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (ref: string, index: number, y: number) => ({
      ref, index, parentIndex: 0, depth: 1, type: 'switch', label: 'Complete', value: '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const h = harness({ transition: 0 });
    let pressed = false;
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...base, row('@e6', 6, 170), ...(pressed ? [] : [row('@e7', 7, 214)])],
    }));
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const second = [...walk(root)].filter((node) => node.role === 'switch')[1]!;
    await expect(h.handle.perform!(second.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
  });

  it('fails a switch that ignores the tap after a lookalike left during the transition before it', async () => {
    autoAdvanceTimers();
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (ref: string, index: number, y: number) => ({
      ref, index, parentIndex: 0, depth: 1, type: 'switch', label: 'Complete', value: '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const h = harness({ transition: 500 });
    let collapsed = false;
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...base, row('@e6', 6, 170), ...(collapsed ? [] : [row('@e7', 7, 214)])],
    }));
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const first = [...walk(root)].find((node) => node.role === 'switch')!;
    collapsed = true;
    await expect(h.handle.perform!(first.ref, { kind: 'check' }, { ...operation(), origin: 'test', timeoutMs: 1_500 })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('its checked state did not change'),
    });
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([{ ref: '@e6' }]);
  });

  it('follows a toggle with a test id whose label and bounds change with its state', async () => {
    const h = harness({ transition: 0 });
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (pressed) reads += 1;
      return {
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) =>
        node.label === 'Airplane Mode'
          ? { ...node, identifier: 'airplane', ...(pressed && reads > 1 ? { label: 'On', value: '1', rect: { x: 0, y: 100, width: 80, height: 44 } } : {}) }
          : node,
      ),
      };
    });
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
    expect(reads).toBeGreaterThan(1);
  });

  it('passes when the first of two same-named rows is removed and the second moves up into its bounds', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (ref: string, index: number, y: number, extra: object = {}) => ({
      ref, index, parentIndex: 0, depth: 1, type: 'switch', label: 'Done', value: '0', rect: { x: 0, y, width: 390, height: 44 }, ...extra,
    });
    for (const extra of [{}, { identifier: 'done-row' }]) {
      const h = harness({ transition: 0 });
      let pressed = false;
      h.fake.respond('capture.snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [...base, ...(pressed ? [row('@e7', 7, 170, extra)] : [row('@e6', 6, 170, extra), row('@e7', 7, 214, extra)])],
      }));
      h.fake.respond('interactions.press', () => {
        pressed = true;
      });
      await openHandle(h);
      const { root } = await h.handle.observe!({}, operation());
      const first = [...walk(root)].find((node) => node.role === 'switch')!;
      await expect(h.handle.perform!(first.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
    }
  });

  it('passes when same-named rows reorder or a list refills, since lookalikes confirm nothing', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (ref: string, index: number, y: number, on = false) => ({
      ref, index, parentIndex: 0, depth: 1, type: 'switch', label: 'Done', value: on ? '1' : '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const layouts = {
      reordered: [row('@e6', 6, 170), row('@e7', 7, 214, true)],
      refilled: [row('@e6', 6, 170), row('@e7', 7, 214), row('@e8', 8, 258)],
    };
    for (const [name, after] of Object.entries(layouts)) {
      const h = harness({ transition: 0 });
      let pressed = false;
      h.fake.respond('capture.snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [...base, ...(pressed ? after : [row('@e6', 6, 170), row('@e7', 7, 214), row('@e8', 8, 258)])],
      }));
      h.fake.respond('interactions.press', () => {
        pressed = true;
      });
      await openHandle(h);
      const { root } = await h.handle.observe!({}, operation());
      const first = [...walk(root)].find((node) => node.role === 'switch')!;
      await expect(h.handle.perform!(first.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 }), name).resolves.toBeUndefined();
    }
  });

  it('passes a test id that turns up twice after the tap, since the first copy may be another row', async () => {
    const h = harness({ transition: 0 });
    let pressed = false;
    h.fake.respond('capture.snapshot', () => {
      const nodes = SETTINGS_NODES.map((node) => (node.label === 'Airplane Mode' ? { ...node, identifier: 'airplane' } : node));
      return { ...SETTINGS_SNAPSHOT, nodes: pressed ? [...nodes, { ...nodes.find((node) => node.identifier === 'airplane')!, ref: '@e40', index: 40 }] : nodes };
    });
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
  });

  it('passes a lone switch that moves while a same-named one appears at its old bounds, or that a tap navigates away from', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (ref: string, y: number, on = false) => ({
      ref, index: 6, parentIndex: 0, depth: 1, type: 'switch', label: 'Done', value: on ? '1' : '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const layouts = {
      refilled: [row('@e6', 400, true), row('@e7', 170)],
      navigated: [row('@e6', 300)],
    };
    for (const [name, after] of Object.entries(layouts)) {
      const h = harness({ transition: 0 });
      let pressed = false;
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...base, ...(pressed ? after : [row('@e6', 170)])] }));
      h.fake.respond('interactions.press', () => {
        pressed = true;
      });
      await openHandle(h);
      const toggle = await observed(h, 'Done');
      await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 }), name).resolves.toBeUndefined();
    }
  });

  it('keeps reading after a slow first read until the budget is spent', async () => {
    const h = harness({ transition: 0 });
    const airplane = toggling(SETTINGS_NODES, { '@e6': [6] });
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', async () => {
      if (!pressed) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      reads += 1;
      if (reads === 1) {
        await sleep(320);
        return { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES };
      }
      return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
    });
    h.fake.respond('interactions.press', (args) => {
      pressed = true;
      airplane.press(args);
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 600 })).resolves.toBeUndefined();
  });

  it('reads a toggle with a test id that was renamed but stayed off as unchanged, not as already replaced', async () => {
    const h = harness();
    let pressed = false;
    const rows = () =>
      SETTINGS_NODES.map((node) =>
        node.label === 'Airplane Mode' ? { ...node, identifier: 'airplane', ...(pressed ? { label: 'Airplane Mode (connecting)' } : {}) } : node,
      );
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: rows() }));
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 500 })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('its checked state did not change'),
    });
    expect(h.fake.methods().filter((method) => method === 'capture.snapshot').length).toBeGreaterThan(2);
  });

  it('passes a toggle with a test id whose label spells its state when the stale read comes first', async () => {
    const h = harness();
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      const tagged = SETTINGS_NODES.map((node) => (node.label === 'Airplane Mode' ? { ...node, identifier: 'airplane' } : node));
      if (!pressed) return { ...SETTINGS_SNAPSHOT, nodes: tagged };
      reads += 1;
      if (reads === 1) return { ...SETTINGS_SNAPSHOT, nodes: tagged };
      const nodes = tagged.map((node) => (node.label === 'Airplane Mode' ? { ...node, label: 'Airplane Mode On', value: '1' } : node));
      return { ...SETTINGS_SNAPSHOT, nodes };
    });
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, operation())).resolves.toBeUndefined();
    expect(reads).toBe(2);
  });

  async function unreadableAfterSlowRead(readMs: number, timeoutMs: number): Promise<{ result: Promise<void>; reads: () => number }> {
    autoAdvanceTimers();
    const h = harness();
    const airplane = toggling(SETTINGS_NODES, { '@e6': [6] });
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', async () => {
      if (!pressed) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      reads += 1;
      if (reads > 1) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      await sleep(readMs);
      throw new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', {
        androidSnapshotHelperFailureReason: 'content-poor-app-window',
      });
    });
    h.fake.respond('interactions.press', (args) => {
      pressed = true;
      airplane.press(args);
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    return { result: h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs }), reads: () => reads };
  }

  it('reads again after an unreadable capture while any budget is left, even less than the read took', async () => {
    const run = await unreadableAfterSlowRead(200, 425);
    await expect(run.result).resolves.toBeUndefined();
    expect(run.reads()).toBe(2);
  });

  it('keeps reading when the first capture after the tap is still unreadable', async () => {
    const h = harness();
    const airplane = toggling(SETTINGS_NODES, { '@e6': [6] });
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (!pressed) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      reads += 1;
      if (reads === 1) {
        throw new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', {
          androidSnapshotHelperFailureReason: 'content-poor-app-window',
        });
      }
      return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
    });
    h.fake.respond('interactions.press', (args) => {
      pressed = true;
      airplane.press(args);
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, operation())).resolves.toBeUndefined();
    expect(reads).toBe(2);
  });

  it('counts a toggle gone after a truncated first read as replaced, since it was never seen in its old state', async () => {
    const withoutAirplane = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const h = harness();
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (!pressed) return SETTINGS_SNAPSHOT;
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: withoutAirplane, truncated: reads === 1 };
    });
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, operation())).resolves.toBeUndefined();
    expect(reads).toBe(2);
  });

  async function checkWithReads(afterPress: (read: number) => unknown, timeoutMs = 400): Promise<{ result: Promise<void>; h: Harness; reads: () => number }> {
    const h = harness();
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (!pressed) return SETTINGS_SNAPSHOT;
      reads += 1;
      return afterPress(reads);
    });
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    return { result: h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs }), h, reads: () => reads };
  }

  it('fails a check as possibly committed when every capture after the tap is truncated and lacks the toggle', async () => {
    const withoutAirplane = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const run = await checkWithReads(() => ({ ...SETTINGS_SNAPSHOT, nodes: withoutAirplane, truncated: true }));
    const failure = await run.result.then(() => undefined, (cause: unknown) => cause as Error & { code?: string });
    expect(failure).toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      retryable: false,
      message: expect.stringContaining('no read after the tap showed its checked state'),
    });
    expect(failure?.cause).toBeUndefined();
    expect(run.reads()).toBeGreaterThan(1);
    expect(run.h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('fails a check as possibly committed, keeping the cause, when every capture after the tap is unreadable', async () => {
    const run = await checkWithReads(() => {
      throw new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', {
        androidSnapshotHelperFailureReason: 'content-poor-app-window',
      });
    });
    await expect(run.result).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      retryable: false,
      cause: expect.objectContaining({ code: 'ENGINE_FAILURE', message: expect.stringContaining('insufficient foreground app content') }),
    });
    expect(run.reads()).toBeGreaterThan(1);
    expect(run.h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(1);
  });

  it('fails a check as possibly committed, keeping the cause, when the first capture after the tap throws', async () => {
    const run = await checkWithReads(() => {
      throw new AppError('COMMAND_FAILED', 'the device stopped answering');
    });
    await expect(run.result).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      retryable: false,
      cause: expect.objectContaining({ code: 'ENGINE_FAILURE', message: expect.stringContaining('the device stopped answering') }),
    });
    expect(run.reads()).toBe(1);
  });

  it('reports a possibly committed check when the session disappears on the first read after the tap', async () => {
    const missing = new AppError('SESSION_NOT_FOUND', 'no such session');
    const run = await checkWithReads(() => {
      throw missing;
    });
    await expect(run.result).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      retryable: false,
      cause: expect.objectContaining({ code: 'INVALID_STATE', cause: missing }),
    });
    expect(run.reads()).toBe(1);
  });

  it('reports a possibly committed check when the deadline cuts off the first read after the tap', async () => {
    const run = await checkWithReads(() => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 500)));
    await expect(run.result).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      cause: expect.objectContaining({ code: 'ACTION_MAY_HAVE_COMMITTED' }),
    });
  });

  it('preserves cancellation of the first read after the tap', async () => {
    const run = await checkWithReads(() => {
      throw new DOMException('snapshot cancelled', 'AbortError');
    });
    await expect(run.result).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('passes a check of one of two same-named switches while every capture after the tap is truncated', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (ref: string, index: number, y: number, value: string) => ({
      ref, index, parentIndex: 0, depth: 1, type: 'switch', label: 'Done', value, rect: { x: 0, y, width: 390, height: 44 },
    });
    const h = harness({ transition: 0 });
    let pressed = false;
    let reads = 0;
    h.fake.respond('capture.snapshot', () => {
      if (pressed) reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: [...base, row('@e6', 6, 170, pressed ? '1' : '0'), row('@e7', 7, 214, '0')], truncated: pressed };
    });
    h.fake.respond('interactions.press', () => {
      pressed = true;
    });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const first = [...walk(root)].find((node) => node.role === 'switch')!;
    await expect(h.handle.perform!(first.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
    expect(reads).toBe(0);
  });

  it('ends a check with the margin failure, not the raw capture error, when an unreadable capture finds no time left', async () => {
    const now = vi.spyOn(Date, 'now');
    const start = Date.now();
    now.mockImplementation(() => start);
    try {
      const run = await checkWithReads((read) => {
        if (read === 1) return SETTINGS_SNAPSHOT;
        now.mockImplementation(() => start + 400);
        throw new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', {
          androidSnapshotHelperFailureReason: 'content-poor-app-window',
        });
      });
      await expect(run.result).rejects.toMatchObject({
        code: 'NOT_ACTIONABLE',
        message: expect.stringContaining('checked state did not change'),
      });
    } finally {
      now.mockRestore();
    }
  });

  it('keeps a capture failure as it is once a read after the tap showed the toggle unchanged', async () => {
    const run = await checkWithReads((read) => {
      if (read === 1) return SETTINGS_SNAPSHOT;
      throw new AppError('COMMAND_FAILED', 'the device stopped answering');
    });
    await expect(run.result).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('the device stopped answering') });
    expect(run.reads()).toBe(2);
  });

  it('refuses what a device surface cannot express, and reports daemon ref misses as retryable', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    for (const action of [
      { kind: 'selectOption', value: 'x' },
      { kind: 'setInputFiles', paths: ['/tmp/x'] },
      { kind: 'setInputFilePayloads', files: [{ name: 'x', mimeType: 'text/plain', buffer: new Uint8Array([120]) }] },
      { kind: 'press', key: 'Escape' },
      { kind: 'press', key: 'Tab' },
      { kind: 'press', key: 'Delete' },
      { kind: 'press', key: 'Control+a' },
      { kind: 'press', key: 'Shift+Enter' },
      { kind: 'focus' },
      { kind: 'check' },
    ] as const) {
      await expect(h.handle.perform!(about.ref, action, operation())).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
      });
    }
    await expect(h.handle.perform!({ id: 'root', revision: '' }, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
    });
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(0);
    h.fake.respond('interactions.press', () => {
      throw new AppError('COMMAND_FAILED', 'Ref @e4 not found', { reason: 'ref_not_found', dispatched: 'no' });
    });
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
    });
    h.fake.respond('interactions.press', () => {
      throw new AppError('COMMAND_FAILED', 'XCTest lost the runner');
    });
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
    });
  });
});

describe('session hooks, viewport swipe, location, artifacts', () => {
  it('locates the observation on the foreground app and the screen title, and omits what it does not know', async () => {
    const h = harness();
    await openHandle(h);
    const location = async (harnessed: Harness) => (await harnessed.handle.observe!({}, operation())).location;
    expect(await location(h)).toBe('app / General');
    h.fake.respond('capture.snapshot', () => ({ nodes: [{ ref: '@e1', type: 'button', label: 'Go' }] }));
    expect(await location(h)).toBe('app');
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appBundleId: 'other.app' }));
    expect(await location(h)).toBe('other.app / General');
    const cold = harness({ platform: 'android' }, false);
    await openHandle(cold);
    cold.fake.respond('apps.open', () => ({}));
    await cold.handle.navigate!({ url: 'https://example.test' }, operation());
    cold.fake.respond('capture.snapshot', () => ({ nodes: [{ ref: '@e1', type: 'button', rect: { x: 0, y: 0, width: 10, height: 10 } }] }));
    expect(await location(cold)).toBeUndefined();
  });

  it('returns screenshots as PNG bytes, masks secure fields in them, refuses a full page or a clip, and refuses an unmaskable one', async () => {
    const h = harness();
    const image = { width: 130, height: 282, channels: 3 as const, pixels: new Uint8Array(130 * 282 * 3).fill(200) };
    const temporaryFiles: string[] = [];
    h.fake.respond('capture.screenshot', (args) => {
      const file = (args as { path: string }).path;
      temporaryFiles.push(file);
      writeFileSync(file, encodePng(image));
      return { path: file };
    });
    await openHandle(h);
    const shot = await h.handle.artifacts!.screenshot({}, operation());
    expect(shot.type).toBe('image/png');
    const written = decodePng(new Uint8Array(await shot.arrayBuffer()));
    const at = (x: number, y: number) => [...written.pixels.subarray((y * written.width + x) * written.channels, (y * written.width + x) * written.channels + 3)];
    expect(at(33, 96)).toEqual([0, 0, 0]);
    expect(at(33, 80)).toEqual([200, 200, 200]);
    const captures = temporaryFiles.length;
    await expect(h.handle.artifacts!.screenshot({ fullPage: true }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(h.handle.artifacts!.screenshot({ clip: { x: 0, y: 0, width: 10, height: 10 } }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(temporaryFiles).toHaveLength(captures);

    h.fake.respond('capture.snapshot', () => ({
      nodes: [{ ref: 'e1', type: 'SecureTextField', label: 'PIN', value: '1234' }],
    }));
    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ category: 'configuration', code: 'POLICY_DENIED' });
    expect(new Set(temporaryFiles).size).toBe(temporaryFiles.length);
    for (const file of temporaryFiles) {
      expect(existsSync(file)).toBe(false);
      expect(existsSync(path.dirname(file))).toBe(false);
    }
  });

  it('removes temporary screenshots after a capture failure', async () => {
    const h = harness();
    let file: string | undefined;
    h.fake.respond('capture.screenshot', (args) => {
      file = (args as { path: string }).path;
      writeFileSync(file, new Uint8Array([1, 2, 3]));
      throw new AppError('COMMAND_FAILED', 'capture failed after writing');
    });
    await openHandle(h);
    try {
      await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      expect(file).toBeDefined();
      expect(existsSync(file!)).toBe(false);
      expect(existsSync(path.dirname(file!))).toBe(false);
    } finally {
      if (file !== undefined) rmSync(file, { force: true });
    }
  });

  it('cleans up a screenshot that fails after cancellation', async () => {
    const h = harness();
    let finishCapture: (() => void) | undefined;
    const started = new Promise<string>((captureStarted) => {
      h.fake.respond('capture.screenshot', (args) => new Promise((_resolve, reject) => {
        const file = (args as { path: string }).path;
        finishCapture = () => {
          finishCapture = undefined;
          writeFileSync(file, new Uint8Array([1, 2, 3]));
          reject(new AppError('COMMAND_FAILED', 'late capture failure'));
        };
        captureStarted(file);
      }));
    });
    await openHandle(h);
    const controller = new AbortController();
    const pending = h.handle.artifacts!.screenshot({}, operation(controller.signal));
    const file = await started;
    try {
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(finishCapture).toBeTypeOf('function');
      await h.handle.dispose(cleanup());

      let opened = false;
      let temporaryFilesRemoved = false;
      h.fake.respond('apps.open', () => {
        opened = true;
        temporaryFilesRemoved = !existsSync(file) && !existsSync(path.dirname(file));
        return { appName: 'Settings', appBundleId: 'com.apple.Preferences' };
      });
      const next = h.open();
      await new Promise((resolve) => setImmediate(resolve));
      expect(opened).toBe(false);
      finishCapture!();
      await next;
      await h.handle.openApp!({ restart: true }, operation());
      expect(opened).toBe(true);
      expect(temporaryFilesRemoved).toBe(true);
    } finally {
      finishCapture?.();
      rmSync(file, { force: true });
    }
  });

  it('waits for an abandoned command to settle before the next attempt starts and its launch goes out', async () => {
    const h = harness();
    let release: (() => void) | undefined;
    let settled = false;
    h.fake.respond('interactions.press', () => new Promise<void>((resolve) => {
      release = () => {
        settled = true;
        resolve();
      };
    }));
    let openedAfterSettle: boolean | undefined;
    h.fake.respond('apps.open', () => {
      openedAfterSettle = settled;
      return { appName: 'Settings', appBundleId: 'com.apple.Preferences' };
    });
    await openHandle(h);
    const about = await observed(h, 'About');
    const controller = new AbortController();
    const pending = h.handle.perform!(about.ref, { kind: 'tap' }, operation(controller.signal));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await h.handle.dispose(cleanup());

    const next = h.open();
    let nextDone = false;
    void next.then(() => {
      nextDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nextDone).toBe(false);
    release!();
    await next;
    await h.handle.openApp!({ restart: true }, operation());
    expect(openedAfterSettle).toBe(true);

    h.fake.respond('interactions.press', () => new Promise<void>(() => undefined));
    const stuck = await observed(h, 'About');
    const abort = new AbortController();
    const hung = h.handle.perform!(stuck.ref, { kind: 'tap' }, operation(abort.signal));
    abort.abort();
    await expect(hung).rejects.toMatchObject({ code: 'CANCELLED' });
    await h.handle.dispose(cleanup());
    const launch = new AbortController();
    const launching = h.open({ signal: launch.signal });
    launch.abort();
    await expect(launching).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
