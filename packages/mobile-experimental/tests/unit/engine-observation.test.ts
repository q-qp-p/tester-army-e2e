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

const pixelAt = (image: ReturnType<typeof decodePng>, x: number, y: number) =>
  [...image.pixels.subarray((y * image.width + x) * image.channels, (y * image.width + x) * image.channels + 3)];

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

  it('captures pixels on request, masks every secure node, normalizes status bar only for comparable shots, and degrades to tree-only on failure', async () => {
    const h = harness();
    const image = { width: 195, height: 422, channels: 4 as const, pixels: new Uint8Array(195 * 422 * 4).fill(255) };
    const png = encodePng(image);
    shoot(h, png);
    await openHandle(h);
    const snapshot = await h.handle.observe!({ pixels: true }, operation());
    expect(snapshot.pixels).toEqual({ mediaType: 'image/png', data: expect.any(Uint8Array) });
    expect(snapshot.maskedRegionCount).toBe(1);
    const decoded = decodePng(snapshot.pixels!.data);
    expect([decoded.width, decoded.height]).toEqual([195, 422]);
    const at = (x: number, y: number) => [...decoded.pixels.subarray((y * 195 + x) * 4, (y * 195 + x) * 4 + 3)];
    expect(at(100, 290 / 2)).toEqual([0, 0, 0]);
    expect(at(100, 240 / 2)).toEqual([255, 255, 255]);

    await h.handle.observe!({ pixels: true, comparable: true }, operation());
    expect(h.fake.of('screenshot')).toMatchObject([{ normalizeStatusBar: false }, { normalizeStatusBar: true }]);

    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
        { depth: 1, role: 'android.widget.EditText', label: 'Password', value: 'hunter2', secure: true, rect: { x: 0, y: 270, width: 390, height: 44 } },
      ],
    }));
    const android = await h.handle.observe!({ pixels: true }, operation());
    expect(android.maskedRegionCount).toBe(1);
    expect(named(android.root, 'Password')).toMatchObject({ role: 'textbox', inputPurpose: 'password', states: { secure: true } });
    expect(named(android.root, 'Password').value).toBeUndefined();
    const androidPixels = decodePng(android.pixels!.data);
    const androidAt = (x: number, y: number) => [...androidPixels.pixels.subarray((y * 195 + x) * 4, (y * 195 + x) * 4 + 3)];
    expect(androidAt(100, 290 / 2)).toEqual([0, 0, 0]);
    expect(androidAt(100, 240 / 2)).toEqual([255, 255, 255]);

    h.fake.respond('snapshot', () => SETTINGS_SNAPSHOT);
    h.fake.respond('screenshot', () => {
      throw new Refusal('ENGINE_FAILURE', 'screenshot failed');
    });
    const treeOnly = await h.handle.observe!({ pixels: true }, operation());
    expect(treeOnly.pixels).toBeUndefined();
    expect(treeOnly.maskedRegionCount).toBeUndefined();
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

  it('withholds the pixels of a screen with a secure field when the image cannot be read or decoded, or when a secure field has no bounds', async () => {
    const h = harness();
    const headerOnly = encodePng({ width: 195, height: 422, channels: 4, pixels: new Uint8Array(195 * 422 * 4) }).subarray(0, 33);
    await openHandle(h);
    for (const bytes of [new Uint8Array([1, 2, 3]), headerOnly]) {
      shoot(h, bytes);
      const observation = await h.handle.observe!({ pixels: true }, operation());
      expect(observation.pixels).toBeUndefined();
      expect(observation.maskedRegionCount).toBeUndefined();
      expect(observation.root.children).toHaveLength(1);
      await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    }
    h.fake.respond('screenshot', () => {
      throw new Error('screenshot failed');
    });
    h.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'application', label: 'Bank', rect: { x: 0, y: 0, width: 390, height: 844 } },
        { depth: 1, role: 'SecureTextField', label: 'PIN', secure: true, rect: NOWHERE },
      ],
    }));
    const screenshots = h.fake.of('screenshot').length;
    const unbounded = await h.handle.observe!({ pixels: true }, operation());
    expect(unbounded.pixels).toBeUndefined();
    expect(unbounded.maskedRegionCount).toBe(0);
    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ category: 'configuration', code: 'POLICY_DENIED' });
    expect(h.fake.of('screenshot')).toHaveLength(screenshots);
  });

  it('withholds the pixels of a cut tree, which may leave out a secure field, and keeps those of a small complete one', async () => {
    const h = harness();
    shoot(h, encodePng({ width: 195, height: 422, channels: 4, pixels: new Uint8Array(195 * 422 * 4).fill(255) }));
    await openHandle(h);
    const nodes = [{ depth: 0, role: 'Application', label: 'Bank' }];

    h.fake.respond('snapshot', () => ({ nodes, truncated: true }));
    const cut = await h.handle.observe!({ pixels: true }, operation());
    expect(cut).toMatchObject({ truncated: true, maskedRegionCount: 0 });
    expect(cut.pixels).toBeUndefined();
    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ category: 'configuration', code: 'POLICY_DENIED' });
    expect(h.fake.of('screenshot')).toEqual([]);

    h.fake.respond('snapshot', () => ({ nodes, truncated: false }));
    expect((await h.handle.observe!({ pixels: true }, operation())).pixels).toBeDefined();
    await expect(h.handle.artifacts!.screenshot({}, operation())).resolves.toBeInstanceOf(Blob);
  });

  it('masks a secure field that moves during a capture where a second one finds it, and withholds the image while it keeps moving', async () => {
    const h = harness();
    shoot(h, encodePng({ width: 195, height: 422, channels: 4, pixels: new Uint8Array(195 * 422 * 4).fill(255) }));
    await openHandle(h);
    let tops: number[] = [];
    const showAt = (...next: number[]): void => {
      tops = next;
      h.fake.respond('snapshot', () => ({
        nodes: [
          { depth: 0, role: 'Application', label: 'Bank', rect: { x: 0, y: 0, width: 390, height: 844 } },
          { depth: 1, role: 'SecureTextField', label: 'PIN', secure: true, rect: { x: 0, y: tops.length > 1 ? tops.shift() : tops[0], width: 390, height: 40 } },
        ],
      }));
    };
    const colors = (data: Uint8Array): number[][] => [120, 620].map((y) => pixelAt(decodePng(data), 100, y / 2));

    showAt(100, 600);
    const moved = await h.handle.observe!({ pixels: true }, operation());
    expect(moved.maskedRegionCount).toBe(1);
    expect(named(moved.root, 'PIN').rect).toMatchObject({ y: 600 });
    expect(colors(moved.pixels!.data)).toEqual([[255, 255, 255], [0, 0, 0]]);
    showAt(100, 600);
    const written = await h.handle.artifacts!.screenshot({}, operation());
    expect(colors(new Uint8Array(await written.arrayBuffer()))).toEqual([[255, 255, 255], [0, 0, 0]]);

    showAt(100, 300, 600);
    const moving = await h.handle.observe!({ pixels: true }, operation());
    expect(moving.pixels).toBeUndefined();
    const before = h.fake.of('screenshot').length;
    showAt(100, 300, 600);
    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('moved') });
    expect(h.fake.of('screenshot')).toHaveLength(before + 2);
  });

  it('masks both places of a secure field that moved by less than a dp around the image', async () => {
    const h = harness({ platform: 'android' });
    shoot(h, encodePng({ width: 1170, height: 2532, channels: 3, pixels: new Uint8Array(1170 * 2532 * 3).fill(255) }));
    await openHandle(h);
    let left = 10;
    h.fake.respond('snapshot', () => {
      const rect = { x: left, y: 100, width: 100, height: 40 };
      left = 10 + 2 / 3;
      return { scale: 3, nodes: [{ depth: 0, role: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } }, { depth: 1, role: 'android.widget.EditText', label: 'PIN', secure: true, rect }] };
    });
    const seen = await h.handle.observe!({ pixels: true }, operation());
    expect(seen.maskedRegionCount).toBe(1);
    const image = decodePng(seen.pixels!.data);
    expect([29, 30, 331, 332].map((x) => pixelAt(image, x, 360)[0])).toEqual([255, 0, 0, 255]);
  });

  it('masks a secure field that appears only while the image is taken, and withholds one that keeps coming and going', async () => {
    const h = harness();
    shoot(h, encodePng({ width: 195, height: 422, channels: 4, pixels: new Uint8Array(195 * 422 * 4).fill(255) }));
    await openHandle(h);
    const showSecure = (...next: boolean[]): void => {
      const app = { depth: 0, role: 'Application', label: 'Bank', rect: { x: 0, y: 0, width: 390, height: 844 } };
      const pin = { depth: 1, role: 'SecureTextField', label: 'PIN', secure: true, rect: { x: 0, y: 600, width: 390, height: 40 } };
      h.fake.respond('snapshot', () => {
        const isShown = next.length > 1 ? next.shift() : next[0];
        return { nodes: isShown === true ? [app, pin] : [app] };
      });
    };

    showSecure(false, true);
    const seen = await h.handle.observe!({ pixels: true }, operation());
    expect(seen.maskedRegionCount).toBe(1);
    expect(pixelAt(decodePng(seen.pixels!.data), 100, 310)).toEqual([0, 0, 0]);
    showSecure(false, true);
    const written = await h.handle.artifacts!.screenshot({}, operation());
    expect(pixelAt(decodePng(new Uint8Array(await written.arrayBuffer())), 100, 310)).toEqual([0, 0, 0]);

    showSecure(false, true, false);
    expect((await h.handle.observe!({ pixels: true }, operation())).pixels).toBeUndefined();
    showSecure(false, true, false);
    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('withheld') });
  });

  it('asks for the secure fields behind a modal screen with every screenshot, and masks them', async () => {
    const h = harness();
    shoot(h, encodePng({ width: 390, height: 844, channels: 3, pixels: new Uint8Array(390 * 844 * 3).fill(255) }));
    await openHandle(h);
    const hiddenSecure = [{ x: 20, y: 80, width: 300, height: 44 }];
    h.fake.respond('snapshot', (params) => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.slice(0, 1),
      ...(params.forScreenshot === true ? { hiddenSecure } : {}),
    }));

    const seen = await h.handle.observe!({ pixels: true }, operation());
    const shot = new Uint8Array(await (await h.handle.artifacts!.screenshot({}, operation())).arrayBuffer());

    expect(seen.maskedRegionCount).toBe(1);
    for (const image of [decodePng(seen.pixels!.data), decodePng(shot)]) {
      expect(pixelAt(image, 100, 100)).toEqual([0, 0, 0]);
      expect(pixelAt(image, 100, 300)).toEqual([255, 255, 255]);
    }

    hiddenSecure.push(NOWHERE);
    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('masks a secure field on a screenshot that came back turned 90 degrees from the screen', async () => {
    const h = harness();
    shoot(h, encodePng({ width: 130, height: 282, channels: 3, pixels: new Uint8Array(130 * 282 * 3).fill(200) }));
    h.fake.respond('snapshot', () => ({
      viewport: { width: 844, height: 390 },
      nodes: [
        { depth: 0, role: 'application', label: 'Bank', rect: { x: 0, y: 0, width: 844, height: 390 } },
        { depth: 1, role: 'SecureTextField', label: 'Password', secure: true, rect: { x: 100, y: 210, width: 300, height: 45 } },
      ],
    }));
    await openHandle(h);

    const capture = await h.handle.observe!({ pixels: true }, operation());
    expect(capture.maskedRegionCount).toBe(1);
    const shots = [capture.pixels!.data, new Uint8Array(await (await h.handle.artifacts!.screenshot({}, operation())).arrayBuffer())];
    for (const shot of shots) {
      const image = decodePng(shot);
      const at = (x: number, y: number) => [...image.pixels.subarray((y * image.width + x) * image.channels, (y * image.width + x) * image.channels + 3)];
      expect(at(50, 80)).toEqual([0, 0, 0]);
      expect(at(75, 200)).toEqual([0, 0, 0]);
      expect(at(50, 200)).toEqual([200, 200, 200]);
      expect(at(75, 80)).toEqual([200, 200, 200]);
      expect(at(20, 77)).toEqual([200, 200, 200]);
    }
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
  const passwordAt = (h: Harness, width: number, height: number, density: number, rect: { x: number; y: number; width: number; height: number }) =>
    h.fake.respond('snapshot', () =>
      screen(width, height, density, [{ depth: 1, role: 'android.widget.EditText', label: 'Password', secure: true, rect: dp(rect, density) }]),
    );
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

  it('masks a secure field at density scale on full-display and taller system-bar captures', async () => {
    const h = harness({ platform: 'android' });
    screenshotOf(h, 1080, 2400, 2.625);
    await openHandle(h);
    passwordAt(h, 1080, 2400, 2.625, { x: 0, y: 2100, width: 1080, height: 150 });

    const full = await h.handle.observe!({ pixels: true }, operation());
    expect(full.maskedRegionCount).toBe(1);
    const decoded = decodePng(full.pixels!.data);
    expect(pixelAt(decoded, 540, 2100)).toEqual([0, 0, 0]);
    expect(pixelAt(decoded, 540, 2249)).toEqual([0, 0, 0]);
    expect(pixelAt(decoded, 540, 2090)).toEqual([255, 255, 255]);
    expect(pixelAt(decoded, 540, 2260)).toEqual([255, 255, 255]);
    const scale = resolvedScale(full);
    expect(scale).toBe(2.625);
    expect({ width: Math.round(decoded.width / scale), height: Math.round(decoded.height / scale) }).toEqual({ width: 411, height: 914 });

    passwordAt(h, 1080, 2274, 2.625, { x: 0, y: 1500, width: 1080, height: 150 });
    const barObs = await h.handle.observe!({ pixels: true }, operation());
    const barShot = decodePng(new Uint8Array(await (await h.handle.artifacts!.screenshot({}, operation())).arrayBuffer()));
    expect(barObs.maskedRegionCount).toBe(1);
    for (const image of [decodePng(barObs.pixels!.data), barShot]) {
      expect(pixelAt(image, 540, 1500)).toEqual([0, 0, 0]);
      expect(pixelAt(image, 540, 1649)).toEqual([0, 0, 0]);
      expect(pixelAt(image, 540, 1490)).toEqual([255, 255, 255]);
      expect(pixelAt(image, 540, 1660)).toEqual([255, 255, 255]);
    }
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

  it('withholds a screenshot with a secure field when image geometry does not match the screen', async () => {
    const sideBar = harness({ platform: 'android' });
    screenshotOf(sideBar, 2400, 1080, 2.625);
    await openHandle(sideBar);
    passwordAt(sideBar, 2274, 1080, 2.625, { x: 600, y: 500, width: 800, height: 100 });
    await expect(sideBar.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('size doesn\'t match the screen'),
    });
    const sideBarObs = await sideBar.handle.observe!({ pixels: true }, operation());
    expect(sideBarObs.pixels).toBeUndefined();
    expect(sideBarObs.maskedRegionCount).toBe(0);

    const undersized = harness({ platform: 'android', coordinates: 'px' });
    screenshotOf(undersized, 1080, 2400);
    await openHandle(undersized);
    undersized.fake.respond('snapshot', () => ({
      nodes: [
        { depth: 0, role: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 2400, height: 1080 } },
        { depth: 1, role: 'android.widget.EditText', label: 'Password', secure: true, rect: { x: 600, y: 500, width: 800, height: 100 } },
      ],
      viewport: { width: 2400, height: 1080 },
      appBundleId: ANDROID_APP_PACKAGE,
    }));
    await expect(undersized.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const undersizedObs = await undersized.handle.observe!({ pixels: true }, operation());
    expect(undersizedObs.pixels).toBeUndefined();
    expect(undersizedObs.maskedRegionCount).toBe(0);
  });

  it('withholds a screenshot with a secure field when the display density changed between the capture and the screenshot', async () => {
    const h = harness({ platform: 'android' });
    screenshotOf(h, 1080, 2400, 3);
    await openHandle(h);
    passwordAt(h, 1080, 2400, 2.625, { x: 0, y: 1500, width: 1080, height: 150 });

    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringMatching(/display density changed/),
    });
    const snapshot = await h.handle.observe!({ pixels: true }, operation());
    expect(snapshot.pixels).toBeUndefined();
    expect(snapshot.maskedRegionCount).toBe(0);
  });

  it('keeps physical pixel bounds and viewport with coordinates: px, sends points as given, and masks secure fields', async () => {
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
    expect(snapshot.maskedRegionCount).toBe(1);
    const decoded = decodePng(snapshot.pixels!.data);
    expect([decoded.width, decoded.height, resolvedScale(snapshot)]).toEqual([1080, 2400, 1]);
    expect(pixelAt(decoded, 540, 2100)).toEqual([0, 0, 0]);
    expect(pixelAt(decoded, 540, 2249)).toEqual([0, 0, 0]);
    expect(pixelAt(decoded, 540, 2090)).toEqual([255, 255, 255]);
    expect(pixelAt(decoded, 540, 2260)).toEqual([255, 255, 255]);
    const written = decodePng(new Uint8Array(await (await h.handle.artifacts!.screenshot({}, operation())).arrayBuffer()));
    expect(pixelAt(written, 540, 2100)).toEqual([0, 0, 0]);
    expect(pixelAt(written, 540, 2090)).toEqual([255, 255, 255]);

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
