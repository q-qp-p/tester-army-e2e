import { afterEach, describe, expect, it, vi } from 'vitest';
import { Refusal, unreadable, type DriverMethod } from '../helpers/fake-driver.ts';
import { decodePng, encodePng } from '../helpers/png.ts';
import { launch } from '@e2e-dev/core';
import type { EngineSnapshot, EngineCall } from '@e2e-dev/core/engine';
import { expect as expectScreen } from 'e2e';
import { ANDROID_APP_PACKAGE, ANDROID_ID_SNAPSHOT, SETTINGS_NODES, SETTINGS_SNAPSHOT, type NodeFixture } from '../helpers/screens.ts';
import { cleanup, harness, openHandle, operation, testCall, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, named, observed, testIdQuery, walk } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

const NOWHERE = { x: 0, y: 0, width: 0, height: 0 };

function shoot(h: Harness, data: Uint8Array, { width = 0, height = 0, scale = 3 } = {}): void {
  h.fake.respond('screenshot', () => ({ data, width, height, scale, format: 'png' }));
}

describe('observation', () => {
  it('projects the snapshot under one stable screen root with a viewport, and a fresh id generation each time', async () => {
    const h = harness();
    await openHandle(h);
    const first = await h.handle.observe!({}, operation());
    expect(first.viewport).toEqual({ width: 390, height: 844 });
    expect(first.location).toBe('app / General');
    expect(first.root).toMatchObject({ ref: { id: 'root' }, role: 'screen', rect: { x: 0, y: 0, width: 390, height: 844 } });
    expect(first.root.children).toHaveLength(1);
    expect(first.root.children![0]!.role).toBe('application');
    expect(h.fake.lastArgs('snapshot')).toEqual({ interactiveOnly: false });
    const about = named(first.root, 'About');

    const second = await h.handle.observe!({}, operation());
    expect(second.root.ref.id).toBe(first.root.ref.id);
    const aboutAgain = named(second.root, 'About');
    expect(aboutAgain.ref.id).not.toBe(about.ref.id);
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'NODE_STALE',
      retryable: true,
    });

    const interactive = harness({ snapshot: 'interactive' });
    await openHandle(interactive);
    await interactive.handle.observe!({}, operation());
    expect(interactive.fake.lastArgs('snapshot')).toEqual({ interactiveOnly: true });
  });

  it('locates a screen of the build installed from app.appPath on `app`', async () => {
    const h = harness({ appPath: './build/App.app' }, false);
    h.fake.respond('installApp', () => ({ bundleId: 'com.example.app', system: false }));
    h.fake.respond('openApp', () => ({ name: 'Example', bundleId: 'com.example.app' }));
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, appName: 'Example', appBundleId: 'com.example.app' }));
    await h.start();
    await h.open();
    await h.surface.installApp(undefined, {}, operation());
    await h.handle.openApp!(undefined, operation());
    expect((await h.handle.observe!({}, operation())).location).toBe('app / General');
  });

  it('keeps `app` on the build under test when another build takes over its display name', async () => {
    const h = harness({ bundleId: 'Example' });
    h.fake.respond('listApps', () => [{ bundleId: 'com.example.pr', name: 'Example', system: false }]);
    await openHandle(h);
    h.fake.respond('openApp', () => ({ name: 'Example', bundleId: 'com.example.pr' }));
    await h.handle.openApp!(undefined, operation());
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, appName: 'Other', appBundleId: 'Example' }));
    expect((await h.handle.observe!({}, operation())).location).toBe('Example / General');

    h.fake.respond('openApp', () => ({ name: 'Example', bundleId: 'com.example.store' }));
    await h.handle.openApp!({ app: 'com.example.store' }, operation());

    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, appName: 'Example', appBundleId: 'com.example.store' }));
    expect((await h.handle.observe!({}, operation())).location).toBe('com.example.store / General');
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, appName: 'Example', appBundleId: 'com.example.pr' }));
    expect((await h.handle.observe!({}, operation())).location).toBe('app / General');
  });

  it('flags a tree the driver cut as truncated', async () => {
    const h = harness();
    await openHandle(h);
    expect((await h.handle.observe!({}, operation())).truncated).toBeUndefined();

    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true }));
    expect((await h.handle.observe!({}, operation())).truncated).toBe(true);
  });

  it('reports the viewport the driver measured, follows a rotation, and refuses a screen with no size', async () => {
    const h = harness();
    await openHandle(h);
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 390, height: 844 });

    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 844, height: 390 } }));
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 844, height: 390 });

    h.fake.respond('snapshot', () => ({ nodes: [], viewport: { width: 0, height: 0 } }));
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('reported no screen size'),
    });
    expect(h.fake.methods()).not.toContain('screenshot');
  });

  it('reports the keyboard state the capture measured, and nothing when it measured none', async () => {
    const h = harness();
    await openHandle(h);
    const frame = { x: 0, y: 583, width: 390, height: 261 };
    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { state: 'visible', frame } }));
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBe(true);

    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { state: 'absent' } }));
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBe(false);

    h.fake.respond('snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { state: 'unknown' } }));
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBeUndefined();
  });

  it('fails an observation as INVALID_STATE before a launch and once the app is gone', async () => {
    const gone = () => {
      throw new Refusal('APP_NOT_OPEN', 'no app is open');
    };
    const free = harness({}, false);
    await openHandle(free);
    await expect(free.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(free.fake.methods()).not.toContain('snapshot');

    await free.surface.openApp('Settings', {}, operation());
    free.fake.respond('snapshot', gone);
    await expect(free.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('captures pixels on request as the device drew them, normalizes status bar only for comparable shots, and degrades to tree-only on failure', async () => {
    const h = harness();
    const image = { width: 195, height: 422, channels: 4 as const, pixels: new Uint8Array(195 * 422 * 4).fill(255) };
    const png = encodePng(image);
    shoot(h, png);
    await openHandle(h);
    const snapshot = await h.handle.observe!({ pixels: true }, operation());
    expect(snapshot.pixels).toEqual({ mediaType: 'image/png', data: expect.any(Uint8Array) });
    expect(Buffer.compare(snapshot.pixels!.data, png)).toBe(0);

    await h.handle.observe!({ pixels: true, comparable: true }, operation());
    expect(h.fake.of('screenshot')).toMatchObject([{ normalizeStatusBar: false }, { normalizeStatusBar: true }]);

    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
        { depth: 1, role: 'android.widget.EditText', label: 'Password', value: 'hunter2', secure: true, rect: { x: 0, y: 270, width: 390, height: 44 } },
      ],
    }));
    const android = await h.handle.observe!({ pixels: true }, operation());
    expect(android.pixels).toBeDefined();
    expect(named(android.root, 'Password')).toMatchObject({ role: 'textbox', inputPurpose: 'password', states: { secure: true } });
    expect(named(android.root, 'Password').value).toBeUndefined();

    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
    h.fake.respond('screenshot', () => {
      throw new Refusal('ENGINE_FAILURE', 'screenshot failed');
    });
    const treeOnly = await h.handle.observe!({ pixels: true }, operation());
    expect(treeOnly.pixels).toBeUndefined();
    expect(treeOnly.root.children).toHaveLength(1);
  });

  it('fails an observation whose screenshot was cancelled or lost its handle, where a tree alone would hide that', async () => {
    const h = harness();
    await openHandle(h);
    const controller = new AbortController();
    h.fake.respond('screenshot', () => {
      controller.abort();
      throw new Refusal('ENGINE_FAILURE', 'screenshot failed');
    });
    await expect(h.handle.observe!({ pixels: true }, operation(controller.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    h.fake.respond('screenshot', () => {
      throw new Refusal('APP_NOT_OPEN', 'the app closed');
    });
    await expect(h.handle.observe!({ pixels: true }, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  const INPUTS: ReadonlyArray<readonly [string, DriverMethod, (h: Harness, op: EngineCall) => Promise<unknown>]> = [
    ['tap', 'tap', async (h, op) => h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, op)],
    ['screen swipe', 'swipe', async (h, op) => h.handle.perform!((await h.handle.observe!({}, operation())).root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, op)],
    ['keyboard dismissal', 'dismissKeyboard', (h, op) => h.handle.keyboard!.dismiss!(op)],
    ['open link', 'openApp', (h, op) => h.handle.navigate!({ url: 'https://example.com/orders/42' }, op)],
  ];

  it.each(INPUTS)('ends %s, hung on %s, at its budget as possibly committed', async (_entry, method, call) => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      h.fake.respond(method, () => new Promise(() => undefined));
      const hung = call(h, { ...operation(), origin: 'test', timeoutMs: 2_000 });
      const outcome = expect(hung).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await vi.advanceTimersByTimeAsync(10_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends nothing once a settling target spent the budget, and no keystroke once a focus tap used it up', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    autoAdvanceTimers();
    await h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(), origin: 'test' });
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) => (node.label === 'About' && node.role === 'Cell' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 44 } } : node)),
    }));
    const moved = await observed(h, 'About');
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly, advanced by fake timers
    h.fake.respond('snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 3_000)));
    const presses = (): number => h.fake.of('tap').length;
    const before = presses();
    await expect(h.handle.perform!(moved.ref, { kind: 'tap' }, { ...operation(), origin: 'test', timeoutMs: 2_000 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(presses()).toBe(before);

    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
    const field = await observed(h, 'Search');
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly, advanced by fake timers
    h.fake.respond('tap', () => new Promise((resolve) => setTimeout(() => resolve({}), 200)));
    await expect(h.handle.perform!(field.ref, { kind: 'press', key: 'a' }, { ...operation(), timeoutMs: 100 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
    expect(h.fake.methods()).not.toContain('typeText');

    const again = await observed(h, 'Search');
    h.fake.respond('tap', () => {
      const late = () => { throw new Refusal('TIMEOUT', 'the device did not answer in time'); };
      h.fake.respond('snapshot', late);
      h.fake.respond('typeText', late);
    });
    await expect(h.handle.perform!(again.ref, { kind: 'press', key: 'a' }, operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
  });

  it('refuses a long press that holds longer than its timeout leaves, before sending it', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    const op = { ...operation(), origin: 'test' as const, timeoutMs: 2_000 };
    await expect(h.handle.perform!(about.ref, { kind: 'longPress', durationMs: 3_000 }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    await expect(h.handle.performAt!({ x: 10, y: 10 }, { kind: 'longPress', durationMs: 3_000 }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(h.fake.methods()).not.toContain('longPress');
  });

  it('keeps a timed-out input in flight: the next attempt waits for the device command to settle', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    autoAdvanceTimers();
    let settled = false;
    // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly, advanced by fake timers
    h.fake.respond('tap', () => new Promise((resolve) => setTimeout(() => {
      settled = true;
      resolve({});
    }, 5_000)));
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, { ...operation(), timeoutMs: 2_000 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(settled).toBe(false);
    await h.handle.dispose(cleanup());
    await h.open();
    expect(settled).toBe(true);
  });

  it('bounds snapshot and screenshot reads by the operation budget while allowing slow reads that fit', async () => {
    const h = harness();
    await openHandle(h);
    const about = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } } as const;
    vi.useFakeTimers();
    try {
      // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly, advanced by fake timers
      h.fake.respond('snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 5_000)));
      const timedOut = h.handle.locate!(about, { ...operation(), timeoutMs: 1_000 });
      const timedOutCheck = expect(timedOut).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(1_000);
      await timedOutCheck;

      // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly, advanced by fake timers
      h.fake.respond('snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 3_000)));
      const fits = h.handle.locate!(about, { ...operation(), timeoutMs: 3_500 });
      const fitsCheck = expect(fits).resolves.toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3_000);
      await fitsCheck;

      h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
      // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly, advanced by fake timers
      h.fake.respond('screenshot', () => new Promise((resolve) => setTimeout(() => resolve({ data: new Uint8Array(), width: 0, height: 0, scale: 3, format: 'png' }), 5_000)));
      const shot = h.handle.artifacts!.screenshot({}, { ...operation(), timeoutMs: 1_000 });
      const shotCheck = expect(shot).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(1_000);
      await shotCheck;
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one budget across observe steps so screenshot cannot take a fresh budget', async () => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      // oxlint-disable-next-line e2e/no-test-sleep -- a fake device that answers slowly, advanced by fake timers
      h.fake.respond('snapshot', () => new Promise((resolve) => setTimeout(() => resolve({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 } }), 1_500)));
      let screenshots = 0;
      h.fake.respond('screenshot', () => {
        screenshots += 1;
        return new Promise(() => undefined);
      });
      const started = Date.now();
      const obs = h.handle.observe!({ pixels: true }, { ...operation(), timeoutMs: 2_000 });
      const assertion = expect(obs).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(2_000);
      await assertion;
      expect(screenshots).toBe(1);
      expect(Date.now() - started).toBe(2_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a snapshot when the operation aborts', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('snapshot', () => new Promise(() => undefined));
    const controller = new AbortController();
    const pending = h.handle.observe!({}, operation(controller.signal));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('location', () => {
  it('locates against a fresh snapshot and keeps observation ids valid', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    const [back] = await h.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    expect(back?.name).toBe('Back');
    await h.handle.perform!(back!.ref, { kind: 'tap' }, operation());
    await h.handle.perform!(about.ref, { kind: 'tap' }, operation());
    expect(h.fake.tapped()).toEqual(['Back', 'About']);
  });

  it('answers whether a located node is on the screen, and refuses for one with no bounds', async () => {
    const h = harness();
    h.fake.respond('snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { depth: 1, role: 'button', label: 'Unplaced', rect: NOWHERE },
        { depth: 1, role: 'button', label: 'Lower', rect: { x: 10, y: 600, width: 100, height: 40 } },
      ],
    }));
    await openHandle(h);
    const measure = async (label: string) => {
      const [node] = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: label, exact: true } } }, operation());
      const issued = h.fake.calls.length;
      try {
        return await h.handle.measureViewportIntersection!(node!.ref, operation());
      } finally {
        expect(h.fake.calls).toHaveLength(issued);
      }
    };
    expect(await measure('About')).toEqual({ intersects: true });
    expect(await measure('Lower')).toEqual({ intersects: true });
    expect(await measure('Password')).toEqual({ intersects: true });
    expect(await measure('Hidden')).toEqual({ intersects: false });
    await expect(measure('Unplaced')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('reports a located field empty while its hint shows, and a container by the text below it', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('snapshot', () => ANDROID_ID_SNAPSHOT);
    const [name] = await h.handle.locate!(testIdQuery('name'), operation());
    const [form] = await h.handle.locate!(testIdQuery('form'), operation());
    expect(name?.states?.empty).toBe(true);
    expect(form?.states?.empty).toBe(false);
  });
});

describe('Android coordinates', () => {
  const dp = (rect: { x: number; y: number; width: number; height: number }, density: number) => ({
    x: rect.x / density, y: rect.y / density, width: rect.width / density, height: rect.height / density,
  });
  const screen = (width: number, height: number, density: number, nodes: readonly NodeFixture[]) => ({
    nodes: [
      { depth: 0, role: 'android.widget.FrameLayout', rect: dp({ x: 0, y: 0, width, height }, density) },
      ...nodes,
    ],
    viewport: { width: width / density, height: height / density },
    unit: 'dp' as const,
    scale: density,
  });
  const screenshotOf = (h: Harness, width: number, height: number, scale = 1) =>
    shoot(h, encodePng({ width, height, channels: 3, pixels: new Uint8Array(width * height * 3).fill(255) }), { width, height, scale });
  const resolvedScale = ({ pixels, viewport }: EngineSnapshot) => pixels!.scale ?? decodePng(pixels!.data).width / viewport.width;
  const tapPad = (h: Harness) =>
    h.fake.respond('snapshot', () =>
      screen(1080, 2400, 2.625, [{ depth: 1, role: 'android.widget.Button', label: 'Pad', rect: dp({ x: 105, y: 1050, width: 630, height: 263 }, 2.625) }]),
    );

  it('reports element dp bounds, rounds screen viewport to whole dp, and sends swipe points unconverted', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    tapPad(h);

    const snapshot = await h.handle.observe!({}, operation());

    expect(named(snapshot.root, 'Pad').rect?.width).toBeCloseTo(240, 6);
    expect(snapshot.viewport).toEqual({ width: 411, height: 914 });

    await h.handle.performAt!({ x: 160, y: 450 }, { kind: 'swipeTo', target: { x: 40, y: 400 } }, operation());
    expect(h.fake.lastArgs('swipe')).toMatchObject({ from: { x: 160, y: 450 }, to: { x: 40, y: 400 } });
  });

  it('reads a landscape screenshot at the display density when the window beside a side navigation bar is narrower than the image', async () => {
    const h = harness({ platform: 'android' });
    screenshotOf(h, 2400, 1080, 2.625);
    await openHandle(h);
    h.fake.respond('snapshot', () => screen(2274, 1080, 2.625, []));

    const snapshot = await h.handle.observe!({ pixels: true }, operation());

    expect(snapshot.viewport).toEqual({ width: 866, height: 411 });
    expect(resolvedScale(snapshot)).toBe(2.625);
  });

  it('keeps physical pixel bounds and viewport with coordinates: px, and sends points as given', async () => {
    const h = harness({ platform: 'android', coordinates: 'px' });
    screenshotOf(h, 1080, 2400);
    await openHandle(h);
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 } },
        { depth: 1, role: 'android.widget.EditText', label: 'Password', secure: true, rect: { x: 0, y: 2100, width: 1080, height: 150 } },
        { depth: 1, role: 'android.widget.Button', label: 'Pad', rect: { x: 105, y: 1050, width: 630, height: 263 } },
      ],
      viewport: { width: 1080, height: 2400 },
      appBundleId: ANDROID_APP_PACKAGE,
    }));

    const snapshot = await h.handle.observe!({ pixels: true }, operation());
    expect(snapshot.viewport).toEqual({ width: 1080, height: 2400 });
    expect(named(snapshot.root, 'Pad').rect).toEqual({ x: 105, y: 1050, width: 630, height: 263 });
    expect(resolvedScale(snapshot)).toBe(1);

    await h.handle.performAt!({ x: 420, y: 1181 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('tap')).toEqual({ point: { x: 420, y: 1181 } });
    await h.handle.performAt!({ x: 420, y: 1181 }, { kind: 'swipeTo', target: { x: 105, y: 1050 } }, testCall());
    expect(h.fake.lastArgs('swipe')).toMatchObject({ from: { x: 420, y: 1181 }, to: { x: 105, y: 1050 } });
  });

  it('leaves out an edge-to-edge navigation bar at a fractional density, and keeps a wide popup that ends a pixel above the edge', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('snapshot', () => {
      const captured = screen(1080, 2400, 2.625, [
        { depth: 1, role: 'android.widget.Button', label: 'Pay', bundleId: ANDROID_APP_PACKAGE, rect: dp({ x: 100, y: 1000, width: 880, height: 150 }, 2.625) },
        { depth: 0, role: 'android.widget.FrameLayout', bundleId: 'com.android.systemui', rect: dp({ x: 0, y: 2304, width: 1080, height: 96 }, 2.625) },
        { depth: 1, role: 'android.widget.Button', label: 'Back', bundleId: 'com.android.systemui', rect: dp({ x: 100, y: 2304, width: 200, height: 96 }, 2.625) },
        { depth: 0, role: 'android.widget.FrameLayout', bundleId: 'com.android.systemui', rect: dp({ x: 0, y: 1900, width: 1080, height: 499 }, 2.625) },
        { depth: 1, role: 'android.widget.Button', label: 'Reply', bundleId: 'com.android.systemui', rect: dp({ x: 100, y: 2000, width: 300, height: 120 }, 2.625) },
      ]);
      return { ...captured, nodes: captured.nodes.map((node, index) => (index === 0 ? { ...node, bundleId: ANDROID_APP_PACKAGE } : node)) };
    });

    const snapshot = await h.handle.observe!({}, operation());

    const names = [...walk(snapshot.root)].map((node) => node.name).filter((name) => name !== undefined);
    expect(names).toContain('Pay');
    expect(names).toContain('Reply');
    expect(names).not.toContain('Back');
  });
});

describe('a screen the driver cannot read yet', () => {
  const ABOUT = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } } as const;
  const refuse = () => {
    throw unreadable();
  };

  it('fails a locate as retryable while the screen is unreadable, so polling waits, but fails observe and other snapshot errors', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('snapshot', refuse);
    await expect(h.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringContaining('no content to read yet') });
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toHaveLength(1);

    h.fake.respond('snapshot', () => ({ nodes: [] }));
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toEqual([]);

    h.fake.respond('snapshot', () => {
      throw new Refusal('ENGINE_FAILURE', 'adb went away');
    });
    await expect(h.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('does not take an unreadable screen for one without the element', async () => {
    const h = harness();
    await using context = await launch(h.engine, { timeout: 5_000 });
    await context.app.open();
    const about = context.screen.getByText('About');
    const missing = context.screen.getByText('Missing');
    for (const matches of [
      () => expectScreen(about).toHaveCount(0, { timeout: 300 }),
      () => expectScreen(about).toBeHidden({ timeout: 300 }),
    ]) {
      let unread = true;
      h.fake.respond('snapshot', () => {
        if (!unread) return SETTINGS_SNAPSHOT;
        unread = false;
        throw unreadable();
      });
      await expect(matches()).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
      expect(unread).toBe(false);
    }
    await expectScreen(missing).toHaveCount(0);
    await expectScreen(missing).toBeHidden();
  });

  it('never passes an absence on an Android screen whose windows do not answer', async () => {
    const h = harness({ platform: 'android' });
    await using context = await launch(h.engine, { timeout: 5_000 });
    await context.app.open();
    let reads = 0;
    h.fake.respond('snapshot', () => {
      reads += 1;
      throw new Refusal('ENGINE_FAILURE', 'snapshot: no window of the device answered, so the screen is off or its app is busy', { retryable: true });
    });
    const missing = context.screen.getByText('Missing');
    await expect(expectScreen(missing).toHaveCount(0, { timeout: 300 })).rejects.toThrow('no window of the device answered');
    await expect(expectScreen(missing).toBeHidden({ timeout: 300 })).rejects.toThrow('no window of the device answered');
    expect(reads).toBeGreaterThan(1);
  });

  it('fails a locate whose capture spent the budget with the reason, so the wait ends saying why', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    vi.useFakeTimers();
    try {
      h.fake.respond('snapshot', () => new Promise((_, reject) => setTimeout(() => reject(unreadable()), 600)));
      const located = h.handle.locate!(ABOUT, { ...operation(), timeoutMs: 1_000 });
      const settled = expect(located).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('no content to read yet') });
      await vi.advanceTimersByTimeAsync(600);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries an app that is not open yet only while launching after navigate, failing after a snapshot succeeds or after uninstall', async () => {
    const notRunning = () => {
      throw new Refusal('APP_NOT_OPEN', 'com.foo is not running');
    };
    const h = harness();
    await openHandle(h);
    await h.handle.navigate!({ url: 'myapp://orders/42' }, { ...operation(), origin: 'test' });
    h.fake.respond('snapshot', notRunning);
    await expect(h.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toHaveLength(1);
    h.fake.respond('snapshot', notRunning);
    await expect(h.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const uninstalled = harness();
    await openHandle(uninstalled);
    await uninstalled.surface.uninstallApp('com.example.app', operation());
    uninstalled.fake.respond('snapshot', notRunning);
    await expect(uninstalled.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});

describe('the trace', () => {
  it('emits a snapshot event on locate only when traced, with no extra snapshot, and reports device info', async () => {
    const h = harness({ device: 'iPhone 16' });
    h.fake.respond('openSession', () => ({ name: 'iPhone 16' }));
    await h.start();
    await h.open({ traced: true });
    await h.handle.openApp!(undefined, operation());
    expect(await h.handle.info!(operation())).toEqual({ platform: 'ios', device: 'iPhone 16' });
    const screens = (): EngineSnapshot[] => h.events.flatMap((event) => (event.type === 'snapshot' ? [event.snapshot] : []));
    await h.handle.observe!({}, operation());
    const snapshots = h.fake.calls.filter((call) => call.method === 'snapshot').length;
    await h.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    expect(h.fake.calls.filter((call) => call.method === 'snapshot')).toHaveLength(snapshots + 1);
    expect(screens()).toHaveLength(1);
    expect(named(screens()[0]!.root, 'Back').role).toBe('button');
    expect(screens()[0]!.location).toBe('app / General');

    const untraced = harness();
    await openHandle(untraced);
    await untraced.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    expect(untraced.events).toEqual([]);
  });
});
