import { afterEach, describe, expect, it, vi } from 'vitest';
import { launch, secrets } from '@e2e-dev/core';
import { Refusal } from '../helpers/fake-driver.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT, type NodeFixture } from '../helpers/screens.ts';
import type { KeyboardInfo } from '../../src/wire.ts';
import { cleanup, keyboardOn, harness, openHandle, operation, recordedExtensions, stepFactory, testCall, UNREAD_SCREEN, IOS_TARGET } from '../helpers/harness.ts';
import { autoAdvanceTimers, observed, remoteTool, sleep } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('context device members', () => {
  const { steps, labelOf, contextFor, screenFor } = recordedExtensions();

  it('adds the device members to context flat, names the device in metadata', async () => {
    const h = harness();
    await openHandle(h);
    const extension = h.handle.extend!(stepFactory(), UNREAD_SCREEN);
    expect(typeof extension.context?.setLocale).toBe('function');
    expect(Object.hasOwn(extension.context!, 'locator')).toBe(false);
    const raw = extension.context!.unstable_raw;
    expect({ ...extension.metadata }).toEqual({ deviceId: raw.deviceId, deviceName: raw.deviceName, session: raw.session });
  });

  it('context.pressRemote maps keys, refuses invalid names before any device call, and maps unsupported devices to UNSUPPORTED_CAPABILITY', async () => {
    const h = harness();
    await openHandle(h);
    const device = contextFor(h);
    const before = h.fake.calls.length;
    await device.pressRemote('up');
    await device.pressRemote('fast-forward');
    expect(h.fake.sent(before)).toEqual([
      ['pressRemote', 'up'],
      ['pressRemote', 'fast-forward'],
    ]);

    const afterValid = h.fake.calls.length;
    for (const bad of ['toString', '', 3]) {
      await expect(device.pressRemote(bad as never)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('not a remote key; press one of up, down, left, right, select, back, menu, home, play'),
      });
    }
    expect(h.fake.calls).toHaveLength(afterValid);

    h.fake.respond('pressRemote', () => {
      throw new Refusal('UNSUPPORTED_CAPABILITY', 'tv-remote is not supported on this device');
    });
    await expect(device.pressRemote('menu')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('screen.keyboard types and presses into the focused field', async () => {
    const h = harness();
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const before = h.fake.calls.length;
    await screen.keyboard.type('hello');
    await screen.keyboard.press('Backspace');
    await screen.keyboard.press('Enter');
    expect(h.fake.sent(before)).toEqual([
      ['typeText', { text: 'hello', sensitive: false }],
      ['pressKey', { key: 'Backspace' }],
      ['pressKey', { key: 'Enter' }],
    ]);
  });

  it('screen.keyboard refuses unsupported keys, non-key strings without echoing them, secrets, and non-string arguments before any device call', async () => {
    const h = harness();
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const before = h.fake.calls.length;

    await expect(screen.keyboard.press(secrets.get('PIN') as never)).rejects.toMatchObject({
      code: 'POLICY_DENIED',
      message: expect.stringContaining('screen.keyboard.press'),
    });
    const refused = screen.keyboard.press('hunter2');
    await expect(refused).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('7 chars') });
    await expect(refused).rejects.not.toMatchObject({ message: expect.stringContaining('hunter2') });
    await expect(screen.keyboard.press('Tab')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(screen.keyboard.press('Control+a')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(screen.keyboard.press('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(screen.keyboard.press(null as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(screen.keyboard.type(42 as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(screen.keyboard.type({ name: 'PASSWORD' } as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(h.fake.calls).toHaveLength(before);
  });

  it('context.pressButton presses hardware buttons on the selected device, refuses invalid names, and maps simulator refusals with hints', async () => {
    const android = harness({ platform: 'android', device: 'emulator-5554', bundleId: 'com.example.app' });
    await openHandle(android);
    const androidBefore = android.fake.calls.length;
    for (const button of ['volume-up', 'volume-down', 'power'] as const) {
      await expect(contextFor(android).pressButton(button)).resolves.toBeUndefined();
    }
    expect(android.fake.sent(androidBefore)).toEqual([
      ['pressButton', 'volume-up'],
      ['pressButton', 'volume-down'],
      ['pressButton', 'power'],
    ]);

    const ios = harness();
    await openHandle(ios);
    const iosDevice = contextFor(ios);
    const iosBefore = ios.fake.calls.length;
    for (const bad of ['toString', '', 3]) {
      await expect(iosDevice.pressButton(bad as never)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('not a hardware button; press one of volume-up, volume-down, power'),
      });
      expect(labelOf('context.pressButton', bad as never)).toBe(String(bad));
    }
    expect(ios.fake.calls).toHaveLength(iosBefore);

    const hint = 'hardware-button volume is supported on physical iPhone and iPad; iOS Simulators refuse because XCUIDevice exposes no volume press there.';
    ios.fake.respond('pressButton', () => {
      throw new Refusal('UNSUPPORTED_CAPABILITY', 'hardware-button is not supported on this device', { hint });
    });
    await expect(iosDevice.pressButton('volume-up')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining(hint) });
  });

  describe('viewport', () => {
    it('reads the iOS viewport without pixels, preserves fractional points, isolates the returned object, and follows rotation', async () => {
      const h = harness();
      h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 507.5, height: 694.5 } }));
      await openHandle(h);
      const screen = screenFor(h);
      const before = h.fake.calls.length;

      const portrait = await screen.viewport();
      expect(portrait).toEqual({ width: 507.5, height: 694.5 });
      expect(steps.get('screen.viewport')).toEqual({ name: 'screen.viewport' });
      expect(h.fake.methods().slice(before)).toEqual(['snapshot']);

      Object.assign(portrait, { width: 1, height: 1 });
      expect(await screen.viewport()).toEqual({ width: 507.5, height: 694.5 });

      await contextFor(h).setOrientation('landscape-left');
      h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 694.5, height: 507.5 } }));
      expect(await screen.viewport()).toEqual({ width: 694.5, height: 507.5 });
      expect(h.fake.methods()).not.toContain('screenshot');
    });

    it('reads the Android viewport in whole dp without pixels and adopts a rotated window that omits a system bar', async () => {
      const h = harness({ platform: 'android' });
      const window = (width: number, height: number) => ({
        nodes: [{ depth: 0, role: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width, height } }],
        viewport: { width, height },
      });
      h.fake.respond('snapshot', () => window(1080 / 2.625, 2400 / 2.625));
      await openHandle(h);
      const screen = screenFor(h);
      const before = h.fake.calls.length;

      expect(await screen.viewport()).toEqual({ width: 411, height: 914 });
      expect(h.fake.methods().slice(before)).toEqual(['snapshot']);

      h.fake.respond('snapshot', () => window(914, 387));
      expect(await screen.viewport()).toEqual({ width: 914, height: 387 });
    });

    it('bounds the read by the current action budget, read again per call', async () => {
      vi.useFakeTimers();
      const h = harness();
      await openHandle(h);
      h.fake.respond('snapshot', async () => {
        await sleep(120);
        return SETTINGS_SNAPSHOT;
      });
      let timeoutMs = 100;
      const screen = screenFor(h, () => testCall(undefined, timeoutMs));
      const timedOut = expect(screen.viewport()).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('screen.viewport') });
      await vi.advanceTimersByTimeAsync(100);
      await timedOut;
      await vi.advanceTimersByTimeAsync(20);

      timeoutMs = 200;
      const next = screen.viewport();
      await vi.advanceTimersByTimeAsync(120);
      expect(await next).toEqual({ width: 390, height: 844 });
    });

    it('cancels a pending read and follows the same fixture into a fresh teardown signal', async () => {
      const h = harness();
      await openHandle(h);
      let controller = new AbortController();
      let release!: () => void;
      let captured!: () => void;
      const pendingCapture = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { captured = resolve; });
      h.fake.respond('snapshot', async () => {
        captured();
        await pendingCapture;
        return SETTINGS_SNAPSHOT;
      });
      const screen = screenFor(h, () => testCall(controller.signal, 5_000));
      const cancelled = expect(screen.viewport()).rejects.toMatchObject({ code: 'CANCELLED' });
      await started;
      controller.abort();
      await cancelled;
      release();
      const before = h.fake.calls.length;
      await expect(screen.viewport()).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(h.fake.calls).toHaveLength(before);

      controller = new AbortController();
      h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
      expect(await screen.viewport()).toEqual({ width: 390, height: 844 });
    });

    it('does not start a new transition wait for controls that appear after the read', async () => {
      autoAdvanceTimers();
      const h = harness({ transition: 120 });
      await openHandle(h);
      await observed(h, 'Back');
      await sleep(150);
      const startedAt = Date.now();
      await screenFor(h).viewport();
      h.fake.respond('snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [...SETTINGS_NODES, { depth: 1, role: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } }],
      }));
      const submit = await observed(h, 'Submit');
      await h.handle.perform!(submit.ref, { kind: 'tap' }, testCall());

      expect(Date.now() - startedAt).toBeLessThan(120);
    });
  });

  describe('unstable_raw', () => {
    const UDID = '5A1C0DE5-0000-4000-8000-000000000001';

    it('exposes the open driver and the device outside any step, honouring a custom session prefix', async () => {
      const h = harness({ device: 'iPhone 17 Pro' });
      h.fake.respond('openSession', () => ({ id: UDID, name: 'iPhone 17 Pro' }));
      await openHandle(h);
      const device = contextFor(h);
      const raw = device.unstable_raw;
      expect(raw).toEqual({
        platform: 'ios',
        session: `e2e-run_1-${IOS_TARGET}-0`,
        deviceId: UDID,
        deviceName: 'iPhone 17 Pro',
        driver: raw.driver,
      });
      expect(steps.has('context.unstable_raw')).toBe(false);
      const before = h.fake.calls.length;
      const answer = await raw.driver.setAppearance('dark', { timeoutMs: 1_000, signal: new AbortController().signal });
      expect(answer).toMatchObject({ ok: true });
      expect(h.fake.sent(before)).toEqual([['setAppearance', 'dark']]);

      const named = harness({ session: 'host' });
      await openHandle(named);
      expect(contextFor(named).unstable_raw.session).toBe(`host-run_1-${IOS_TARGET}-0`);
    });
  });

  describe('a control under the keyboard', () => {
    const KEYBOARD_FRAME = { x: 0, y: 583, width: 390, height: 261 };
    const FORM_NODES = [
      { depth: 0, role: 'application', label: 'Order', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { depth: 1, role: 'scroll-view', rect: { x: 0, y: 100, width: 390, height: 744 } },
      { depth: 2, role: 'text-field', label: 'Notes', rect: { x: 20, y: 150, width: 350, height: 44 } },
      { depth: 2, role: 'other', value: 'checkbox, unchecked', label: 'Cheese', rect: { x: 20, y: 400, width: 350, height: 44 } },
    ];
    const KEYBOARD_UP = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { state: 'visible', frame: KEYBOARD_FRAME } };
    const KEYBOARD_GONE = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { state: 'absent' } };

    it('reports a field under a measured keyboard or keyboard element as hidden, and visible once the producer sees it gone', async () => {
      const h = harness();
      await openHandle(h);
      const below = [...FORM_NODES, { depth: 2, role: 'text-field', label: 'Brand', rect: { x: 20, y: 650, width: 350, height: 44 } }];
      const brand = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true }, name: { kind: 'string', value: 'Brand', exact: true } } } as const;
      const brandByText = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Brand', exact: true } } } as const;
      h.fake.respond('snapshot', () => ({ ...KEYBOARD_UP, nodes: below }));
      expect(await h.handle.locate!(brand, operation())).toEqual([]);
      expect((await h.handle.locate!(brandByText, operation()))[0]?.states?.hidden).toBe(true);
      h.fake.respond('snapshot', () => ({ ...KEYBOARD_GONE, nodes: below }));
      expect((await h.handle.locate!(brand, operation()))[0]?.states?.hidden).toBeUndefined();

      const keyboard = { depth: 1, role: 'Keyboard', onKeyboard: true, rect: { x: 0, y: 600, width: 390, height: 216 } };
      const underDock = [...FORM_NODES, { depth: 2, role: 'text-field', label: 'Brand', rect: { x: 20, y: 820, width: 350, height: 20 } }, keyboard];
      h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { state: 'unknown' }, nodes: underDock }));
      expect((await h.handle.locate!(brandByText, operation()))[0]?.states?.hidden).toBe(true);
      h.fake.respond('snapshot', () => ({ ...KEYBOARD_GONE, viewport: { width: 390, height: 844 }, nodes: underDock }));
      expect((await h.handle.locate!(brandByText, operation()))[0]?.states?.hidden).toBeUndefined();
    });

    it('counts the suggestion strip XCTest lists beside the keyboard as the keyboard, and keeps its own buttons', async () => {
      const h = harness();
      await openHandle(h);
      const nodes = [
        ...FORM_NODES,
        { depth: 2, role: 'text-field', label: 'Phone', rect: { x: 20, y: 560, width: 350, height: 30 } },
        { depth: 1, role: 'other', identifier: 'SystemInputAssistantView', onKeyboard: true, rect: { x: 0, y: 546, width: 390, height: 44 } },
        { depth: 2, role: 'button', label: 'Suggestion', onKeyboard: true, rect: { x: 0, y: 546, width: 130, height: 44 } },
        { depth: 1, role: 'Keyboard', onKeyboard: true, rect: { x: 0, y: 590, width: 390, height: 216 } },
      ];
      const byText = (value: string) => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: true } } }) as const;
      h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { state: 'unknown' }, nodes }));
      expect((await h.handle.locate!(byText('Phone'), operation()))[0]?.states?.hidden).toBe(true);
      expect((await h.handle.locate!(byText('Suggestion'), operation()))[0]?.states?.hidden).toBeUndefined();
    });

  });

  it('sends one keyboard dismissal and leaves its refusal to the caller', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    await keyboardOn(h.handle).dismiss();
    h.fake.respond('dismissKeyboard', () => {
      throw new Refusal('UNSUPPORTED_CAPABILITY', 'this keyboard has no key that dismisses it');
    });
    await expect(keyboardOn(h.handle).dismiss()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('no key that dismisses it'),
    });
    expect(h.fake.methods(before)).toEqual(['dismissKeyboard', 'dismissKeyboard']);
  });

  describe('screen.keyboard.isShown', () => {
    const KEYBOARD_NODE = { depth: 1, role: 'Keyboard', onKeyboard: true, rect: { x: 0, y: 583, width: 390, height: 261 } };

    it('reads the measured keyboard state, then the keys on the screen, without mutating the device', async () => {
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const frame = KEYBOARD_NODE.rect;
      const before = h.fake.calls.length;
      const cases: ReadonlyArray<readonly [KeyboardInfo, readonly NodeFixture[], boolean]> = [
        [{ state: 'visible', frame }, SETTINGS_NODES, true],
        [{ state: 'absent' }, [...SETTINGS_NODES, KEYBOARD_NODE], false],
        [{ state: 'unknown' }, [...SETTINGS_NODES, KEYBOARD_NODE], true],
      ];
      for (const [keyboard, nodes, shown] of cases) {
        h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, keyboard }));
        expect([keyboard, await keys.isShown()]).toEqual([keyboard, shown]);
      }
      expect(h.fake.methods().slice(before)).toEqual(Array.from({ length: cases.length }, () => 'snapshot'));
    });

    it('captures again while the keyboard state is unknown and no key is drawn on screen, and fails if that lasts', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const moving = { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES, keyboard: { state: 'unknown' } };
      let taken = 0;
      h.fake.respond('snapshot', () => (taken++ < 2 ? moving : { ...SETTINGS_SNAPSHOT, keyboard: { state: 'visible', frame: KEYBOARD_NODE.rect } }));
      expect(await keys.isShown()).toBe(true);
      expect(taken).toBe(3);

      const offScreen = { ...KEYBOARD_NODE, rect: { ...KEYBOARD_NODE.rect, y: 900 } };
      for (const nodes of [SETTINGS_NODES, [...SETTINGS_NODES, offScreen]]) {
        taken = 0;
        h.fake.respond('snapshot', () => {
          taken += 1;
          return { ...moving, nodes };
        });
        await expect(keys.isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false, message: expect.stringContaining('cannot tell whether the keyboard is shown') });
        expect(taken).toBe(4);
      }
    });

  });

  it('counts a back, home, remote or hardware button press, shake, lock, unlock, alert, keyboard, rotation, fold, or locale change as an action, so a control that arrives with it waits out the transition budget', async () => {
    autoAdvanceTimers();
    const h = harness({ transition: 120 });
    await openHandle(h);
    await observed(h, 'Back');
    const device = contextFor(h);
    for (const change of [
      () => h.handle.back!(testCall()),
      () => device.home(),
      () => device.pressRemote('menu'),
      () => remoteTool(h, 'select'),
      () => device.pressButton('volume-up'),
      () => device.shake(),
      () => device.lock(),
      () => device.unlock(),
      () => device.alert('accept'),
      () => h.handle.keyboard!.dismiss!(testCall()),
      () => device.setOrientation('landscape-left'),
      () => device.fold('half-open'),
      () => device.setLocale('fr-FR'),
    ]) {
      h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
      await observed(h, 'Back');
      await change();
      h.fake.respond('snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [
          ...SETTINGS_NODES,
          { depth: 1, role: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } },
        ],
      }));
      const startedAt = Date.now();
      const submit = await observed(h, 'Submit');
      await h.handle.perform!(submit.ref, { kind: 'tap' }, testCall());
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
      expect(h.fake.tapped().at(-1)).toBe('Submit');
    }
    await sleep(100);
    await device.clipboard();
    expect(await device.isLocked()).toBe(false);
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'Submit')).ref, { kind: 'tap' }, testCall());
    expect(Date.now() - startedAt).toBeLessThan(100);
  });

  it('sets the device locale and puts back the one it replaced when the handle closes', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    const previous = ['de-DE', 'fr-FR'];
    h.fake.respond('setLocale', () => ({ previous: previous.shift() ?? null }));
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setLocale('fr-fr');
    await contextFor(h).setLocale('zh-hans-cn');
    expect(labelOf('context.setLocale', 'fr-FR')).toBe('fr-FR');
    expect(labelOf('context.setLocale', 42)).toBe('number');
    await h.handle.dispose(cleanup());
    await h.open();
    await h.handle.dispose(cleanup());
    expect(h.fake.sent(before)).toEqual([
      ['setLocale', 'fr-FR'],
      ['setLocale', 'zh-Hans-CN'],
      ['setLocale', 'de-DE'],
    ]);
  });

  it('resets the locale when the device reported none before, and retries a failed restore before the next handle opens', async () => {
    const h = harness();
    let refuse = true;
    h.fake.respond('setLocale', (locale) => {
      if (locale === null && refuse) {
        refuse = false;
        throw new Refusal('ENGINE_FAILURE', 'simctl spawn failed');
      }
      return { previous: null };
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setLocale('ja');
    await expect(h.handle.dispose(cleanup())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await h.open();
    const opened = h.fake.calls.length;
    await h.handle.dispose(cleanup());
    expect(h.fake.calls.length).toBe(opened);
    expect(h.fake.sent(before)).toEqual([
      ['setLocale', 'ja'],
      ['setLocale', null],
      ['setLocale', null],
    ]);
  });

  it('puts back a locale whose change landed after its caller gave up', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    let land: (() => void) | undefined;
    h.fake.respond('setLocale', (locale) => {
      if (locale !== 'fr-FR') return { previous: 'fr-FR' };
      return new Promise((resolve) => {
        land = () => resolve({ previous: 'de-DE' });
      });
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    const abandon = new AbortController();
    const change = contextFor(h, () => testCall(abandon.signal, 5_000)).setLocale('fr-FR');
    await vi.waitFor(() => expect(land).toBeDefined());
    abandon.abort();
    await expect(change).rejects.toBeDefined();
    const closing = h.handle.dispose(cleanup());
    await sleep(10);
    expect(h.fake.calls.length).toBe(before + 1);
    land!();
    await closing;
    expect(h.fake.sent(before)).toEqual([
      ['setLocale', 'fr-FR'],
      ['setLocale', 'de-DE'],
    ]);
  });

  it('tries a restore the handle could not make once more when the worker is disposed, before the session closes', async () => {
    const h = harness();
    let refusals = 1;
    h.fake.respond('setLocale', (locale) => {
      if (locale === 'en-GB' && refusals-- > 0) throw new Refusal('ENGINE_FAILURE', 'simctl spawn failed');
      return { previous: 'en-GB' };
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setLocale('fr-FR');
    await expect(h.handle.dispose(cleanup())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await h.worker.dispose({ ...cleanup(), timeoutMs: 5_001 });
    expect(h.fake.sent(before)).toEqual([
      ['setLocale', 'fr-FR'],
      ['setLocale', 'en-GB'],
      ['setLocale', 'en-GB'],
    ]);
    expect(h.fake.methods().at(-1)).toBe('close');
  });

  it('refuses a locale that is not a language, script, and region tag before any device command', async () => {
    const h = harness();
    await openHandle(h);
    const before = h.fake.calls.length;
    for (const locale of ['en_US', 'de-DE-u-co-phonebk', 'sl-rozaj', '', 42]) {
      await expect(contextFor(h).setLocale(locale as string)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await h.handle.dispose(cleanup());
    expect(h.fake.calls.length).toBe(before);
  });

  it('reads the harness signal per call, so teardown after a body timeout still drives the device', async () => {
    const h = harness();
    await openHandle(h);
    const timedOut = new AbortController();
    timedOut.abort();
    let current = timedOut.signal;
    const device = contextFor(h, () => testCall(current));
    await expect(device.home()).rejects.toMatchObject({ code: 'CANCELLED' });
    current = new AbortController().signal;
    await expect(device.home()).resolves.toBeUndefined();
    expect(h.fake.of('home')).toHaveLength(1);
  });
});
