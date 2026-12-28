import { afterEach, describe, expect, it, vi } from 'vitest';
import { launch, secrets } from '@e2e-dev/core';
import { AppError } from 'agent-device';
import { ORIGIN_WARNING } from '../../src/errors.ts';
import { SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { cleanup, keyboardOn, harness, openHandle, operation, recordedExtensions, stepFactory, testCall, UNREAD_SCREEN, type Harness, IOS_TARGET, OWNER } from '../helpers/harness.ts';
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
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['command.tvRemote', { platform: 'ios', button: 'up' }],
      ['command.tvRemote', { platform: 'ios', button: 'media-fast-forward' }],
    ]);

    const afterValid = h.fake.calls.length;
    for (const bad of ['toString', '', 3]) {
      await expect(device.pressRemote(bad as never)).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: expect.stringContaining('not a remote key; press one of up, down, left, right, select, back, menu, home, play'),
      });
    }
    expect(h.fake.calls).toHaveLength(afterValid);

    h.fake.respond('command.tvRemote', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'tv-remote is not supported on this device');
    });
    await expect(device.pressRemote('menu')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('screen.keyboard types and presses into the focused field', async () => {
    const h = harness({ device: 'iPhone' });
    await using context = await launch(h.engine);
    await context.app.open();
    const { screen } = context;
    const before = h.fake.calls.length;
    await screen.keyboard.type('hello');
    await screen.keyboard.press('Backspace');
    await screen.keyboard.press('Enter');
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['interactions.type', { text: 'hello' }],
      ['interactions.type', { text: '\b' }],
      ['command.keyboard', { action: 'status' }],
      ['command.keyboard', { action: 'enter' }],
    ]);
  });

  it('screen.keyboard refuses unsupported keys, non-key strings without echoing them, secrets, and non-string arguments before any device call', async () => {
    const h = harness({ device: 'iPhone' });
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
    expect(android.fake.calls.slice(androidBefore).map((call) => [call.method, call.args])).toEqual([
      ['command.hardwareButton', { platform: 'android', serial: 'emulator-5554', button: 'volume-up' }],
      ['command.hardwareButton', { platform: 'android', serial: 'emulator-5554', button: 'volume-down' }],
      ['command.hardwareButton', { platform: 'android', serial: 'emulator-5554', button: 'power' }],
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
    ios.fake.respond('command.hardwareButton', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'hardware-button is not supported on this device', { reason: 'unsupported-device-kind', hint });
    });
    await expect(iosDevice.pressButton('volume-up')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining(hint) });
  });

  describe('viewport', () => {
    it('reads the iOS viewport without pixels, preserves fractional points, isolates the returned object, and follows rotation', async () => {
      const h = harness();
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 507.5, height: 694.5 } }));
      await openHandle(h);
      const screen = screenFor(h);
      const before = h.fake.calls.length;

      const portrait = await screen.viewport();
      expect(portrait).toEqual({ width: 507.5, height: 694.5 });
      expect(steps.get('screen.viewport')).toEqual({ name: 'screen.viewport' });
      expect(h.fake.methods().slice(before)).toEqual(['capture.snapshot']);

      Object.assign(portrait, { width: 1, height: 1 });
      const screenshotsBeforeRotation = h.fake.methods().filter((method) => method === 'capture.screenshot').length;
      await contextFor(h).setOrientation('landscape-left');
      h.fake.respond('capture.snapshot', () => ({ nodes: [] }));
      expect(await screen.viewport()).toEqual({ width: 507.5, height: 694.5 });

      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 694.5, height: 507.5 } }));
      expect(await screen.viewport()).toEqual({ width: 694.5, height: 507.5 });
      expect(h.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(screenshotsBeforeRotation);
    });

    it('reads the Android viewport in whole dp without pixels and adopts a rotated window that omits a system bar', async () => {
      const h = harness({ platform: 'android' });
      const window = (width: number, height: number) => ({
        nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width, height } }],
        viewport: { width, height },
        coordinates: { unit: 'dp' as const, pixelDensity: 2.625 },
      });
      h.fake.respond('capture.snapshot', () => window(1080 / 2.625, 2400 / 2.625));
      h.fake.respond('capture.screenshot', () => ({ logicalWidth: 411, logicalHeight: 914 }));
      await openHandle(h);
      const screen = screenFor(h);
      const before = h.fake.calls.length;

      expect(await screen.viewport()).toEqual({ width: 411, height: 914 });
      expect(h.fake.methods().slice(before)).toEqual(['capture.snapshot']);

      h.fake.respond('capture.snapshot', () => window(914, 387));
      expect(await screen.viewport()).toEqual({ width: 914, height: 387 });
    });

    it('falls back to screenshot logical dimensions when snapshots have no bounds, caches them, and fails when neither establishes the viewport', async () => {
      for (const screenshot of [
        { logicalWidth: 390, logicalHeight: 844, width: 1170, height: 2532, pixelDensity: 3 },
        { width: 1170, height: 2532, pixelDensity: 3 },
      ]) {
        const h = harness({}, false);
        h.fake.respond('capture.snapshot', () => ({ nodes: [] }));
        h.fake.respond('capture.screenshot', () => screenshot);
        await openHandle(h);
        const screen = screenFor(h);
        await contextFor(h).setOrientation('landscape-left');

        expect(await screen.viewport()).toEqual({ width: 390, height: 844 });
        expect(await screen.viewport()).toEqual({ width: 390, height: 844 });
        expect(h.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(1);
      }

      const unknown = harness({}, false);
      unknown.fake.respond('capture.snapshot', () => ({ nodes: [] }));
      unknown.fake.respond('capture.screenshot', () => ({ width: 1170, height: 2532 }));
      await openHandle(unknown);
      await expect(screenFor(unknown).viewport()).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringContaining('viewport is unknown'),
      });
    });

    it('shares one action budget between snapshot and screenshot, reading the current budget per call', async () => {
      vi.useFakeTimers();
      const h = harness({}, false);
      await openHandle(h);
      h.fake.respond('capture.snapshot', async () => {
        await sleep(60);
        return { nodes: [] };
      });
      h.fake.respond('capture.screenshot', async () => {
        await sleep(60);
        return { logicalWidth: 390, logicalHeight: 844 };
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
      h.fake.respond('capture.snapshot', async () => {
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
      h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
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
      h.fake.respond('capture.snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [...SETTINGS_NODES, { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } }],
      }));
      const submit = await observed(h, 'Submit');
      await h.handle.perform!(submit.ref, { kind: 'tap' }, testCall());

      expect(Date.now() - startedAt).toBeLessThan(120);
    });
  });

  describe('unstable_raw', () => {
    const BOOTED = { platform: 'ios', id: '5A1C0DE5-0000-4000-8000-000000000001', device: 'iPhone 17 Pro', booted: true };

    it('exposes the booted session and client outside any step, honouring custom session prefixes and UDID selection', async () => {
      const h = harness({ device: 'iPhone 17 Pro' });
      h.fake.respond('devices.boot', () => BOOTED);
      await openHandle(h);
      const device = contextFor(h);
      expect(device.unstable_raw).toEqual({
        platform: 'ios',
        session: `e2e-${OWNER}-run_1-${IOS_TARGET}-0`,
        deviceId: BOOTED.id,
        deviceName: 'iPhone 17 Pro',
        selection: { platform: 'ios', device: 'iPhone 17 Pro' },
        client: h.fake.client,
      });
      expect(steps.has('context.unstable_raw')).toBe(false);
      const before = h.fake.calls.length;
      await device.unstable_raw.client.apps.list(device.unstable_raw.selection);
      expect(h.fake.calls.slice(before)).toEqual([{ method: 'apps.list', args: { platform: 'ios', device: 'iPhone 17 Pro' } }]);

      const byUdid = harness({ device: BOOTED.id, session: 'host' });
      byUdid.fake.respond('devices.boot', () => BOOTED);
      await openHandle(byUdid);
      expect(contextFor(byUdid).unstable_raw).toMatchObject({
        session: `host-${OWNER}-run_1-${IOS_TARGET}-0`,
        selection: { platform: 'ios', udid: BOOTED.id },
      });
    });

    it('is INVALID_STATE once the worker disposed the session', async () => {
      const h = harness();
      h.fake.respond('devices.boot', () => BOOTED);
      await openHandle(h);
      const device = contextFor(h);
      const handle = device.unstable_raw;
      await h.handle.dispose(cleanup());
      await h.worker.dispose(cleanup());
      expect(() => device.unstable_raw).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
      expect(() => handle.client).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    });
  });

  describe('dismissing a keyboard agent-device refuses', () => {
    const NO_DISMISS_KEY = () => {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The Apple runner cannot dismiss this keyboard automatically',
      );
    };
    const unreadReply = () => {
      throw new AppError('COMMAND_FAILED', 'Failed to read daemon response', { reason: 'daemon_response_read_failure' });
    };
    const uncertainDismissal = {
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('Failed to read daemon response'),
      cause: { code: 'ACTION_MAY_HAVE_COMMITTED' },
    };
    const KEYBOARD_FRAME = { x: 0, y: 583, width: 390, height: 261 };
    const FORM_NODES = [
      { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Order', rect: { x: 0, y: 0, width: 390, height: 844 } },
      { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'scroll-view', rect: { x: 0, y: 100, width: 390, height: 744 } },
      { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'text-field', label: 'Notes', rect: { x: 20, y: 150, width: 350, height: 44 } },
      { ref: '@e4', index: 3, parentIndex: 1, depth: 2, type: 'other', value: 'checkbox, unchecked', label: 'Cheese', rect: { x: 20, y: 400, width: 350, height: 44 } },
    ];
    const KEYBOARD_UP = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { kind: 'visible', frame: KEYBOARD_FRAME } };
    const KEYBOARD_GONE = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { kind: 'absent' } };
    const captures = (h: Harness, snapshots: readonly unknown[]) => {
      let taken = 0;
      h.fake.respond('capture.snapshot', () => snapshots[Math.min(taken++, snapshots.length - 1)]);
    };

    it('reports a field under a measured keyboard or keyboard element as hidden, and visible once the producer sees it gone', async () => {
      const h = harness();
      await openHandle(h);
      const below = [...FORM_NODES, { ref: '@e5', index: 4, parentIndex: 1, depth: 2, type: 'text-field', label: 'Brand', rect: { x: 20, y: 650, width: 350, height: 44 } }];
      const brand = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true }, name: { kind: 'string', value: 'Brand', exact: true } } } as const;
      const brandByText = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Brand', exact: true } } } as const;
      h.fake.respond('capture.snapshot', () => ({ ...KEYBOARD_UP, nodes: below }));
      expect(await h.handle.locate!(brand, operation())).toEqual([]);
      expect((await h.handle.locate!(brandByText, operation()))[0]?.states?.hidden).toBe(true);
      h.fake.respond('capture.snapshot', () => ({ ...KEYBOARD_GONE, nodes: below }));
      expect((await h.handle.locate!(brand, operation()))[0]?.states?.hidden).toBeUndefined();

      const keyboard = { ref: '@e9', index: 8, parentIndex: 0, depth: 1, type: 'Keyboard', rect: { x: 0, y: 600, width: 390, height: 216 } };
      const underDock = [...FORM_NODES, { ref: '@e5', index: 4, parentIndex: 1, depth: 2, type: 'text-field', label: 'Brand', rect: { x: 20, y: 820, width: 350, height: 20 } }, keyboard];
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, nodes: underDock }));
      expect((await h.handle.locate!(brandByText, operation()))[0]?.states?.hidden).toBe(true);
      h.fake.respond('capture.snapshot', () => ({ ...KEYBOARD_GONE, viewport: { width: 390, height: 844 }, nodes: underDock }));
      expect((await h.handle.locate!(brandByText, operation()))[0]?.states?.hidden).toBeUndefined();
    });

    it('counts the suggestion strip XCTest lists beside the keyboard as the keyboard, and keeps its own buttons', async () => {
      const h = harness();
      await openHandle(h);
      const nodes = [
        ...FORM_NODES,
        { ref: '@e5', index: 4, parentIndex: 1, depth: 2, type: 'text-field', label: 'Phone', rect: { x: 20, y: 560, width: 350, height: 30 } },
        { ref: '@e6', index: 5, parentIndex: 0, depth: 1, type: 'other', identifier: 'SystemInputAssistantView', rect: { x: 0, y: 546, width: 390, height: 44 } },
        { ref: '@e7', index: 6, parentIndex: 5, depth: 2, type: 'button', label: 'Suggestion', rect: { x: 0, y: 546, width: 130, height: 44 } },
        { ref: '@e8', index: 7, parentIndex: 0, depth: 1, type: 'Keyboard', rect: { x: 0, y: 590, width: 390, height: 216 } },
      ];
      const byText = (value: string) => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: true } } }) as const;
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, nodes }));
      expect((await h.handle.locate!(byText('Phone'), operation()))[0]?.states?.hidden).toBe(true);
      expect((await h.handle.locate!(byText('Suggestion'), operation()))[0]?.states?.hidden).toBeUndefined();
    });

    it('falls back to a swipe when the Android keyboard stays open after both Escape attempts', async () => {
      const h = harness({ platform: 'android' });
      await openHandle(h);
      h.fake.respond('command.keyboard', () => {
        throw new AppError('UNSUPPORTED_OPERATION', 'Android keyboard dismiss is unavailable for the current IME without back navigation.', {
          dispatched: 'unknown', attempts: 2,
        });
      });
      captures(h, [KEYBOARD_UP, KEYBOARD_GONE]);
      await keyboardOn(h.handle).dismiss();
      expect(h.fake.methods().filter(method => method === 'interactions.swipe')).toHaveLength(1);
    });

    it('drags from the point nearest the centre that no control covers, and stops once the keyboard is gone', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      captures(h, [KEYBOARD_UP, KEYBOARD_GONE]);
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe').map((call) => call.args)).toEqual([
        { from: { x: 195, y: 383 }, to: { x: expect.closeTo(183.3, 2), y: 383 } },
      ]);
    });

    const PAD = { ref: '@e5', index: 4, parentIndex: 1, depth: 2, type: 'other', label: 'Pad', rect: { x: 0, y: 200, width: 390, height: 250 } };
    const STRIP = { ref: '@e6', index: 5, parentIndex: 0, depth: 1, type: 'other', identifier: 'SystemInputAssistantView', rect: { x: 0, y: 460, width: 390, height: 44 } };
    const STRIP_WORDS = { ref: '@e7', index: 6, parentIndex: 5, depth: 2, type: 'StaticText', label: 'Hello', rect: { x: 0, y: 460, width: 130, height: 44 } };

    it('starts the drag above the suggestion strip, over the keys or over a frame derived from them', async () => {
      const keyboardNode = { ref: '@e8', index: 7, parentIndex: 0, depth: 1, type: 'Keyboard', rect: { x: 0, y: 504, width: 390, height: 216 } };
      const derived = { kind: 'derived', derivation: 'docked-tree', frame: keyboardNode.rect };
      const layouts = [
        { name: 'keys in the tree', nodes: [STRIP, STRIP_WORDS, keyboardNode] },
        { name: 'a frame from the keys', nodes: [STRIP, STRIP_WORDS], keyboard: derived },
      ];
      for (const layout of layouts) {
        const h = harness();
        await openHandle(h);
        await observed(h, 'Back');
        const keys = keyboardOn(h.handle);
        h.fake.respond('command.keyboard', NO_DISMISS_KEY);
        const up = { ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, nodes: [...FORM_NODES, PAD, ...layout.nodes], ...(layout.keyboard === undefined ? {} : { keyboard: layout.keyboard }) };
        captures(h, [up, KEYBOARD_GONE]);
        await keys.dismiss();
        const { from } = h.fake.lastArgs('interactions.swipe') as { from: { y: number } };
        expect(from.y, layout.name).toBeLessThan(200);
      }
    });

    it('does not take the suggestion strip alone for the soft keyboard', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      captures(h, [{ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, nodes: [...FORM_NODES, PAD, STRIP, STRIP_WORDS] }]);
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(0);
    });

    it('keeps each look at the keyboard inside the budget when captures are slow', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const moving = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' } };
      const slow = (snapshots: readonly unknown[], ms: number) => {
        let taken = 0;
        h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(snapshots[Math.min(taken++, snapshots.length - 1)]), ms)));
      };
      slow([KEYBOARD_UP, moving], 800);
      await expect(keys.dismiss()).rejects.toMatchObject({
        code: 'ENGINE_FAILURE',
        message: expect.stringContaining('Read it again'),
        cause: { code: 'ACTION_MAY_HAVE_COMMITTED' },
      });
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);
      slow([moving], 1_000);
      await expect(keys.dismiss()).rejects.not.toHaveProperty('cause.code', 'ACTION_MAY_HAVE_COMMITTED');
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('Read it again') });
    });

    it('drags at the centre of a screen rotated since the last observation', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const landscape = [
        { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Order', rect: { x: 0, y: 0, width: 844, height: 390 } },
        { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'scroll-view', rect: { x: 0, y: 60, width: 844, height: 330 } },
        { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'text-field', label: 'Notes', rect: { x: 20, y: 80, width: 804, height: 44 } },
      ];
      captures(h, [
        { ...KEYBOARD_UP, viewport: { width: 844, height: 390 }, nodes: landscape, keyboard: { kind: 'visible', frame: { x: 0, y: 230, width: 844, height: 160 } } },
        KEYBOARD_GONE,
      ]);
      await keys.dismiss();
      expect(h.fake.lastArgs('interactions.swipe')).toEqual({
        from: { x: 422, y: 195 },
        to: { x: expect.closeTo(396.68, 2), y: 195 },
      });
    });

    it('refuses to drag when the keyboard has no bounds or every point above it is on a control', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);

      const landscape = [
        { ref: '@e1', index: 0, depth: 0, type: 'application', label: 'Order', rect: { x: 0, y: 0, width: 844, height: 390 } },
        { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'scroll-view', rect: { x: 0, y: 60, width: 844, height: 330 } },
        { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'text-field', label: 'Notes', rect: { x: 20, y: 80, width: 804, height: 44 } },
      ];
      const dock = { index: 4, parentIndex: 0, type: 'Button', role: 'UIKeyboardDockItemButton', rect: { x: 320, y: 776, width: 68, height: 68 } };
      for (const capture of [
        { viewport: { width: 844, height: 390 }, nodes: landscape, keyboard: { kind: 'visibility-only', visible: true } },
        { viewport: { width: 390, height: 844 }, nodes: [...FORM_NODES, dock] },
      ]) {
        captures(h, [{ ...SETTINGS_SNAPSHOT, ...capture }]);
        await expect(keys.dismiss()).rejects.toMatchObject({
          code: 'UNSUPPORTED_CAPABILITY',
          message: expect.stringContaining('the top of the keyboard is unknown'),
        });
      }

      captures(h, [{ ...KEYBOARD_UP, warnings: [ORIGIN_WARNING] }]);
      await expect(keys.dismiss()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('window') });

      for (const type of ['button', 'cell']) {
        const covered = {
          ...KEYBOARD_UP,
          nodes: [
            FORM_NODES[0],
            { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type, rect: { x: 0, y: 0, width: 390, height: 583 } },
          ],
        };
        captures(h, [covered]);
        await expect(keys.dismiss()).rejects.toMatchObject({
          code: 'UNSUPPORTED_CAPABILITY',
          message: expect.stringMatching(/every point above the keyboard .*is on a control.*Done or close control/s),
        });
      }
      expect(h.fake.methods()).not.toContain('interactions.swipe');
      expect(h.fake.methods()).not.toContain('interactions.pan');
    });

    it('warns replay and delays the next point tap when verification fails after a swipe', async () => {
      autoAdvanceTimers();
      const h = harness({ transition: 120 });
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      let first = true;
      h.fake.respond('capture.snapshot', () => {
        if (!first) throw new AppError('COMMAND_FAILED', 'capture unavailable');
        first = false;
        return KEYBOARD_UP;
      });
      await expect(keys.dismiss()).rejects.toMatchObject({
        code: 'ENGINE_FAILURE', message: expect.stringContaining('capture unavailable'),
        cause: { code: 'ACTION_MAY_HAVE_COMMITTED' },
      });
      captures(h, [KEYBOARD_UP, { ...KEYBOARD_UP, warnings: [ORIGIN_WARNING] }]);
      await expect(keys.dismiss()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('window'),
        cause: { code: 'ACTION_MAY_HAVE_COMMITTED' },
      });

      captures(h, [KEYBOARD_GONE]);
      const failedAt = Date.now();
      await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, testCall());
      expect(Date.now() - failedAt).toBe(120);
    });

    it('keeps a cancelled swipe uncertain and waits for it before the next blind tap', async () => {
      autoAdvanceTimers();
      const h = harness({ transition: 120 });
      await openHandle(h);
      await observed(h, 'Back');
      const dismiss = (signal: AbortSignal) => h.handle.keyboard!.dismiss!(testCall(signal));
      await expect(dismiss(AbortSignal.abort())).rejects.not.toHaveProperty('cause.code', 'ACTION_MAY_HAVE_COMMITTED');
      const controller = new AbortController();
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      captures(h, [KEYBOARD_UP, KEYBOARD_GONE]);
      h.fake.respond('interactions.swipe', () => {
        controller.abort();
        return {};
      });
      await expect(dismiss(controller.signal)).rejects.toMatchObject({
        code: 'CANCELLED', cause: { code: 'ACTION_MAY_HAVE_COMMITTED' },
      });
      const cancelledAt = Date.now();
      await h.handle.performAt!({ x: 10, y: 20 }, { kind: 'tap' }, testCall());
      expect(Date.now() - cancelledAt).toBe(120);
    });

    it('tries a vertical drag when the horizontal one left the keyboard up', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      captures(h, [KEYBOARD_UP, KEYBOARD_UP, KEYBOARD_GONE]);
      await keys.dismiss();
      const swipes = h.fake.calls.filter((call) => call.method === 'interactions.swipe').map((call) => call.args);
      expect(swipes).toEqual([
        { from: { x: 195, y: 383 }, to: { x: expect.closeTo(183.3, 2), y: 383 } },
        { from: { x: 195, y: 383 }, to: { x: 195, y: expect.closeTo(357.68, 2) } },
      ]);
    });

    it('drags down across the keyboard in a scroll view behind a full-screen toolbar', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const screen = {
        ...KEYBOARD_UP,
        nodes: [
          ...FORM_NODES.slice(0, 3),
          { index: 3, parentIndex: 0, type: 'Toolbar', rect: { x: 0, y: 0, width: 390, height: 844 } },
        ],
      };
      const moved = {
        ...screen,
        nodes: [...screen.nodes, { index: 4, parentIndex: 3, type: 'Button', rect: { x: 20, y: 400, width: 350, height: 44 } }],
      };
      const afterPan = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { kind: 'unmeasurable', reason: 'keyboard-not-observed' } };
      captures(h, [screen, screen, moved, afterPan]);
      await expect(keyboardOn(h.handle).dismiss()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY', cause: { code: 'ACTION_MAY_HAVE_COMMITTED' },
      });
      expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 383, dx: 0, dy: 330.5, durationMs: 300 });
    });

    it('avoids a regular toolbar and skips the downward pan outside scroll views', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const bar = { index: 1, parentIndex: 0, type: 'Toolbar', rect: { x: 0, y: 400, width: 390, height: 44 } };
      const suggestions = { index: 2, parentIndex: 0, type: 'ScrollView', rect: { x: 0, y: 583, width: 390, height: 44 } };
      captures(h, [{ ...KEYBOARD_UP, nodes: [FORM_NODES[0], bar, suggestions] }]);
      await expect(keyboardOn(h.handle).dismiss()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 195, y: 383 } });
      expect(h.fake.methods()).not.toContain('interactions.pan');
    });

    it('uses only a downward pan between fields in a dense SwiftUI form', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const rows = Array.from({ length: 10 }, (_, i) => {
        const index = 2 + i * 2;
        const y = 100 + i * 52;
        return [
          { index, parentIndex: 1, type: 'Cell', rect: { x: 16, y, width: 358, height: 52 } },
          { index: index + 1, parentIndex: index, type: 'TextField', rect: { x: 36, y: y + 15, width: 318, height: 22 } },
        ];
      }).flat();
      const form = {
        ...KEYBOARD_UP,
        nodes: [
          FORM_NODES[0],
          { ...FORM_NODES[1], type: 'CollectionView' },
          ...rows,
          { index: 22, parentIndex: 0, type: 'NavigationBar', rect: { x: 0, y: 0, width: 390, height: 844 } },
        ],
      };
      captures(h, [form]);
      const refused = h.handle.keyboard!.dismiss!(testCall(new AbortController().signal, 250));
      await expect(refused).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      await expect(refused).rejects.not.toHaveProperty('cause.code', 'ACTION_MAY_HAVE_COMMITTED');
      expect(h.fake.methods()).not.toContain('interactions.pan');

      captures(h, [form, KEYBOARD_GONE]);
      await keyboardOn(h.handle).dismiss();
      expect(h.fake.methods()).not.toContain('interactions.swipe');
      expect(h.fake.lastArgs('interactions.pan')).toEqual({ x: 195, y: 412.25, dx: 0, dy: 301.25, durationMs: 300 });

      captures(h, [form]);
      h.fake.respond('interactions.pan', unreadReply);
      await expect(keyboardOn(h.handle).dismiss()).rejects.toMatchObject(uncertainDismissal);
      h.fake.respond('interactions.pan', () => {
        throw new AppError('COMMAND_FAILED', 'Invalid runner response', { text: '{' });
      });
      await expect(keyboardOn(h.handle).dismiss()).rejects.toMatchObject({
        code: 'ENGINE_FAILURE', cause: { code: 'ACTION_MAY_HAVE_COMMITTED' },
      });
      for (const refusal of [
        new AppError('COMMAND_FAILED', 'daemon unavailable', { daemonRequestSent: false }),
        new AppError('COMMAND_FAILED', 'runner busy', { runnerErrorCode: 'RUNNER_BUSY', dispatched: 'no' }),
      ]) {
        h.fake.respond('interactions.pan', () => { throw refusal; });
        await expect(keyboardOn(h.handle).dismiss()).rejects.toMatchObject({
          code: 'ENGINE_FAILURE', cause: { code: 'COMMAND_FAILED' },
        });
      }
    });

    it('starts only inside a scroll view when the screen has one', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const header = {
        ...KEYBOARD_UP,
        nodes: [
          FORM_NODES[0],
          { ref: '@e2', index: 1, parentIndex: 0, depth: 1, type: 'scroll-view', rect: { x: 0, y: 100, width: 390, height: 200 } },
          { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'text-field', label: 'Notes', rect: { x: 20, y: 150, width: 350, height: 44 } },
        ],
      };
      captures(h, [header, KEYBOARD_GONE]);
      await keys.dismiss();
      expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 195, y: expect.closeTo(295.25, 2) } });
    });

    it('starts on plain text or a flattened tree, which show no control to steer clear of', async () => {
      for (const content of [
        { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'static-text', label: 'Terms', rect: { x: 16, y: 120, width: 370, height: 460 } },
        { ref: '@e3', index: 2, parentIndex: 1, depth: 2, type: 'other', rect: { x: 0, y: 100, width: 390, height: 744 } },
      ]) {
        const h = harness();
        await openHandle(h);
        await observed(h, 'Back');
        const keys = keyboardOn(h.handle);
        h.fake.respond('command.keyboard', NO_DISMISS_KEY);
        captures(h, [{ ...KEYBOARD_UP, nodes: [...FORM_NODES.slice(0, 2), content] }, KEYBOARD_GONE]);
        await keys.dismiss();
        expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 195, y: 422 } });
      }
    });

    it('waits for a keyboard still sliding in before it decides there is nothing to drag', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const moving = { ...SETTINGS_SNAPSHOT, nodes: FORM_NODES, keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' } };
      captures(h, [moving, KEYBOARD_UP, KEYBOARD_GONE]);
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);
    });

    it('distinguishes a visible keyboard from one that never settles after the downward pan', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      captures(h, [KEYBOARD_UP]);
      await expect(keys.dismiss()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        cause: { code: 'ACTION_MAY_HAVE_COMMITTED' },
        message: expect.stringMatching(/stayed up after dragging.*Done or close control.*Enter/s),
      });
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(2);
      expect(h.fake.calls.filter((call) => call.method === 'interactions.pan')).toHaveLength(1);

      const moving = { ...KEYBOARD_UP, keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' } };
      captures(h, [KEYBOARD_UP, KEYBOARD_UP, KEYBOARD_UP, moving]);
      await expect(keys.dismiss()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('Read it again') });
    });

    it('reads the keyboard off Keyboard or XCUIElementTypeKeyboard elements when the capture carries no keyboard fact', async () => {
      for (const type of ['Keyboard', 'XCUIElementTypeKeyboard'] as const) {
        const h = harness();
        await openHandle(h);
        await observed(h, 'Back');
        const keys = keyboardOn(h.handle);
        h.fake.respond('command.keyboard', NO_DISMISS_KEY);
        const withKeys = {
          ...SETTINGS_SNAPSHOT,
          nodes: [
            ...SETTINGS_NODES,
            { ref: '@e20', index: 10, parentIndex: 0, depth: 1, type, rect: { x: 0, y: 583, width: 390, height: 261 } },
          ],
        };
        captures(h, [withKeys, SETTINGS_SNAPSHOT]);
        await keys.dismiss();
        expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);
      }
    });

    it('retries a sparse capture instead of reading it as a dismissed keyboard', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const sparse = { nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' } };
      captures(h, [KEYBOARD_UP, sparse, KEYBOARD_UP, KEYBOARD_GONE]);
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(2);
    });

    it('clears the simulator typing tip and rechecks for keys even without a visibility probe', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', NO_DISMISS_KEY);
      const withTip = {
        ...SETTINGS_SNAPSHOT,
        nodes: [
          ...SETTINGS_NODES,
          { ref: '@e30', index: 10, parentIndex: 0, depth: 1, type: 'static-text', label: 'Speed up your typing by sliding your finger across the letters to compose a word.', rect: { x: 20, y: 600, width: 350, height: 60 } },
          { ref: '@e31', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Continue', rect: { x: 95, y: 700, width: 200, height: 44 } },
        ],
      };
      const appContinue = { index: 12, parentIndex: 0, type: 'button', label: 'Continue', rect: { x: 20, y: 790, width: 350, height: 44 } };
      captures(h, [{ ...withTip, nodes: [appContinue, ...withTip.nodes] }]);
      await expect(keys.dismiss()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(h.fake.methods()).not.toContain('interactions.press');

      captures(h, [withTip, KEYBOARD_UP, KEYBOARD_GONE]);
      await keys.dismiss();
      expect(h.fake.lastArgs('interactions.press')).toEqual({ x: 195, y: 722 });
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);

      captures(h, [withTip]);
      h.fake.respond('interactions.press', unreadReply);
      await expect(keys.dismiss()).rejects.toMatchObject(uncertainDismissal);
    });

    it('leaves any other refusal to the caller', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', () => {
        throw new AppError('COMMAND_FAILED', 'the runner is busy');
      });
      await expect(keys.dismiss()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(0);
    });
  });

  describe('screen.keyboard.isShown', () => {
    const KEYBOARD_NODE = { ref: '@e20', index: 10, parentIndex: 0, depth: 1, type: 'XCUIElementTypeKeyboard', rect: { x: 0, y: 583, width: 390, height: 261 } };

    it('reads measured, derived, visibility, rejected, and tree keyboard facts consistently without mutating the device', async () => {
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const frame = KEYBOARD_NODE.rect;
      const before = h.fake.calls.length;
      const cases: ReadonlyArray<readonly [unknown, readonly unknown[], boolean]> = [
        [{ kind: 'visible', frame }, SETTINGS_NODES, true],
        [{ kind: 'absent' }, [...SETTINGS_NODES, KEYBOARD_NODE], false],
        [{ kind: 'derived', derivation: 'docked-tree', frame }, SETTINGS_NODES, true],
        [{ kind: 'visibility-only', visible: true }, SETTINGS_NODES, true],
        [{ kind: 'visibility-only', visible: false }, [...SETTINGS_NODES, KEYBOARD_NODE], false],
        [{ kind: 'tree-rejected', derivation: 'docked-tree', visible: false }, [...SETTINGS_NODES, KEYBOARD_NODE], false],
        [{ kind: 'tree-rejected', derivation: 'docked-tree', visible: true }, SETTINGS_NODES, true],
        [{ kind: 'tree-rejected', derivation: 'docked-tree' }, [...SETTINGS_NODES, KEYBOARD_NODE], true],
        [{ kind: 'unmeasurable', reason: 'window-list-unavailable' }, [...SETTINGS_NODES, KEYBOARD_NODE], true],
        [undefined, [...SETTINGS_NODES, KEYBOARD_NODE], true],
      ];
      for (const [keyboard, nodes, shown] of cases) {
        h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes, ...(keyboard === undefined ? {} : { keyboard }) }));
        expect([keyboard, await keys.isShown()]).toEqual([keyboard, shown]);
      }
      expect(h.fake.methods().slice(before)).toEqual(Array.from({ length: cases.length }, () => 'capture.snapshot'));
    });

    it('drags the keyboard away only when screen.keyboard.isShown would say it is up', async () => {
      const h = harness();
      await openHandle(h);
      await observed(h, 'Back');
      const keys = keyboardOn(h.handle);
      h.fake.respond('command.keyboard', () => {
        throw new AppError('UNSUPPORTED_OPERATION', 'Unable to dismiss the iOS keyboard: the keyboard exposes no dismiss key');
      });
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, KEYBOARD_NODE], keyboard: { kind: 'visibility-only', visible: false } }));
      expect(await keys.isShown()).toBe(false);
      await keys.dismiss();
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(0);
    });

    it('retries sparse trees, honours absent on sparse captures, and trusts keys in cut trees while failing when none are listed', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const sparse = { nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' } };

      let taken = 0;
      h.fake.respond('capture.snapshot', () => (taken++ === 0 ? sparse : { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, KEYBOARD_NODE] }));
      expect(await keys.isShown()).toBe(true);
      expect(taken).toBe(2);

      h.fake.respond('capture.snapshot', () => sparse);
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
      h.fake.respond('capture.snapshot', () => ({ ...sparse, keyboard: { kind: 'absent' } }));
      expect(await keys.isShown()).toBe(false);

      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true, nodes: [...SETTINGS_NODES, KEYBOARD_NODE] }));
      expect(await keys.isShown()).toBe(true);
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true }));
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false, message: expect.stringContaining('incomplete') });
    });

    it('captures again while a rejected frame says nothing and no key is drawn on screen, and fails if that lasts', async () => {
      autoAdvanceTimers();
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const moving = { ...SETTINGS_SNAPSHOT, nodes: SETTINGS_NODES, keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' } };
      let taken = 0;
      h.fake.respond('capture.snapshot', () => (taken++ < 2 ? moving : { ...SETTINGS_SNAPSHOT, keyboard: { kind: 'derived', derivation: 'docked-tree', frame: KEYBOARD_NODE.rect } }));
      expect(await keys.isShown()).toBe(true);
      expect(taken).toBe(3);

      const offScreen = { ...KEYBOARD_NODE, rect: { ...KEYBOARD_NODE.rect, y: 900 } };
      for (const nodes of [SETTINGS_NODES, [...SETTINGS_NODES, offScreen]]) {
        taken = 0;
        h.fake.respond('capture.snapshot', () => {
          taken += 1;
          return { ...moving, nodes };
        });
        await expect(keys.isShown()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false, message: expect.stringContaining('Read it again') });
        expect(taken).toBe(4);
      }
    });

    it('fails when agent-device did not prove the keyboard absent and the tree lists none', async () => {
      const h = harness();
      await openHandle(h);
      const keys = keyboardOn(h.handle);
      const offScreen = { ...KEYBOARD_NODE, rect: { ...KEYBOARD_NODE.rect, y: 900 } };

      h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
      await expect(keys.isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false, message: expect.stringContaining('no keyboard reading') });

      for (const snapshot of [
        { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, offScreen] },
        { ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, offScreen], keyboard: { kind: 'unmeasurable', reason: 'keyboard-not-observed' } },
        { nodes: [offScreen], keyboard: { kind: 'unmeasurable', reason: 'keyboard-viewport-unavailable' } },
      ]) {
        h.fake.respond('capture.snapshot', () => snapshot);
        await expect(keys.isShown()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', retryable: false });
      }

      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'unmeasurable', reason: 'window-list-unavailable' } }));
      await expect(keys.isShown()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        retryable: false,
        message: expect.stringContaining('window-list-unavailable'),
      });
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
      h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
      await observed(h, 'Back');
      await change();
      h.fake.respond('capture.snapshot', () => ({
        ...SETTINGS_SNAPSHOT,
        nodes: [
          ...SETTINGS_NODES,
          { ref: '@e11', index: 10, parentIndex: 0, depth: 1, type: 'button', label: 'Submit', rect: { x: 0, y: 600, width: 390, height: 44 } },
        ],
      }));
      const startedAt = Date.now();
      const submit = await observed(h, 'Submit');
      await h.handle.perform!(submit.ref, { kind: 'tap' }, testCall());
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
      expect(h.fake.lastArgs('interactions.press')).toEqual({ ref: '@e11' });
    }
    h.fake.respond('command.lockScreen', () => ({ action: 'lock-screen', state: 'unlocked', message: 'Screen is unlocked' }));
    await sleep(100);
    await device.clipboard();
    expect(await device.isLocked()).toBe(false);
    const startedAt = Date.now();
    await h.handle.perform!((await observed(h, 'Submit')).ref, { kind: 'tap' }, testCall());
    expect(Date.now() - startedAt).toBeLessThan(100);
  });

  it('sets the device locale through agent-device and puts back the one it replaced when the handle closes', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    const previous = ['de-DE', 'fr-FR'];
    h.fake.respond('settings.update', (args) => {
      const { setting, state } = args as { setting: string; state: string };
      return setting === 'locale' ? { locale: state, previousLocale: previous.shift() ?? null } : {};
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setLocale('fr-fr');
    await contextFor(h).setLocale('zh-hans-cn');
    expect(labelOf('context.setLocale', 'fr-FR')).toBe('fr-FR');
    expect(labelOf('context.setLocale', 42)).toBe('number');
    await h.handle.dispose(cleanup());
    await h.open();
    await h.handle.dispose(cleanup());
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'android', setting: 'locale', state: 'fr-FR' }],
      ['settings.update', { platform: 'android', setting: 'locale', state: 'zh-Hans-CN' }],
      ['settings.update', { platform: 'android', setting: 'locale', state: 'de-DE' }],
    ]);
  });

  it('resets the locale when agent-device reported none before, and retries a failed restore before the next handle opens', async () => {
    const h = harness();
    let refuse = true;
    h.fake.respond('settings.update', (args) => {
      const { state } = args as { state: string };
      if (state === 'reset' && refuse) {
        refuse = false;
        throw new AppError('COMMAND_FAILED', 'simctl spawn failed');
      }
      return { locale: state, previousLocale: null };
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setLocale('ja');
    await expect(h.handle.dispose(cleanup())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await h.open();
    const opened = h.fake.calls.length;
    await h.handle.dispose(cleanup());
    expect(h.fake.calls.length).toBe(opened);
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'ja' }],
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'reset' }],
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'reset' }],
    ]);
  });

  it('puts back a locale whose change landed after its caller gave up', async () => {
    const h = harness({ platform: 'android', bundleId: 'com.example.app' });
    let land: (() => void) | undefined;
    h.fake.respond('settings.update', (args) => {
      const { state } = args as { state: string };
      if (state !== 'fr-FR') return { locale: state, previousLocale: 'de-DE' };
      return new Promise((resolve) => {
        land = () => resolve({ locale: state, previousLocale: 'de-DE' });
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
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'android', setting: 'locale', state: 'fr-FR' }],
      ['settings.update', { platform: 'android', setting: 'locale', state: 'de-DE' }],
    ]);
  });

  it('tries a restore the handle could not make once more when the worker is disposed, before the session closes', async () => {
    const h = harness();
    let refusals = 1;
    h.fake.respond('settings.update', (args) => {
      const { state } = args as { state: string };
      if (state === 'en-GB' && refusals-- > 0) throw new AppError('COMMAND_FAILED', 'simctl spawn failed');
      return { locale: state, previousLocale: 'en-GB' };
    });
    await openHandle(h);
    const before = h.fake.calls.length;
    await contextFor(h).setLocale('fr-FR');
    await expect(h.handle.dispose(cleanup())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await h.worker.dispose({ ...cleanup(), timeoutMs: 5_001 });
    expect(h.fake.calls.slice(before).map((call) => [call.method, call.args])).toEqual([
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'fr-FR' }],
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'en-GB' }],
      ['settings.update', { platform: 'ios', setting: 'locale', state: 'en-GB' }],
      ['sessions.close', undefined],
    ]);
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
    expect(h.fake.methods().filter((method) => method === 'command.home')).toHaveLength(1);
  });
});
