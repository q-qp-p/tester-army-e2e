import { afterEach, describe, expect, it, vi } from 'vitest';
import { Refusal, unreadable } from '../helpers/fake-driver.ts';
import type { EngineCall } from '@e2e-dev/core/engine';
import { encodePng } from '../helpers/png.ts';
import { SETTINGS_ID, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/screens.ts';
import { cleanup, harness, openHandle, operation, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, named, observed, sleep, toggling, walk } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('perform', () => {
  it('maps every supported action onto one driver call', async () => {
    const h = harness();
    const airplane = toggling(SETTINGS_NODES, { 'Airplane Mode': [6] });
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() }));
    h.fake.respond('tap', airplane.press);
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
    expect(h.fake.sent(before)).toEqual([
      ['tap', 'About'],
      ['multiTap', 'About', { count: 2 }],
      ['multiTap', 'About', { count: 3 }],
      ['longPress', 'About', { durationMs: 900 }],
      ['longPress', 'About', { durationMs: 1000 }],
      ['tap', 'Search'],
      ['hover', { x: 195, y: 142 }],
      ['fill', 'Search', { text: 'blue', sensitive: false }],
      ['fill', 'Search', { text: '', sensitive: false }],
      ['tap', 'Airplane Mode'],
      ['tap', 'Search'],
      ['pressKey', { key: 'Enter' }],
      ['tap', 'Search'],
      ['typeText', { text: 'a', sensitive: false }],
      ['tap', 'Search'],
      ['typeText', { text: ' ', sensitive: false }],
      ['swipe', { from: { x: 195, y: 620 }, to: { x: 195, y: 420 }, durationMs: 400 }],
      ['swipe', { from: { x: 195, y: 211 }, to: { x: 195, y: 759.6 }, durationMs: 150 }],
      ['drag', 'About', { from: { x: 195, y: 142 }, to: { x: 195, y: 69 }, holdMs: 600, durationMs: 500 }],
    ]);
    expect(h.fake.of('tap', before)[0]).toEqual({
      point: { x: 195, y: 142 },
      target: { role: 'Cell', identifier: 'ABOUT', label: 'About', rect: { x: 0, y: 120, width: 390, height: 44 }, bundleId: SETTINGS_ID },
    });
    expect(h.fake.of('settle', before)).not.toHaveLength(0);
    expect(h.fake.calls.every(({ signal }) => signal instanceof AbortSignal)).toBe(true);
  });

  it('refuses a multiTap above 200 taps before any wait or device call, and sends 200', async () => {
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
    expect(h.fake.sent(before)).toEqual([['multiTap', 'About', { count: 200 }]]);
  });

  it.each(['Enter', 'a'])('sends %s to a focused field without tapping it first', async (key) => {
    const h = harness();
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) => (node.label === 'Search' ? { ...node, focused: true } : node)),
    }));
    await openHandle(h);
    const search = await observed(h, 'Search');
    const before = h.fake.calls.length;
    await h.handle.perform!(search.ref, { kind: 'press', key }, operation());
    expect(h.fake.steps(before)).toEqual([key === 'Enter' ? 'pressKey' : 'typeText']);
  });

  it.each([
    ['one that was never focused', false],
    ['one an earlier read showed focused', true],
  ])('sends no Backspace to %s when a tap leaves the focus on another field', async (_name, wasFocused) => {
    autoAdvanceTimers();
    let focused = wasFocused ? 'Code' : 'Search';
    const h = harness();
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        ...['Search', 'Code'].map((label, at) => ({ depth: 1, role: 'TextField', label, value: 'abc', focused: label === focused, rect: { x: 0, y: 100 + at * 60, width: 390, height: 44 } })),
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    focused = 'Search';
    await sleep(1_000);
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(code.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('another field has it, so the key was not sent'),
    });
    expect(h.fake.sent(before)).toEqual([['tap', 'Code']]);

    h.fake.respond('tap', () => {
      focused = 'Code';
    });
    await h.handle.perform!(code.ref, { kind: 'press', key: 'Backspace' }, operation());
    expect(h.fake.sent(before).slice(1)).toEqual([['tap', 'Code'], ['pressKey', { key: 'Backspace' }]]);
  });

  it('sends no key when a tap brings up another app with a focused field in the same place', async () => {
    autoAdvanceTimers();
    let appBundleId = 'com.example.shop';
    const h = harness();
    h.fake.respond('snapshot', () => ({
      appBundleId,
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'TextField', label: 'Code', focused: appBundleId === 'com.example.bank', rect: { x: 0, y: 100, width: 390, height: 44 } },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    h.fake.respond('tap', () => {
      appBundleId = 'com.example.bank';
    });
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(code.ref, { kind: 'press', key: 'a' }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(h.fake.sent(before)).toEqual([['tap', 'Code']]);
  });

  it('refuses Backspace on a control that is not a text field, so it cannot delete from the field that kept focus', async () => {
    const h = harness();
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'TextField', label: 'Search', value: 'abc', focused: true },
        { depth: 1, role: 'Button', label: 'Done' },
      ],
    }));
    await openHandle(h);
    const done = await observed(h, 'Done');
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(done.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('Backspace needs an enabled, editable field'),
    });
    expect(h.fake.steps(before)).not.toContain('typeText');
  });

  it.each([
    ['a disabled textbox', { role: 'TextField', enabled: false }],
    ['a read-only textbox', { role: 'android.widget.EditText', editable: false }],
  ] as const)('refuses Backspace on %s, which a tap cannot focus', async (name, field) => {
    const h = harness();
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'TextField', label: 'Search', value: 'abc', focused: true },
        { depth: 1, label: 'Code', value: '42', ...field },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(code.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining(`is ${name}`),
    });
    expect(h.fake.steps(before)).toEqual([]);
  });

  it.each([
    ['a searchbox', { role: 'searchbox', editable: true }],
    ['an editable combobox', { role: 'android.widget.Spinner', editable: true }],
  ] as const)('taps %s before Backspace, as it does a textbox', async (_name, field) => {
    let focused = false;
    const h = harness();
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, label: 'Find', value: 'abc', focused, ...field },
      ],
    }));
    h.fake.respond('tap', () => {
      focused = true;
    });
    await openHandle(h);
    const find = await observed(h, 'Find');
    const before = h.fake.calls.length;
    await h.handle.perform!(find.ref, { kind: 'press', key: 'Backspace' }, operation());
    expect(h.fake.steps(before)).toEqual(['tap', 'snapshot', 'pressKey']);
  });

  it.each([
    ['filled', { value: 'Grace' }, []],
    ['empty, over its placeholder', {}, [{ depth: 2, role: 'StaticText', label: 'Ada Lovelace' }]],
  ] as const)('taps an unclassified iOS element that fill takes, %s, before Enter, and refuses Backspace on it', async (_name, field, inside) => {
    const h = harness();
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'Other', label: 'Account', ...field },
        ...inside,
      ],
    }));
    await openHandle(h);
    const account = await observed(h, 'Account');
    let before = h.fake.calls.length;
    await h.handle.perform!(account.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.steps(before)).toEqual(['tap', 'snapshot', 'pressKey']);
    before = h.fake.calls.length;
    await expect(h.handle.perform!(account.ref, { kind: 'press', key: 'Backspace' }, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('use fill() or clear()'),
    });
    expect(h.fake.steps(before)).toEqual([]);
  });

  it('presses Enter on a picker combobox where focus already is, without tapping it open', async () => {
    const h = harness();
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'android.widget.Spinner', label: 'Country', value: 'Poland' },
      ],
    }));
    await openHandle(h);
    const country = await observed(h, 'Country');
    const before = h.fake.calls.length;
    await h.handle.perform!(country.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.steps(before)).toEqual(['pressKey']);
  });

  it.each([
    ['Android', { role: 'android.widget.EditText', enabled: false }],
    ['unclassified iOS', { role: 'Other', value: 'Grace', enabled: false }],
  ] as const)('refuses a character, Space, and Enter on a disabled %s field without focus, so none reaches the field that kept focus', async (_platform, field) => {
    const h = harness();
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'TextField', label: 'Search', value: 'abc', focused: true },
        { depth: 1, label: 'Code', value: '42', ...field },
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
    expect(h.fake.steps(before)).toEqual([]);
  });

  it('sends Enter on a disabled button to the focused field, as before, since it is no field', async () => {
    const h = harness();
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'TextField', label: 'Search', value: 'abc', focused: true },
        { depth: 1, role: 'Button', label: 'Done', enabled: false },
      ],
    }));
    await openHandle(h);
    const done = await observed(h, 'Done');
    const before = h.fake.calls.length;
    await h.handle.perform!(done.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.steps(before)).toEqual(['pressKey']);
  });

  it('sends Enter to a disabled field that already holds focus, as before', async () => {
    const h = harness();
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'TextField', label: 'Code', value: '42', enabled: false, focused: true },
      ],
    }));
    await openHandle(h);
    const code = await observed(h, 'Code');
    const before = h.fake.calls.length;
    await h.handle.perform!(code.ref, { kind: 'press', key: 'Enter' }, operation());
    expect(h.fake.steps(before)).toEqual(['pressKey']);
  });

  it.each([
    ['Enter', 'pressKey', { key: 'Enter' }],
    ['Backspace', 'pressKey', { key: 'Backspace' }],
    ['Space', 'typeText', { text: ' ', sensitive: false }],
    ['a', 'typeText', { text: 'a', sensitive: false }],
  ] as const)('presses %s on the focused field through %s', async (key, method, args) => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await h.handle.keyboard!.press({ key: key }, operation());
    expect(h.fake.sent(before)).toEqual([[method, args]]);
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

  it('presses the innermost control of a row that is a switch itself', async () => {
    const h = harness();
    const switches = toggling(
      [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'Switch', label: 'Haptic Feedback', value: '1' },
        { depth: 2, role: 'Button', label: 'Haptic Feedback' },
        { depth: 2, role: 'Switch', value: '1' },
        { depth: 1, role: 'Switch', label: 'Sound', value: '0' },
      ],
      { Switch: [1, 3], Sound: [4] },
    );
    h.fake.respond('snapshot', () => ({ nodes: switches.nodes() }));
    h.fake.respond('tap', switches.press);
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
    expect(h.fake.tapped(before)).toEqual(['Switch', 'Switch', 'Sound', 'Switch']);
  });

  it('refuses to uncheck a checked radio without pressing it, and checks it as any toggle', async () => {
    const h = harness();
    let medium = false;
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'Application' },
        { depth: 1, role: 'Other', label: 'Small', value: 'radio button, checked', roleDescription: 'radio button', checked: true, rect: { x: 0, y: 100, width: 100, height: 44 } },
        { depth: 1, role: 'Other', label: 'Medium', value: `radio button, ${medium ? 'checked' : 'unchecked'}`, roleDescription: 'radio button', checked: medium, rect: { x: 100, y: 100, width: 100, height: 44 } },
      ],
    }));
    h.fake.respond('tap', () => {
      medium = true;
    });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    await expect(h.handle.perform!(named(root, 'Small').ref, { kind: 'uncheck' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      retryable: false,
      message: expect.stringContaining('uncheck cannot clear a radio button'),
    });
    expect(h.fake.methods()).not.toContain('tap');
    await h.handle.perform!(named(root, 'Medium').ref, { kind: 'uncheck' }, operation());
    expect(h.fake.methods()).not.toContain('tap');
    await h.handle.perform!(named(root, 'Medium').ref, { kind: 'check' }, operation());
    expect(h.fake.tapped()).toEqual(['Medium']);
  });

  it.each(['test', 'agent'] as const)('unchecks and checks again through the ref an earlier %s action already flipped', async (origin) => {
    const h = harness({ transition: 0 });
    const airplane = toggling(SETTINGS_NODES, { 'Airplane Mode': [6] });
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() }));
    h.fake.respond('tap', airplane.press);
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    const given: EngineCall = { ...operation(), origin };
    await h.handle.perform!(toggle.ref, { kind: 'check' }, given);
    await h.handle.perform!(toggle.ref, { kind: 'check' }, given);
    expect(h.fake.of('tap')).toHaveLength(1);
    await h.handle.perform!(toggle.ref, { kind: 'uncheck' }, given);
    expect(h.fake.of('tap')).toHaveLength(2);
    expect(airplane.nodes()[6]!.value).toBe('0');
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
    expect(h.fake.of('tap')).toHaveLength(1);
    expect(h.fake.of('snapshot').length).toBeGreaterThan(2);
  });

  it('reads once more in the last stretch of the budget, so a toggle that flips late still counts as checked', async () => {
    autoAdvanceTimers();
    const h = harness();
    const airplane = toggling(SETTINGS_NODES, { 'Airplane Mode': [6] });
    let pressed = false;
    h.fake.respond('snapshot', () => {
      if (!pressed) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly, advanced by fake timers
      return new Promise((resolve) => setTimeout(() => resolve({ ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() }), 40));
    });
    h.fake.respond('tap', () => {
      pressed = true;
      setTimeout(() => airplane.press({ point: { x: 0, y: 0 }, target: { role: 'Switch', label: 'Airplane Mode', rect: { x: 0, y: 0, width: 0, height: 0 } } }), 225);
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 300 })).resolves.toBeUndefined();
  });

  it('checks from a test without settling the tap, then reads the toggle back', async () => {
    const h = harness({ transition: 0 });
    const airplane = toggling(SETTINGS_NODES, { 'Airplane Mode': [6] });
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() }));
    h.fake.respond('tap', airplane.press);
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    const before = h.fake.calls.length;
    await h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), origin: 'test' });
    expect(h.fake.methods(before)).toEqual(['tap', 'snapshot']);
  });

  it('counts a check that fails as unchanged as an action, so the next control waits out the transition from its tap', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 5_000 });
    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    // oxlint-disable-next-line e2e/no-test-sleep -- fake timers move the clock past the transition window
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 300 })).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { depth: 1, role: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } },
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
    const airplane = toggling(SETTINGS_NODES, { 'Airplane Mode': [6] });
    let pressed = false;
    let reads = 0;
    h.fake.respond('snapshot', () => {
      if (!pressed) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      reads += 1;
      return reads === 1 ? { ...SETTINGS_SNAPSHOT, nodes: withoutAirplane, truncated: true } : { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES };
    });
    h.fake.respond('tap', () => {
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
      h.fake.respond('snapshot', () => {
        if (!pressed) return SETTINGS_SNAPSHOT;
        reads += 1;
        return { ...SETTINGS_SNAPSHOT, nodes: reads > readsBeforeGone ? withoutAirplane : SETTINGS_NODES };
      });
      h.fake.respond('tap', () => {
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
      { depth: 1, role: 'switch', label: first ? 'On' : 'Off', value: first ? '1' : '0', rect: { x: 0, y: 170, width: 390, height: 44 } },
      { depth: 1, role: 'switch', label: 'Off', value: '0', rect: { x: 0, y: 700, width: 390, height: 44 } },
    ];
    let pressed = false;
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: rows(pressed) }));
    h.fake.respond('tap', () => {
      pressed = true;
    });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const first = [...walk(root)].find((node) => node.role === 'switch')!;
    await expect(h.handle.perform!(first.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
    expect(h.fake.of('tap')).toHaveLength(1);
  });

  it('follows a toggle that reads the new label while another toggle already shows it', async () => {
    const h = harness();
    const row = (label: string, y: number) => ({ depth: 1, role: 'switch', label, value: label === 'On' ? '1' : '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    let pressed = false;
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...base, row(pressed ? 'On' : 'Off', 170), row('On', 400), row('Off', 700)],
    }));
    h.fake.respond('tap', () => {
      pressed = true;
    });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const first = [...walk(root)].find((node) => node.role === 'switch')!;
    await expect(h.handle.perform!(first.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
  });

  it('does not read a sibling that moved into the tapped switch\'s bounds as the control', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (label: string, y: number, on: boolean) => ({ depth: 1, role: 'switch', label, value: on ? '1' : '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const layouts = {
      removed: [row('Bluetooth', 170, false), row('Cellular', 214, false)],
      reordered: [row('Bluetooth', 170, false), row('Wi-Fi', 214, true)],
    };
    for (const [name, after] of Object.entries(layouts)) {
      const h = harness();
      let pressed = false;
      const first = [row('Wi-Fi', 170, false), row('Bluetooth', 214, false), row('Cellular', 258, false)];
      h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...base, ...(pressed ? after : first)] }));
      h.fake.respond('tap', () => {
        pressed = true;
      });
      await openHandle(h);
      const toggle = await observed(h, 'Wi-Fi');
      await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 }), name).resolves.toBeUndefined();
    }
  });

  it('reports an unchanged toggle when the deadline cuts off a later read', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 0 });
    let pressed = false;
    let reads = 0;
    h.fake.respond('snapshot', () => {
      if (!pressed) return SETTINGS_SNAPSHOT;
      if (++reads === 1) return SETTINGS_SNAPSHOT;
      // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly
      return new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 500));
    });
    h.fake.respond('tap', () => {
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
    const row = (y: number) => ({ depth: 1, role: 'switch', label: 'Complete', value: '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const h = harness({ transition: 0 });
    let pressed = false;
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...base, row(170), ...(pressed ? [] : [row(214)])],
    }));
    h.fake.respond('tap', () => {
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
    const row = (y: number) => ({ depth: 1, role: 'switch', label: 'Complete', value: '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const h = harness({ transition: 500 });
    let collapsed = false;
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [...base, row(170), ...(collapsed ? [] : [row(214)])],
    }));
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    const first = [...walk(root)].find((node) => node.role === 'switch')!;
    collapsed = true;
    await expect(h.handle.perform!(first.ref, { kind: 'check' }, { ...operation(), origin: 'test', timeoutMs: 1_500 })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('its checked state did not change'),
    });
    expect(h.fake.tapped()).toEqual(['Complete']);
  });

  it('follows a toggle with a test id whose label and bounds change with its state', async () => {
    const h = harness({ transition: 0 });
    let pressed = false;
    let reads = 0;
    h.fake.respond('snapshot', () => {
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
    h.fake.respond('tap', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
    expect(reads).toBeGreaterThan(1);
  });

  it('passes when the first of two same-named rows is removed and the second moves up into its bounds', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (y: number, extra: object = {}) => ({ depth: 1, role: 'switch', label: 'Done', value: '0', rect: { x: 0, y, width: 390, height: 44 }, ...extra,
    });
    for (const extra of [{}, { identifier: 'done-row' }]) {
      const h = harness({ transition: 0 });
      let pressed = false;
      h.fake.respond('snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [...base, ...(pressed ? [row(170, extra)] : [row(170, extra), row(214, extra)])],
      }));
      h.fake.respond('tap', () => {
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
    const row = (y: number, on = false) => ({ depth: 1, role: 'switch', label: 'Done', value: on ? '1' : '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const layouts = {
      reordered: [row(170), row(214, true)],
      refilled: [row(170), row(214), row(258)],
    };
    for (const [name, after] of Object.entries(layouts)) {
      const h = harness({ transition: 0 });
      let pressed = false;
      h.fake.respond('snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [...base, ...(pressed ? after : [row(170), row(214), row(258)])],
      }));
      h.fake.respond('tap', () => {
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
    h.fake.respond('snapshot', () => {
      const nodes = SETTINGS_NODES.map((node) => (node.label === 'Airplane Mode' ? { ...node, identifier: 'airplane' } : node));
      return { ...SETTINGS_SNAPSHOT, nodes: pressed ? [...nodes, nodes.find((node) => node.identifier === 'airplane')!] : nodes };
    });
    h.fake.respond('tap', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 })).resolves.toBeUndefined();
  });

  it('passes a lone switch that moves while a same-named one appears at its old bounds, or that a tap navigates away from', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (y: number, on = false) => ({ depth: 1, role: 'switch', label: 'Done', value: on ? '1' : '0', rect: { x: 0, y, width: 390, height: 44 },
    });
    const layouts = {
      refilled: [row(400, true), row(170)],
      navigated: [row(300)],
    };
    for (const [name, after] of Object.entries(layouts)) {
      const h = harness({ transition: 0 });
      let pressed = false;
      h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...base, ...(pressed ? after : [row(170)])] }));
      h.fake.respond('tap', () => {
        pressed = true;
      });
      await openHandle(h);
      const toggle = await observed(h, 'Done');
      await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 1_000 }), name).resolves.toBeUndefined();
    }
  });

  it('reads a toggle with a test id that was renamed but stayed off as unchanged, not as already replaced', async () => {
    const h = harness();
    let pressed = false;
    const rows = () =>
      SETTINGS_NODES.map((node) =>
        node.label === 'Airplane Mode' ? { ...node, identifier: 'airplane', ...(pressed ? { label: 'Airplane Mode (connecting)' } : {}) } : node,
      );
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: rows() }));
    h.fake.respond('tap', () => {
      pressed = true;
    });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    await expect(h.handle.perform!(toggle.ref, { kind: 'check' }, { ...operation(), timeoutMs: 500 })).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('its checked state did not change'),
    });
    expect(h.fake.of('snapshot').length).toBeGreaterThan(2);
  });

  async function unreadableAfterSlowRead(readMs: number, timeoutMs: number): Promise<{ result: Promise<void>; reads: () => number }> {
    autoAdvanceTimers();
    const h = harness();
    const airplane = toggling(SETTINGS_NODES, { 'Airplane Mode': [6] });
    let pressed = false;
    let reads = 0;
    h.fake.respond('snapshot', async () => {
      if (!pressed) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      reads += 1;
      if (reads > 1) return { ...SETTINGS_SNAPSHOT, nodes: airplane.nodes() };
      await sleep(readMs);
      throw unreadable();
    });
    h.fake.respond('tap', (args) => {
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

  it('counts a toggle gone after a truncated first read as replaced, since it was never seen in its old state', async () => {
    const withoutAirplane = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const h = harness();
    let pressed = false;
    let reads = 0;
    h.fake.respond('snapshot', () => {
      if (!pressed) return SETTINGS_SNAPSHOT;
      reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: withoutAirplane, truncated: reads === 1 };
    });
    h.fake.respond('tap', () => {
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
    h.fake.respond('snapshot', () => {
      if (!pressed) return SETTINGS_SNAPSHOT;
      reads += 1;
      return afterPress(reads);
    });
    h.fake.respond('tap', () => {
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
    expect(run.h.fake.of('tap')).toHaveLength(1);
  });

  it('fails a check as possibly committed, keeping the cause, when every capture after the tap is unreadable', async () => {
    const run = await checkWithReads(() => {
      throw unreadable();
    });
    await expect(run.result).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      retryable: false,
      cause: expect.objectContaining({ code: 'ENGINE_FAILURE', message: expect.stringContaining('no content to read yet') }),
    });
    expect(run.reads()).toBeGreaterThan(1);
    expect(run.h.fake.of('tap')).toHaveLength(1);
  });

  it('fails a check as possibly committed, keeping the cause, when the first capture after the tap throws', async () => {
    const run = await checkWithReads(() => {
      throw new Refusal('ENGINE_FAILURE', 'the device stopped answering');
    });
    await expect(run.result).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      retryable: false,
      cause: expect.objectContaining({ code: 'ENGINE_FAILURE', message: expect.stringContaining('the device stopped answering') }),
    });
    expect(run.reads()).toBe(1);
  });

  it('reports a possibly committed check when the session disappears on the first read after the tap', async () => {
    const run = await checkWithReads(() => {
      throw new Refusal('APP_NOT_OPEN', 'no such session');
    });
    await expect(run.result).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      retryable: false,
      cause: expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringContaining('no such session') }),
    });
    expect(run.reads()).toBe(1);
  });

  it('reports a possibly committed check when the deadline cuts off the first read after the tap', async () => {
    autoAdvanceTimers();
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly
    const run = await checkWithReads(() => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 500)));
    await expect(run.result).rejects.toMatchObject({
      code: 'ACTION_MAY_HAVE_COMMITTED',
      cause: expect.objectContaining({ code: 'ACTION_MAY_HAVE_COMMITTED' }),
    });
  });

  it('preserves cancellation of the first read after the tap', async () => {
    const run = await checkWithReads(() => {
      throw new Refusal('CANCELLED', 'the snapshot was cancelled');
    });
    await expect(run.result).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('passes a check of one of two same-named switches while every capture after the tap is truncated', async () => {
    const base = SETTINGS_NODES.filter((node) => node.label !== 'Airplane Mode');
    const row = (y: number, value: string) => ({ depth: 1, role: 'switch', label: 'Done', value, rect: { x: 0, y, width: 390, height: 44 },
    });
    const h = harness({ transition: 0 });
    let pressed = false;
    let reads = 0;
    h.fake.respond('snapshot', () => {
      if (pressed) reads += 1;
      return { ...SETTINGS_SNAPSHOT, nodes: [...base, row(170, pressed ? '1' : '0'), row(214, '0')], truncated: pressed };
    });
    h.fake.respond('tap', () => {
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
        throw unreadable();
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
      throw new Refusal('ENGINE_FAILURE', 'the device stopped answering');
    });
    await expect(run.result).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('the device stopped answering') });
    expect(run.reads()).toBe(2);
  });

  it('refuses what a device surface cannot express, and reports an element that is gone as stale', async () => {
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
    expect(h.fake.of('tap')).toHaveLength(0);
    h.fake.respond('tap', () => {
      throw new Refusal('ELEMENT_NOT_FOUND', 'About is no longer on the screen');
    });
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
    });
    h.fake.respond('tap', () => {
      throw new Refusal('ENGINE_FAILURE', 'XCTest lost the runner');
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
    h.fake.respond('snapshot', () => ({ nodes: [{ role: 'button', label: 'Go' }] }));
    expect(await location(h)).toBe('app');
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, appBundleId: 'other.app' }));
    expect(await location(h)).toBe('other.app / General');
    const cold = harness({ platform: 'android' }, false);
    await openHandle(cold);
    cold.fake.respond('openApp', () => ({ bundleId: '' }));
    await cold.handle.navigate!({ url: 'https://example.test' }, operation());
    cold.fake.respond('snapshot', () => ({ nodes: [{ role: 'button', rect: { x: 0, y: 0, width: 10, height: 10 } }] }));
    expect(await location(cold)).toBeUndefined();
  });

  it('returns screenshots as the PNG bytes the device drew, and refuses a full page or a clip', async () => {
    const h = harness();
    const image = { width: 130, height: 282, channels: 3 as const, pixels: new Uint8Array(130 * 282 * 3).fill(200) };
    h.fake.respond('screenshot', () => ({ data: Buffer.from(encodePng(image)), width: 130, height: 282, scale: 1 / 3 }));
    await openHandle(h);
    const shot = await h.handle.artifacts!.screenshot({}, operation());
    expect(shot.type).toBe('image/png');
    expect(Buffer.compare(new Uint8Array(await shot.arrayBuffer()), encodePng(image))).toBe(0);
    const captures = h.fake.of('screenshot').length;
    await expect(h.handle.artifacts!.screenshot({ fullPage: true }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(h.handle.artifacts!.screenshot({ clip: { x: 0, y: 0, width: 10, height: 10 } }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(h.fake.of('screenshot')).toHaveLength(captures);
  });

  it('waits for an abandoned command to settle before the next attempt starts and its launch goes out', async () => {
    const h = harness();
    let release: (() => void) | undefined;
    let settled = false;
    h.fake.respond('tap', () => new Promise<void>((resolve) => {
      release = () => {
        settled = true;
        resolve();
      };
    }));
    let openedAfterSettle: boolean | undefined;
    h.fake.respond('openApp', () => {
      openedAfterSettle = settled;
      return { bundleId: SETTINGS_ID };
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
    // oxlint-disable-next-line e2e/no-test-sleep -- a deliberate negative wait: nothing may happen before the held call settles
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(nextDone).toBe(false);
    release!();
    await next;
    await h.handle.openApp!({ restart: true }, operation());
    expect(openedAfterSettle).toBe(true);

    h.fake.respond('tap', () => new Promise<void>(() => undefined));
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
