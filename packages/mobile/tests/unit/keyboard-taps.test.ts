import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, type CaptureSnapshotResult } from 'agent-device';
import { ORIGIN_WARNING } from '../../src/errors.ts';
import { autoAdvanceTimers, observed, testIdQuery } from '../helpers/engine.ts';
import { harness, keyboardOn, openHandle, operation, testCall } from '../helpers/harness.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';

const onboarding = JSON.parse(readFileSync(new URL('../fixtures/snapshots/ios/sequential-onboarding.json', import.meta.url), 'utf8')) as CaptureSnapshotResult;
const keyboard = { kind: 'visible', frame: { x: 0, y: 583, width: 402, height: 233 } };
const moving = { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' } };
const blocked = { code: 'NOT_ACTIONABLE', retryable: false, message: expect.stringContaining('screen.keyboard.dismiss()') };

describe('keyboard tap safety', () => {
  beforeEach(autoAdvanceTimers);
  afterEach(() => { vi.useRealTimers(); });

  it('blocks Continue below the XCTest keys but allows a key and the keyboard dock by ref', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, keyboard }));
    const [button] = await h.handle.locate!(testIdQuery('continue-button'), testCall());
    expect(button!.states?.hidden).toBe(true);
    await expect(h.handle.perform!(button!.ref, { kind: 'focus' }, testCall())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(h.handle.perform!(button!.ref, { kind: 'tap' }, testCall(undefined, 500))).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, truncated: true, keyboard: { kind: 'visibility-only', visible: true } }));
    for (const name of ['q', 'Next keyboard', 'Dictate']) {
      const key = await observed(h, name);
      expect(key.states?.hidden).toBeUndefined();
      await h.handle.perform!(key.ref, { kind: 'tap' }, operation());
    }
    expect(h.fake.methods().filter((method) => method === 'interactions.press')).toHaveLength(3);
  });

  it('waits for the keyboard to clear and taps the newly located button once', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const button = { index: 1, parentIndex: 0, type: 'Button', identifier: 'submit', rect: { x: 10, y: 640, width: 370, height: 44 } };
    const snapshot = (covered: boolean) => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [SETTINGS_NODES[0], { ...button, ref: covered ? '@e2' : '@e3' }],
      keyboard: covered ? keyboard : { kind: 'absent' },
    });
    h.fake.respond('capture.snapshot', () => snapshot(true));
    const [submit] = await h.handle.locate!(testIdQuery('submit'), testCall());
    h.fake.respond('capture.snapshot', () => snapshot(false));
    await h.handle.perform!(submit!.ref, { kind: 'tap' }, testCall(undefined, 1_000));
    expect(h.fake.methods().filter(method => method === 'interactions.press')).toHaveLength(1);
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e3' });
  });

  it('refuses the covered centre of a visible container and allows an uncovered point on it', async () => {
    const h = harness();
    await openHandle(h);
    const nodes = [
      SETTINGS_NODES[0],
      { ref: 'e2', index: 1, parentIndex: 0, type: 'Cell', label: 'Row', rect: { x: 0, y: 500, width: 390, height: 200 } },
      { ref: 'e3', index: 2, parentIndex: 1, type: 'StaticText', label: 'Label', rect: { x: 20, y: 510, width: 50, height: 20 } },
      { ref: 'e4', index: 3, parentIndex: 0, type: 'Keyboard', rect: keyboard.frame },
    ];
    h.fake.respond('capture.snapshot', () => ({ ...moving, nodes }));
    const row = await observed(h, 'Row');
    expect(row.states?.hidden).toBeUndefined();
    await expect(h.handle.perform!(row.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 40, y: 600 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    await h.handle.performAt!({ x: 40, y: 520 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 40, y: 520 });
  });

  it.each([
    { type: 'TextField', focused: false, y: 560 },
    { type: 'SearchField', focused: true, y: 650 },
  ])('blocks fill and clear on a $type until its focus tap is clear of the keyboard', async ({ type, focused, y }) => {
    const h = harness();
    await openHandle(h);
    const field = { index: 1, parentIndex: 0, ref: 'e2', type, focused, label: 'Notes', rect: { x: 24, y, width: 340, height: 60 } };
    const nodes = [SETTINGS_NODES[0], field];
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, nodes, keyboard }));
    const notes = await observed(h, 'Notes');
    expect(notes.states?.hidden).toBeUndefined();
    await expect(h.handle.perform!(notes.ref, { kind: 'fill', value: 'draft', sensitive: false }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.perform!(notes.ref, { kind: 'clear' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.fill');

    h.fake.respond('capture.snapshot', () => ({ ...onboarding, nodes, keyboard: { kind: 'absent' } }));
    const exposed = await observed(h, 'Notes');
    await h.handle.perform!(exposed.ref, { kind: 'fill', value: 'draft', sensitive: false }, testCall());
    expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e2', text: 'draft' });
    await h.handle.perform!(exposed.ref, { kind: 'clear' }, testCall());
    expect(h.fake.lastArgs('interactions.fill')).toMatchObject({ ref: '@e2', text: '' });
  });

  it('guards a full-width button listed after inset keyboard keys in the same window', async () => {
    const h = harness();
    await openHandle(h);
    const frame = { x: 4, y: 583, width: 394, height: 291 };
    const nodes = [
      { index: 0, type: 'Window', rect: { x: 0, y: 0, width: 402, height: 874 } },
      { index: 1, parentIndex: 0, type: 'Keyboard', rect: frame },
      { index: 2, parentIndex: 0, ref: 'e3', type: 'Button', label: 'Submit', rect: { x: 0, y: 830, width: 402, height: 44 } },
    ];
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, nodes, keyboard: { ...keyboard, frame } }));
    const button = await observed(h, 'Submit');
    expect(button.states?.hidden).toBe(true);
    await expect(h.handle.performAt!({ x: 1, y: 850 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.perform!(button.ref, { kind: 'scrollIntoView' }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.perform!(button.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('checks the inner switch that receives a toggle press, even when the row centre is clear', async () => {
    const h = harness();
    await openHandle(h);
    const nodes = [
      SETTINGS_NODES[0],
      { index: 1, parentIndex: 0, ref: 'e2', type: 'Switch', value: '0', label: 'Alerts', rect: { x: 10, y: 520, width: 370, height: 100 } },
      { index: 2, parentIndex: 1, ref: 'e3', type: 'Switch', value: '0', rect: { x: 320, y: 580, width: 50, height: 30 } },
    ];
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, nodes, keyboard }));
    const row = await observed(h, 'Alerts');
    expect(row.states?.hidden).toBeUndefined();
    await expect(h.handle.perform!(row.ref, { kind: 'check' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.perform!(row.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('checks fresh coordinates over the keys, Globe and Dictate without sending any input', async () => {
    const h = harness();
    await openHandle(h);
    await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, keyboard }));
    await expect(h.handle.performAt!({ x: 40, y: 575 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 25, y: 620 }, { kind: 'longPress' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 40, y: 835 }, { kind: 'doubleTap' }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 350, y: 835 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    expect(h.fake.methods()).not.toContain('interactions.longPress');
  });

  it.each(['alone', 'above the keys', 'inside the keyboard placeholder'])('allows an exposed offset when the suggestion strip appears %s', async placement => {
    const h = harness();
    await openHandle(h);
    const nodes = [
      SETTINGS_NODES[0],
      { ref: 'e2', index: 1, parentIndex: 0, type: 'Button', label: 'Save', rect: { x: 20, y: 440, width: 100, height: 60 } },
      { index: 2, parentIndex: 0, identifier: 'SystemInputAssistantView', rect: { x: 0, y: 460, width: 390, height: 44 } },
      { ref: 'e4', index: 3, parentIndex: 0, type: 'Button', label: 'Cancel', rect: { x: 180, y: 476, width: 210, height: 44 } },
    ];
    const placeholder = { index: 4, parentIndex: 0, type: 'Other', role: '_UIRemoteKeyboardPlaceholderView', rect: { x: 0, y: 460, width: 390, height: 384 } };
    const inset = placement === 'inside the keyboard placeholder' ? 14 : 0;
    const keys = { kind: 'visible', frame: { x: inset, y: 504, width: 390 - 2 * inset, height: 340 } };
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: placement === 'inside the keyboard placeholder' ? [...nodes, placeholder] : nodes,
      keyboard: placement === 'alone' ? undefined : keys,
    }));
    const cancel = await observed(h, 'Cancel');
    expect(cancel.states?.hidden === true).toBe(placement !== 'alone');
    const save = await observed(h, 'Save');
    await h.handle.perform!(save.ref, { kind: 'scrollIntoView' }, testCall());
    expect(save.states?.hidden).toBeUndefined();
    await expect(h.handle.perform!(save.ref, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 70, y: 470 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    await h.handle.performAt!({ x: 70, y: 450 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 70, y: 450 });
  });

  it('keeps the exposed part of a tab tappable when the keys cover its centre', async () => {
    const h = harness();
    await openHandle(h);
    const tab = { ref: 'e2', index: 1, parentIndex: 0, type: 'Button', label: 'Actions', rect: { x: 260, y: 761, width: 130, height: 49 } };
    const capture = { ...SETTINGS_SNAPSHOT, nodes: [SETTINGS_NODES[0], tab], viewport: { width: 390, height: 844 } };
    const frame = { x: 0, y: 780, width: 390, height: 64 };
    h.fake.respond('capture.snapshot', () => ({ ...capture, keyboard: { kind: 'visible', frame } }));
    const actions = await observed(h, 'Actions');
    expect(actions.states?.hidden).toBeUndefined();
    await h.handle.perform!(actions.ref, { kind: 'scrollIntoView' }, testCall());
    await expect(h.handle.perform!(actions.ref, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 325, y: 785 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    await h.handle.performAt!({ x: 325, y: 773 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 325, y: 773 });

    const raised = { ...frame, y: 500, height: 265 };
    h.fake.respond('capture.snapshot', () => ({ ...capture, keyboard: { kind: 'visible', frame: raised } }));
    await h.handle.perform!((await observed(h, 'Actions')).ref, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e2' });
  });

  it('refuses both a point and a node when iOS reports a visible keyboard without bounds', async () => {
    const h = harness();
    await openHandle(h);
    const strip = { index: 11, parentIndex: 0, identifier: 'SystemInputAssistantView', rect: { x: 0, y: 460, width: 390, height: 44 } };
    const nodes = [...SETTINGS_NODES, strip];
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard: { kind: 'visibility-only', visible: true } }));
    const about = await observed(h, 'About');
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 45, y: 650 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');

    const fresh = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard }));
    await expect(h.handle.perform!(fresh.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('lets the driver hit-test a hosted iOS ref when the truncated tree cannot establish keyboard visibility', async () => {
    const h = harness();
    await openHandle(h);
    const hosted = { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'unmeasurable', reason: 'keyboard-frame-query-timeout' } };
    const at = { x: 30, y: 805 };
    const tap = () => h.handle.performAt!(at, { kind: 'tap' }, testCall());
    h.fake.respond('capture.snapshot', () => ({ ...hosted, truncated: true }));
    await expect(tap()).rejects.toMatchObject(blocked);
    const [hold] = await h.handle.locate!(testIdQuery('ABOUT'), testCall());
    await expect(h.handle.perform!(hold!.ref, { kind: 'longPress' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.longPress');
    const [about] = await h.handle.locate!(testIdQuery('ABOUT'), testCall());
    await h.handle.perform!(about!.ref, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e4' });
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, keyboard: hosted.keyboard }));
    await expect(tap()).rejects.toMatchObject(blocked);
    expect(h.fake.methods().filter(method => method === 'interactions.press')).toHaveLength(1);
    h.fake.respond('capture.snapshot', () => hosted);
    await h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, operation());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e4' });
    await tap();
    expect(h.fake.lastArgs('interactions.press')).toEqual(at);
    await expect(keyboardOn(h.handle).isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('blocks a separate dock button without covering the gap beside a floating keyboard', async () => {
    const h = harness();
    await openHandle(h);
    const nodes = [
      SETTINGS_NODES[0],
      { ref: 'e2', index: 1, parentIndex: 0, type: 'Button', label: 'Save', rect: { x: 320, y: 800, width: 60, height: 40 } },
      { ref: 'e3', index: 2, parentIndex: 0, type: 'Button', role: 'UIKeyboardDockItemButton', label: 'Dictate', rect: { x: 320, y: 780, width: 64, height: 64 } },
    ];
    const frame = { x: 20, y: 560, width: 220, height: 180 };
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard: { kind: 'visible', frame } }));
    await expect(h.handle.performAt!({ x: 350, y: 820 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    const save = await observed(h, 'Save');
    expect(save.states?.hidden).toBe(true);
    await expect(h.handle.perform!(save.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    await h.handle.performAt!({ x: 350, y: 700 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 350, y: 700 });

    const wider = { ...nodes[1], rect: { x: 270, y: 800, width: 120, height: 40 } };
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [nodes[0], wider, nodes[2]], keyboard: { kind: 'visible', frame } }));
    const partial = await observed(h, 'Save');
    await h.handle.perform!(partial.ref, { kind: 'scrollIntoView' }, testCall());
    expect(partial.states?.hidden).toBeUndefined();
    await expect(h.handle.perform!(partial.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    await h.handle.performAt!({ x: 290, y: 820 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 290, y: 820 });
  });

  it.each([true, false])('does not use a lone dock button to clear a point over the missing keys (truncated %s)', async truncated => {
    const h = harness();
    await openHandle(h);
    const nodes = [
      SETTINGS_NODES[0],
      { ref: 'e2', index: 1, parentIndex: 0, type: 'Button', label: 'Dictate', role: 'UIKeyboardDockItemButton', rect: { x: 320, y: 805, width: 64, height: 39 } },
      { ref: 'e3', index: 2, parentIndex: 0, type: 'Button', label: 'Save', rect: { x: 20, y: 600, width: 60, height: 40 } },
    ];
    const capture = { ...SETTINGS_SNAPSHOT, truncated, nodes };
    h.fake.respond('capture.snapshot', () => capture);
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBe(true);
    const save = await observed(h, 'Save');
    await expect(h.handle.perform!(save.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 40, y: 620 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    const dock = await observed(h, 'Dictate');
    await h.handle.perform!(dock.ref, { kind: 'tap' }, operation());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ ref: '@e2' });
    h.fake.respond('capture.snapshot', () => ({ ...capture, keyboard }));
    await h.handle.performAt!({ x: 40, y: 120 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 40, y: 120 });
  });

  it('allows a point on an accessibility-empty screen when iOS confirms the keyboard is absent', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ nodes: [SETTINGS_NODES[0]], snapshotQuality: { state: 'sparse' }, keyboard: { kind: 'absent' } }));
    await h.handle.performAt!({ x: 10, y: 125 }, { kind: 'tap' }, operation());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ x: 10, y: 125 });
  });

  it.each(['sparse', 'invalid viewport', 'truncated', 'missing frame'])('requires a fresh point tap after a transient capture failure (%s)', async failure => {
    const h = harness();
    await openHandle(h);
    const at = { x: 10, y: 125 };
    const tap = () => h.handle.performAt!(at, { kind: 'tap' }, testCall());
    const failed = () => {
      if (failure === 'invalid viewport') throw new AppError('IOS_SNAPSHOT_ENGINE_FAILED', 'invalid viewport');
      if (failure === 'truncated') return { ...SETTINGS_SNAPSHOT, truncated: true };
      if (failure === 'missing frame') return { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'visibility-only', visible: true } };
      return { nodes: [SETTINGS_NODES[0]], snapshotQuality: { state: 'sparse' } };
    };
    let retry = false;
    h.fake.respond('capture.snapshot', () => {
      if (retry) return { ...SETTINGS_SNAPSHOT, keyboard };
      retry = true;
      return failed();
    });
    await expect(tap()).rejects.toMatchObject({
      code: failure === 'invalid viewport' ? 'ENGINE_FAILURE' : 'NOT_ACTIONABLE',
      retryable: false,
    });
    expect(h.fake.methods()).not.toContain('interactions.press');
    await tap();
    expect(h.fake.lastArgs('interactions.press')).toEqual(at);
  });

  it('requires screen-aligned keyboard bounds for an independent screen point', async () => {
    const h = harness();
    await openHandle(h);
    const local = { ...SETTINGS_SNAPSHOT, warnings: [ORIGIN_WARNING] };
    const keys = { index: 10, parentIndex: 0, type: 'Keyboard', rect: { x: 0, y: 420, width: 390, height: 260 } };
    const unplaced = { ...local, nodes: [...SETTINGS_NODES, keys] };
    const tap = () => h.handle.performAt!({ x: 45, y: 710 }, { kind: 'tap' }, testCall());
    h.fake.respond('capture.snapshot', () => unplaced);
    await expect(tap()).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('window') });
    expect(h.fake.methods()).not.toContain('interactions.press');
    h.fake.respond('capture.snapshot', () => ({ ...local, keyboard: { kind: 'absent' } }));
    await tap();
    expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 45, y: 710 });
  });

  it('withholds a moving box and checks each explicit point against its own screen', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => moving);
    const box = async () => (await h.handle.locate!(testIdQuery('ABOUT'), testCall()))[0]!.rect;
    expect(await box()).toBeUndefined();
    const at = { x: 195, y: 125 };
    const tap = () => h.handle.performAt!(at, { kind: 'tap' }, testCall());
    await expect(tap()).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    await tap();
    expect(h.fake.lastArgs('interactions.press')).toEqual(at);
    expect(await box()).toBeDefined();
  });

  it.each(['agent', 'test'])('leaves resolution to Core when only a lookalike remains after the keyboard settles for a %s tap', async origin => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    const first = { ref: '@e2', index: 1, parentIndex: 0, type: 'button', label: 'Delete', rect: { x: 10, y: 100, width: 80, height: 40 } };
    const second = { ...first, ref: '@e3', index: 2, rect: { ...first.rect, y: 200 } };
    h.fake.respond('capture.snapshot', () => ({ ...moving, nodes: [SETTINGS_NODES[0], first, second] }));
    const selected = await observed(h, 'Delete');
    let reads = 0;
    h.fake.respond('capture.snapshot', () => origin === 'agent' && ++reads === 1 ? moving : {
      ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' }, nodes: [SETTINGS_NODES[0], second],
    });
    const call = origin === 'test' ? testCall() : operation();
    await expect(h.handle.perform!(selected.ref, { kind: 'tap' }, call)).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('sends Enter without a tap when the field gains focus while the keyboard settles', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => moving);
    const search = await observed(h, 'Search');
    const nodes = SETTINGS_NODES.map(node => node.label === 'Search'
      ? { ...node, focused: true, rect: { x: 10, y: 600, width: 300, height: 40 } } : node);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard }));
    const enter = { kind: 'press', key: 'Enter' } as const;
    await expect(h.handle.perform!(search.ref, enter, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods()).not.toContain('interactions.type');
    const focused = await observed(h, 'Search');
    await h.handle.perform!(focused.ref, enter, operation());
    expect(h.fake.lastArgs('interactions.type')).toEqual({ text: '\n' });
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it('skips a covered toggle that reached the requested state during a transition', async () => {
    const h = harness({ transition: 500 });
    await openHandle(h);
    const toggle = await observed(h, 'Airplane Mode');
    const nodes = SETTINGS_NODES.map(node => node.label === 'Airplane Mode'
      ? { ...node, value: '1', rect: { x: 10, y: 600, width: 300, height: 40 } } : node);
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard }));
    await h.handle.perform!(toggle.ref, { kind: 'check' }, testCall());
    expect(h.fake.methods()).not.toContain('interactions.press');
  });

  it.each([true, false])('asks the agent to refresh a tap after an action changes the keyboard (initially visible: %s)', async visible => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({ ...onboarding, keyboard: visible ? keyboard : { kind: 'absent' } }));
    const [button] = await h.handle.locate!(testIdQuery('continue-button'), operation());
    if (visible) await keyboardOn(h.handle).dismiss();
    else await h.handle.performAt!({ x: 80, y: 200 }, { kind: 'tap' }, operation());
    const before = h.fake.calls.length;
    await expect(h.handle.perform!(button!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods().slice(before)).not.toContain('interactions.press');
  });

  it('sends nothing when the keyboard does not settle', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => moving);
    const about = await observed(h, 'About');
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject(blocked);
    await expect(h.handle.performAt!({ x: 42, y: 810 }, { kind: 'tap' }, testCall())).rejects.toMatchObject(blocked);
    expect(h.fake.methods()).not.toContain('interactions.press');
  });
});
