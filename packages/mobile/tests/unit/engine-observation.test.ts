import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from 'agent-device';
import { decodePng, encodePng } from '../helpers/png.ts';
import type { EngineSnapshot, EngineCall } from '@e2e-dev/core/engine';
import type { RawNode } from '../../src/nodes.ts';
import { ORIGIN_UNKNOWN_BOUNDS, ORIGIN_WARNING } from '../../src/errors.ts';
import { ANDROID_APP_PACKAGE, ANDROID_ID_SNAPSHOT, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/fake-client.ts';
import { cleanup, harness, openHandle, keyboardOn, operation, testCall, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, named, observed, testIdQuery, walk } from '../helpers/engine.ts';

afterEach(() => {
  vi.useRealTimers();
});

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
    expect(h.fake.lastArgs('capture.snapshot')).toEqual({ interactiveOnly: false });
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
    expect(interactive.fake.lastArgs('capture.snapshot')).toEqual({ interactiveOnly: true });
  });

  it.each(['com.example.app', 'com.example.app.pr123'])('locates a screen of the app under test on `app` when its bundle id is %s, and any other app on its own id', async (bundleId) => {
    const h = harness({ bundleId });
    h.fake.respond('apps.open', () => ({ session: 's', appName: 'Example', appBundleId: bundleId, identifiers: {} }));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appName: 'Example', appBundleId: bundleId }));
    await openHandle(h);
    expect((await h.handle.observe!({}, operation())).location).toBe('app / General');

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    expect((await h.handle.observe!({}, operation())).location).toBe('com.apple.Preferences / General');
  });

  it('locates a screen of the build installed from app.appPath on `app`', async () => {
    const h = harness({ appPath: './build/App.app' }, false);
    h.fake.respond('apps.install', () => ({ app: './build/App.app', appPath: '/project/build/App.app', platform: 'ios', bundleId: 'com.example.app', identifiers: {} }));
    h.fake.respond('apps.open', () => ({ session: 's', appName: 'Example', appBundleId: 'com.example.app', identifiers: {} }));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appName: 'Example', appBundleId: 'com.example.app' }));
    await h.start();
    await h.open();
    await h.surface.installApp(undefined, {}, new AbortController().signal);
    await h.handle.openApp!(undefined, operation());
    expect((await h.handle.observe!({}, operation())).location).toBe('app / General');
  });

  it('keeps `app` on the build under test when another build takes over its display name', async () => {
    const h = harness({ bundleId: 'Example' });
    await openHandle(h);
    h.fake.respond('apps.open', () => ({ appName: 'Example', appBundleId: 'com.example.pr' }));
    await h.handle.openApp!(undefined, operation());
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appName: 'Other', appBundleId: 'Example' }));
    expect((await h.handle.observe!({}, operation())).location).toBe('Example / General');

    h.fake.respond('apps.open', () => ({ appName: 'Example', appBundleId: 'com.example.store' }));
    await h.handle.openApp!({ app: 'com.example.store' }, operation());

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appName: 'Example', appBundleId: 'com.example.store' }));
    expect((await h.handle.observe!({}, operation())).location).toBe('com.example.store / General');
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, appName: 'Example', appBundleId: 'com.example.pr' }));
    expect((await h.handle.observe!({}, operation())).location).toBe('app / General');
  });

  it('retries sparse snapshots and flags trees agent-device cut or left sparse as truncated', async () => {
    const h = harness();
    await openHandle(h);
    expect((await h.handle.observe!({}, operation())).truncated).toBeUndefined();

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, truncated: true }));
    expect((await h.handle.observe!({}, operation())).truncated).toBe(true);

    vi.useFakeTimers();
    try {
      let calls = 0;
      h.fake.respond('capture.snapshot', () => {
        calls += 1;
        return calls < 2 ? { nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' } } : SETTINGS_SNAPSHOT;
      });
      const recovered = h.handle.observe!({}, operation());
      await vi.advanceTimersByTimeAsync(1_200);
      const snapshot = await recovered;
      expect(calls).toBe(2);
      expect([...walk(snapshot.root)]).toHaveLength(11);
      expect(snapshot.truncated).toBeUndefined();

      calls = 0;
      h.fake.respond('capture.snapshot', () => {
        calls += 1;
        return { nodes: [{ ref: '@e1', type: 'application' }], snapshotQuality: { state: 'sparse' } };
      });
      const pending = h.handle.observe!({}, operation());
      await vi.advanceTimersByTimeAsync(4_200);
      const sparse = await pending;
      expect(calls).toBe(3);
      expect([...walk(sparse.root)]).toHaveLength(1);
      expect(sparse.truncated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves viewport from published size or tree, keeps it for a shrunk app, and follows rotation and resize', async () => {
    const published = harness();
    published.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 402, height: 874 } }));
    await openHandle(published);
    expect((await published.handle.observe!({}, operation())).viewport).toEqual({ width: 402, height: 874 });
    expect(published.fake.methods()).not.toContain('capture.screenshot');

    const screen = { logicalWidth: 390, logicalHeight: 844, width: 1170, height: 2532, pixelDensity: 3 };
    const shrunk = { ...SETTINGS_SNAPSHOT, viewport: { width: 130, height: 281.33 }, snapshotQuality: { state: 'healthy' } };
    const h = harness();
    h.fake.respond('capture.screenshot', () => screen);
    await openHandle(h);
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 390, height: 844 });
    expect(h.fake.methods()).not.toContain('capture.screenshot');
    h.fake.respond('capture.snapshot', () => shrunk);
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 390, height: 844 });
    expect(h.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(1);

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 844, height: 390 } }));
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 844, height: 390 });
    expect(h.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(1);

    h.fake.respond('capture.screenshot', () => ({ logicalWidth: 402, logicalHeight: 874 }));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 402, height: 874 } }));
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 402, height: 874 });
    h.fake.respond('capture.screenshot', () => ({ width: 1125, height: 2001 }));
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, viewport: { width: 375, height: 667 } }));
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 375, height: 667 });
  });

  it('reports known keyboard readings even when the tree has no key nodes', async () => {
    const h = harness();
    await openHandle(h);
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBeUndefined();

    const frame = { x: 0, y: 583, width: 390, height: 261 };
    for (const keyboard of [
      { kind: 'visible', frame },
      { kind: 'derived', derivation: 'docked-tree', frame },
      { kind: 'visibility-only', visible: true },
      { kind: 'tree-rejected', derivation: 'docked-tree', visible: true },
    ]) {
      h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard }));
      expect((await h.handle.observe!({}, operation())).keyboardVisible).toBe(true);
    }

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'absent' } }));
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBe(false);

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, keyboard: { kind: 'unmeasurable', reason: 'keyboard-frame-query-timeout' } }));
    expect((await h.handle.observe!({}, operation())).keyboardVisible).toBeUndefined();
  });

  it('reports a closed app before launch and handles missing sessions after launch', async () => {
    const free = harness({}, false);
    free.fake.respond('capture.snapshot', () => {
      throw new AppError('SESSION_NOT_FOUND', 'No active app session');
    });
    free.fake.respond('capture.screenshot', () => ({ logicalWidth: 390, logicalHeight: 844, width: 1170, height: 2532, pixelDensity: 3 }));
    await openHandle(free);
    await expect(free.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    free.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await free.surface.openApp('Settings', {}, operation().signal);
    free.fake.respond('capture.snapshot', () => {
      throw new AppError('SESSION_NOT_FOUND', 'No active app session');
    });
    const empty = await free.handle.observe!({}, operation());
    expect(empty).toEqual({
      location: 'com.apple.Preferences',
      root: { ref: { id: 'root', revision: '' }, role: 'screen', rect: { x: 0, y: 0, width: 390, height: 844 } },
      viewport: { width: 390, height: 844 },
    });
    await free.handle.observe!({}, operation());
    expect(free.fake.methods().filter((method) => method === 'capture.screenshot')).toHaveLength(1);

    const blind = harness({}, false);
    blind.fake.respond('capture.snapshot', () => ({ nodes: [] }));
    blind.fake.respond('capture.screenshot', () => ({}));
    await openHandle(blind);
    await blind.surface.openApp('Settings', {}, operation().signal);
    await expect(blind.handle.observe!({}, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('viewport is unknown'),
    });

    const pinned = harness();
    await openHandle(pinned);
    pinned.fake.respond('capture.snapshot', () => {
      throw new AppError('SESSION_NOT_FOUND', 'No active app session');
    });
    await expect(pinned.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('captures pixels on request as the device drew them, normalizes status bar only for comparable shots, and degrades to tree-only on failure', async () => {
    const h = harness();
    const image = { width: 195, height: 422, channels: 4 as const, pixels: new Uint8Array(195 * 422 * 4).fill(255) };
    const png = encodePng(image);
    const normalizeArgs: unknown[] = [];
    h.fake.respond('capture.screenshot', (args) => {
      normalizeArgs.push((args as { normalizeStatusBar?: boolean }).normalizeStatusBar);
      writeFileSync((args as { path: string }).path, png);
      return { path: (args as { path: string }).path };
    });
    await openHandle(h);
    const snapshot = await h.handle.observe!({ pixels: true }, operation());
    expect(snapshot.pixels).toEqual({ mediaType: 'image/png', data: expect.any(Uint8Array) });
    expect(Buffer.compare(snapshot.pixels!.data, png)).toBe(0);

    await h.handle.observe!({ pixels: true, comparable: true }, operation());
    expect(normalizeArgs).toEqual([undefined, true]);

    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 390, height: 844 } },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', value: 'hunter2', password: true, rect: { x: 0, y: 270, width: 390, height: 44 } },
      ],
    }));
    const android = await h.handle.observe!({ pixels: true }, operation());
    expect(android.pixels).toBeDefined();
    expect(named(android.root, 'Password')).toMatchObject({ role: 'textbox', inputPurpose: 'password', states: { secure: true } });
    expect(named(android.root, 'Password').value).toBeUndefined();

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    h.fake.respond('capture.screenshot', () => {
      throw new AppError('COMMAND_FAILED', 'screenshot failed');
    });
    const treeOnly = await h.handle.observe!({ pixels: true }, operation());
    expect(treeOnly.pixels).toBeUndefined();
    expect(treeOnly.root.children).toHaveLength(1);
  });

  const INPUTS: ReadonlyArray<readonly [string, string, (h: Harness, op: EngineCall) => Promise<unknown>]> = [
    ['tap', 'interactions.press', async (h, op) => h.handle.perform!((await observed(h, 'About')).ref, { kind: 'tap' }, op)],
    ['screen swipe', 'interactions.pan', async (h, op) => h.handle.perform!((await h.handle.observe!({}, operation())).root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, op)],
    ['open link', 'apps.open', (h, op) => h.handle.navigate!({ url: 'https://example.com/orders/42' }, op)],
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
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: SETTINGS_NODES.map((node) => (node.label === 'About' && node.type === 'cell' ? { ...node, rect: { x: 0, y: 400, width: 390, height: 44 } } : node)),
    }));
    const moved = await observed(h, 'About');
    h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 3_000)));
    const presses = (): number => h.fake.methods().filter((method) => method === 'interactions.press').length;
    const before = presses();
    await expect(h.handle.perform!(moved.ref, { kind: 'tap' }, { ...operation(), origin: 'test', timeoutMs: 2_000 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(presses()).toBe(before);

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    const field = await observed(h, 'Search');
    h.fake.respond('interactions.press', () => new Promise((resolve) => setTimeout(() => resolve({}), 200)));
    await expect(h.handle.perform!(field.ref, { kind: 'press', key: 'a' }, { ...operation(), timeoutMs: 100 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
    expect(h.fake.methods()).not.toContain('interactions.type');
  });

  it('refuses a long press that holds longer than its timeout leaves, before sending it', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    const op = { ...operation(), origin: 'test' as const, timeoutMs: 2_000 };
    await expect(h.handle.perform!(about.ref, { kind: 'longPress', durationMs: 3_000 }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    await expect(h.handle.performAt!({ x: 10, y: 10 }, { kind: 'longPress', durationMs: 3_000 }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(h.fake.methods()).not.toContain('interactions.longPress');
  });

  it('keeps a timed-out input in flight: the next attempt waits for the device command to settle', async () => {
    const h = harness();
    await openHandle(h);
    const about = await observed(h, 'About');
    autoAdvanceTimers();
    let settled = false;
    h.fake.respond('interactions.press', () => new Promise((resolve) => setTimeout(() => {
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
      h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 5_000)));
      const timedOut = h.handle.locate!(about, { ...operation(), timeoutMs: 1_000 });
      const timedOutCheck = expect(timedOut).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(1_000);
      await timedOutCheck;

      h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve(SETTINGS_SNAPSHOT), 3_000)));
      const fits = h.handle.locate!(about, { ...operation(), timeoutMs: 3_500 });
      const fitsCheck = expect(fits).resolves.toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3_000);
      await fitsCheck;

      h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
      h.fake.respond('capture.screenshot', () => new Promise((resolve) => setTimeout(() => resolve({ path: '' }), 5_000)));
      const shot = h.handle.artifacts!.screenshot({}, { ...operation(), timeoutMs: 1_000 });
      const shotCheck = expect(shot).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(1_000);
      await shotCheck;
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a sparse capture when the budget cannot fit a retry, instead of timing out', async () => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      let snapshots = 0;
      h.fake.respond('capture.snapshot', () => {
        snapshots += 1;
        return Promise.resolve({ nodes: [], snapshotQuality: { state: 'sparse' } });
      });
      const read = h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } }, { ...operation(), timeoutMs: 500 });
      const assertion = expect(read).resolves.toEqual([]);
      await vi.advanceTimersByTimeAsync(1_500);
      await assertion;
      expect(snapshots).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one budget across observe steps so screenshot cannot take a fresh budget', async () => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      h.fake.respond('capture.snapshot', () => new Promise((resolve) => setTimeout(() => resolve({ ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 } }), 1_500)));
      let screenshots = 0;
      h.fake.respond('capture.screenshot', () => {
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

  it('bounds the snapshots of a keyboard dismissal by its budget, and reports one cut off after the drag as possibly committed', async () => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      h.fake.respond('command.keyboard', () => {
        throw new AppError('UNSUPPORTED_OPERATION', 'Unable to dismiss the iOS keyboard: the keyboard exposes no dismiss key');
      });
      const keyboardUp = { ...SETTINGS_SNAPSHOT, viewport: { width: 390, height: 844 }, keyboard: { kind: 'visible', frame: { x: 0, y: 583, width: 390, height: 261 } } };
      let snapshots = 0;
      h.fake.respond('capture.snapshot', () => (snapshots++ === 0 ? keyboardUp : new Promise(() => undefined)));
      const dismiss = h.handle.keyboard!.dismiss!({ ...operation(), timeoutMs: 1_000 });
      const assertion = expect(dismiss).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(h.fake.calls.filter((call) => call.method === 'interactions.swipe')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes no second snapshot for a capture the budget abandoned', async () => {
    const h = harness();
    await openHandle(h);
    vi.useFakeTimers();
    try {
      let snapshots = 0;
      const presentationFailure = () =>
        new AppError('COMMAND_FAILED', 'regular iOS snapshot presentation requires a valid viewport', { reason: 'invalid-viewport' });
      h.fake.respond('capture.snapshot', () => {
        snapshots += 1;
        return new Promise((_, reject) => setTimeout(() => reject(presentationFailure()), 1_500));
      });
      const about = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } } as const;
      const read = h.handle.locate!(about, { ...operation(), timeoutMs: 1_000 });
      const assertion = expect(read).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(3_000);
      await assertion;
      expect(snapshots).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a snapshot when the operation aborts', async () => {
    const h = harness();
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => new Promise(() => undefined));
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
    expect(h.fake.calls.filter((call) => call.method === 'interactions.press').map((call) => call.args)).toEqual([
      { ref: '@e3', settle: true, settleQuietMs: 150 },
      { ref: '@e4', settle: true, settleQuietMs: 150 },
    ]);
  });

  it('answers whether a located node is on the screen, never the share agent-device clipped away', async () => {
    const h = harness();
    h.fake.respond('capture.snapshot', () => ({
      ...SETTINGS_SNAPSHOT,
      nodes: [
        ...SETTINGS_NODES,
        { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Unplaced' },
        { ref: '@e12', index: 12, parentIndex: 0, depth: 1, type: 'button', label: 'Lower', rect: { x: 10, y: 600, width: 100, height: 40 } },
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

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, warnings: [ORIGIN_WARNING] }));
    const [hidden] = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Hidden', exact: true } } }, operation());
    await expect(h.handle.measureViewportIntersection!(hidden!.ref, operation())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining(ORIGIN_UNKNOWN_BOUNDS),
    });
  });

  it('measures against a resized screen once the device confirms it, without waiting for an observe', async () => {
    const h = harness();
    await openHandle(h);
    const below = { ref: '@e11', index: 11, parentIndex: 0, depth: 1, type: 'button', label: 'Below', rect: { x: 10, y: 850, width: 100, height: 20 } };
    const locateBelow = async () => {
      const [node] = await h.handle.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Below', exact: true } } }, operation());
      return h.handle.measureViewportIntersection!(node!.ref, operation());
    };
    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, below] }));
    expect(await locateBelow()).toEqual({ intersects: false });

    h.fake.respond('capture.snapshot', () => ({ ...SETTINGS_SNAPSHOT, nodes: [...SETTINGS_NODES, below], viewport: { width: 402, height: 874 } }));
    h.fake.respond('capture.screenshot', () => ({ logicalWidth: 402, logicalHeight: 874 }));
    expect(await locateBelow()).toEqual({ intersects: true });
  });

  it('reports a located field empty while its hint shows, and a container by the text below it', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ANDROID_ID_SNAPSHOT);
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
  const screen = (width: number, height: number, density: number, nodes: readonly RawNode[]) => ({
    nodes: [
      { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: dp({ x: 0, y: 0, width, height }, density) },
      ...nodes,
    ],
    viewport: { width: width / density, height: height / density },
    coordinates: { unit: 'dp' as const, pixelDensity: density },
  });
  const screenshotOf = (h: Harness, width: number, height: number, density?: number) =>
    h.fake.respond('capture.screenshot', (args) => {
      writeFileSync((args as { path: string }).path, encodePng({ width, height, channels: 3, pixels: new Uint8Array(width * height * 3).fill(255) }));
      return { path: (args as { path: string }).path, ...(density === undefined ? {} : { coordinates: { unit: 'dp' as const, pixelDensity: density } }) };
    });
  const resolvedScale = ({ pixels, viewport }: EngineSnapshot) => pixels!.scale ?? decodePng(pixels!.data).width / viewport.width;

  const tapPad = (h: Harness) =>
    h.fake.respond('capture.snapshot', () =>
      screen(1080, 2400, 2.625, [{ ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Pad', rect: dp({ x: 105, y: 1050, width: 630, height: 263 }, 2.625) }]),
    );
  const namesPixelsOption = expect.stringContaining("mobile({ platform: 'android', coordinates: 'px' })");

  it('reports element dp bounds, rounds screen viewport to whole dp, and sends swipe points unconverted', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    tapPad(h);

    const snapshot = await h.handle.observe!({}, operation());

    expect(named(snapshot.root, 'Pad').rect?.width).toBeCloseTo(240, 6);
    expect(snapshot.viewport).toEqual({ width: 411, height: 914 });

    await h.handle.performAt!({ x: 160, y: 450 }, { kind: 'swipeTo', target: { x: 40, y: 400 } }, operation());
    expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 160, y: 450 }, to: { x: 40, y: 400 } });
  });

  it('keeps the known screen size for observations and screen scrolls when a later capture reports no screen bounds and shows only a dialog', async () => {
    const h = harness({ platform: 'android', settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => screen(1080, 2400, 2.625, []));
    const snapshot = await h.handle.observe!({}, operation());
    expect(snapshot.viewport).toEqual({ width: 411, height: 914 });

    h.fake.respond('capture.snapshot', () => ({
      nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', label: 'Dialog', rect: { x: 55, y: 357, width: 300, height: 200 } }],
      coordinates: { unit: 'dp' as const, pixelDensity: 2.625 },
    }));

    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 411, height: 914 });
    expect((await h.handle.observe!({}, operation())).viewport).toEqual({ width: 411, height: 914 });

    await h.handle.perform!(snapshot.root.ref, { kind: 'scrollTo', edge: 'bottom' }, testCall());
    const { from, to } = h.fake.lastArgs('interactions.swipe') as { from: { x: number; y: number }; to: { x: number; y: number } };
    expect(Math.max(from.y, to.y)).toBeGreaterThan(557);
    expect(Math.max(from.y, to.y)).toBeLessThan(914);
  });

  it('adopts and traces rotated screen sizes for both unbounded and reported captures', async () => {
    const buttons = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } } as const;
    const viewportsOf = (h: Harness) => h.events.flatMap((event) => (event.type === 'snapshot' ? [event.snapshot.viewport] : []));

    const unbounded = harness({ platform: 'android' });
    await unbounded.start();
    await unbounded.open({ traced: true });
    await unbounded.handle.openApp!(undefined, operation());
    const withoutBounds = (width: number, height: number) => () => ({
      nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width, height } }],
      coordinates: { unit: 'dp' as const, pixelDensity: 2.625 },
    });
    unbounded.fake.respond('capture.snapshot', withoutBounds(411, 914));
    await unbounded.handle.locate!(buttons, operation());
    unbounded.fake.respond('capture.snapshot', withoutBounds(914, 411));
    await unbounded.handle.locate!(buttons, operation());
    expect(viewportsOf(unbounded)).toEqual([{ width: 411, height: 914 }, { width: 914, height: 411 }]);
    expect((await unbounded.handle.observe!({}, operation())).viewport).toEqual({ width: 914, height: 411 });

    const reported = harness({ platform: 'android' });
    await reported.start();
    await reported.open({ traced: true });
    await reported.handle.openApp!(undefined, operation());
    reported.fake.respond('capture.snapshot', () => screen(1080, 2274, 2.625, []));
    await reported.handle.locate!(buttons, operation());
    reported.fake.respond('capture.snapshot', () => screen(2274, 954, 2.625, []));
    await reported.handle.locate!(buttons, operation());
    expect(viewportsOf(reported)).toEqual([{ width: 411, height: 866 }, { width: 866, height: 363 }]);
  });

  it('reads a landscape screenshot at the display density when the window beside a side navigation bar is narrower than the image', async () => {
    const h = harness({ platform: 'android' });
    screenshotOf(h, 2400, 1080, 2.625);
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => screen(2274, 1080, 2.625, []));

    const snapshot = await h.handle.observe!({ pixels: true }, operation());

    expect(snapshot.viewport).toEqual({ width: 866, height: 411 });
    expect(resolvedScale(snapshot)).toBe(2.625);
  });

  it('observes without pixels on a device whose backend takes no screenshot', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => screen(1080, 2400, 2.625, []));
    h.fake.respond('capture.screenshot', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'screenshot is not supported by this backend');
    });

    const snapshot = await h.handle.observe!({ pixels: true }, operation());

    expect(snapshot.pixels).toBeUndefined();
    expect(snapshot.viewport).toEqual({ width: 411, height: 914 });
  });

  it('fails an observation, a locate, a screenshot, and an observation with pixels as UNSUPPORTED_CAPABILITY that names coordinates: px when agent-device reads no display density', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({
      nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 } }],
      viewport: { width: 1080, height: 2400 },
      coordinates: { unit: 'px' as const },
    }));
    h.fake.respond('capture.screenshot', () => ({ coordinates: { unit: 'px' as const } }));
    const refused = { code: 'UNSUPPORTED_CAPABILITY', message: namesPixelsOption };

    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject(refused);
    await expect(h.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation())).rejects.toMatchObject(refused);

    h.fake.respond('capture.snapshot', () => screen(1080, 2400, 2.625, []));

    await expect(h.handle.artifacts!.screenshot({}, operation())).rejects.toMatchObject(refused);
    await expect(h.handle.observe!({ pixels: true }, operation())).rejects.toMatchObject(refused);
  });

  it('keeps physical pixel bounds and viewport with coordinates: px, and sends points as given', async () => {
    const h = harness({ platform: 'android', coordinates: 'px' });
    screenshotOf(h, 1080, 2400);
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => ({
      nodes: [
        { ref: 'e1', index: 0, depth: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 } },
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.EditText', label: 'Password', password: true, rect: { x: 0, y: 2100, width: 1080, height: 150 } },
        { ref: 'e3', index: 2, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Pad', rect: { x: 105, y: 1050, width: 630, height: 263 } },
      ],
      viewport: { width: 1080, height: 2400 },
      appBundleId: ANDROID_APP_PACKAGE,
    }));

    const snapshot = await h.handle.observe!({ pixels: true }, operation());
    expect(snapshot.viewport).toEqual({ width: 1080, height: 2400 });
    expect(named(snapshot.root, 'Pad').rect).toEqual({ x: 105, y: 1050, width: 630, height: 263 });
    expect(resolvedScale(snapshot)).toBe(1);

    await h.handle.performAt!({ x: 420, y: 1181 }, { kind: 'tap' }, testCall());
    expect(h.fake.lastArgs('interactions.press')).toMatchObject({ x: 420, y: 1181 });
    await h.handle.performAt!({ x: 420, y: 1181 }, { kind: 'swipeTo', target: { x: 105, y: 1050 } }, testCall());
    expect(h.fake.lastArgs('interactions.swipe')).toMatchObject({ from: { x: 420, y: 1181 }, to: { x: 105, y: 1050 } });
  });

  const gestureHint = 'Use the coordinate units snapshot reports: points on Apple platforms, physical pixels on Android (dp under coordinateUnit dp), not screenshot pixels. Move the gesture away from the edge or reduce its translation, scale, or rotation.';
  const outOfBounds = (density: number, top = 0) => () => {
    throw new AppError('INVALID_ARGS', `Gesture point (399, 2415) is outside the usable area of the 1080x${2400 - top} viewport`, {
      reason: 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS',
      viewport: { x: 0, y: top / density, width: 1080 / density, height: (2400 - top) / density },
      sample: { offsetMs: 100, point: { x: 399 / density, y: 2415 / density } },
      coordinates: { unit: 'dp', pixelDensity: density },
      hint: gestureHint,
    });
  };
  const testHint = 'Use the density-independent pixels (dp) the screen reports, not screenshot pixels, and move the gesture away from the edge.';
  const densityUnknown = () => {
    throw new AppError('UNSUPPORTED_OPERATION', 'No display density could be read for this request, so its dp coordinates cannot be converted.', {
      reason: 'coordinate_unit_density_unknown',
      dispatched: 'no',
      coordinates: { unit: 'px' },
      hint: 'This device answered no density read. Send coordinateDensity with the pixelDensity of an earlier coordinates label, or send this request with coordinateUnit native and physical pixels.',
    });
  };

  it.each([
    {
      refusal: 'in dp, to a test',
      refuse: outOfBounds(2.625),
      call: testCall,
      message: `Gesture point (152, 920) is outside the usable area of the 411.43x914.29 dp viewport. Hint: Nothing was sent. ${testHint}`,
    },
    {
      refusal: 'in dp, to the agent',
      refuse: outOfBounds(2.625),
      call: operation,
      message: 'Gesture point (152, 920) is outside the usable area of the 411.43x914.29 dp viewport. Hint: Nothing was sent. Choose a point farther inside the screenshot, away from its edges.',
    },
    {
      refusal: 'in dp below a status bar, naming where its area starts',
      refuse: outOfBounds(2.625, 63),
      call: testCall,
      message: `Gesture point (152, 920) is outside the usable area of the 411.43x890.29 dp viewport at (0, 24). Hint: Nothing was sent. ${testHint}`,
    },
    {
      refusal: 'in dp below a viewport cut by the open keyboard',
      refuse: () => {
        throw new AppError('INVALID_ARGS', 'Gesture point (399, 1848) is outside the usable area of the 1080x1575 viewport', {
          reason: 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS',
          viewport: { x: 0, y: 0, width: 1080 / 2.625, height: 600 },
          sample: { offsetMs: 100, point: { x: 152, y: 704 } },
          coordinates: { unit: 'dp', pixelDensity: 2.625 },
        });
      },
      call: testCall,
      message: 'Gesture point (152, 704) is outside the usable area of the 411.43x600 dp viewport. Hint: Nothing was sent. The open soft keyboard cuts the 914-dp screen to that viewport for a swipe with no duration; pass duration to send the path as given, across the keyboard.',
    },
  ])('words a swipe agent-device refused as out of bounds $refusal', async ({ refuse, call, message }) => {
    const h = harness({ platform: 'android', settle: false, transition: 0 });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => screen(1080, 2400, 2.625, []));
    await h.handle.observe!({}, operation());
    h.fake.respond('interactions.swipe', refuse);

    await expect(h.handle.performAt!({ x: 100, y: 200 }, { kind: 'swipeTo', target: { x: 152, y: 920 } }, call())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: `swipeTo at point failed: ${message}`,
    });
  });

  it('fails pointer, locator, and keyboard-dismiss inputs as UNSUPPORTED_CAPABILITY naming coordinates: px when agent-device reads no density', async () => {
    const h = harness({ platform: 'android', settle: false, transition: 0 });
    await openHandle(h);
    const pad = { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Pad', rect: dp({ x: 105, y: 1050, width: 630, height: 263 }, 2.625) };
    h.fake.respond('capture.snapshot', () => ({
      ...screen(1080, 2400, 2.625, [pad]),
      appBundleId: ANDROID_APP_PACKAGE,
      keyboard: { kind: 'visible', frame: dp({ x: 0, y: 1500, width: 1080, height: 900 }, 2.625) },
    }));
    const snapshot = await h.handle.observe!({}, operation());
    h.fake.respond('interactions.pan', densityUnknown);
    h.fake.respond('interactions.press', densityUnknown);
    h.fake.respond('interactions.swipe', densityUnknown);
    h.fake.respond('command.keyboard', () => {
      throw new AppError('UNSUPPORTED_OPERATION', 'The keyboard cannot be dismissed automatically');
    });

    const tapFailure = h.handle.performAt!({ x: 100, y: 200 }, { kind: 'tap' }, testCall());
    await expect(tapFailure).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: namesPixelsOption });
    await expect(tapFailure).rejects.not.toThrow(/coordinateDensity/);

    await expect(h.handle.perform!(named(snapshot.root, 'Pad').ref, { kind: 'swipe', direction: 'left', distance: 0.5, durationMs: 400 }, testCall())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: namesPixelsOption,
    });
    await expect(h.handle.perform!(snapshot.root.ref, { kind: 'scrollTo', edge: 'bottom' }, testCall())).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: namesPixelsOption,
    });
    await expect(keyboardOn(h.handle).dismiss()).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: namesPixelsOption,
    });
  });

  it('leaves out an edge-to-edge navigation bar at a fractional density, and keeps a wide popup that ends a pixel above the edge', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('capture.snapshot', () => {
      const captured = screen(1080, 2400, 2.625, [
        { ref: 'e2', index: 1, parentIndex: 0, depth: 1, type: 'android.widget.Button', label: 'Pay', bundleId: ANDROID_APP_PACKAGE, rect: dp({ x: 100, y: 1000, width: 880, height: 150 }, 2.625) },
        { ref: 'e3', index: 2, depth: 0, type: 'android.widget.FrameLayout', bundleId: 'com.android.systemui', rect: dp({ x: 0, y: 2304, width: 1080, height: 96 }, 2.625) },
        { ref: 'e4', index: 3, parentIndex: 2, depth: 1, type: 'android.widget.Button', label: 'Back', bundleId: 'com.android.systemui', rect: dp({ x: 100, y: 2304, width: 200, height: 96 }, 2.625) },
        { ref: 'e5', index: 4, depth: 0, type: 'android.widget.FrameLayout', bundleId: 'com.android.systemui', rect: dp({ x: 0, y: 1900, width: 1080, height: 499 }, 2.625) },
        { ref: 'e6', index: 5, parentIndex: 4, depth: 1, type: 'android.widget.Button', label: 'Reply', bundleId: 'com.android.systemui', rect: dp({ x: 100, y: 2000, width: 300, height: 120 }, 2.625) },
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

describe('a screen agent-device cannot read yet', () => {
  const ABOUT = { kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'About', exact: true } } } as const;
  const insufficientContent = () =>
    new AppError('COMMAND_FAILED', 'Android snapshot helper returned insufficient foreground app content', {
      androidSnapshotHelperFailureReason: 'content-poor-app-window',
    });
  const unreadable = () => {
    throw insufficientContent();
  };

  it('returns empty for locate while unreadable so polling waits, but fails observe and other snapshot errors', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    h.fake.respond('capture.snapshot', unreadable);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toEqual([]);
    await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toHaveLength(1);

    h.fake.respond('capture.snapshot', () => {
      throw new AppError('COMMAND_FAILED', 'adb went away');
    });
    await expect(h.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('fails a locate whose capture spent the budget with the reason, so the wait ends saying why', async () => {
    const h = harness({ platform: 'android' });
    await openHandle(h);
    vi.useFakeTimers();
    try {
      h.fake.respond('capture.snapshot', () => new Promise((_, reject) => setTimeout(() => reject(insufficientContent()), 600)));
      const located = h.handle.locate!(ABOUT, { ...operation(), timeoutMs: 1_000 });
      const settled = expect(located).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('insufficient foreground app content') });
      await vi.advanceTimersByTimeAsync(600);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats APP_NOT_RUNNING as empty only while launching after navigate, failing after a snapshot succeeds or after uninstall', async () => {
    const notRunning = () => {
      throw new AppError('COMMAND_FAILED', "app 'com.foo' is not running", { runnerErrorCode: 'APP_NOT_RUNNING' });
    };
    const h = harness();
    await openHandle(h);
    await h.handle.navigate!({ url: 'myapp://orders/42' }, { ...operation(), origin: 'test' });
    h.fake.respond('capture.snapshot', notRunning);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toEqual([]);
    h.fake.respond('capture.snapshot', () => SETTINGS_SNAPSHOT);
    await expect(h.handle.locate!(ABOUT, operation())).resolves.toHaveLength(1);
    h.fake.respond('capture.snapshot', notRunning);
    await expect(h.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const uninstalled = harness();
    await openHandle(uninstalled);
    uninstalled.fake.respond('apps.uninstall', () => ({ app: 'com.example.app', appId: 'com.example.app', wasInstalled: true }));
    await uninstalled.surface.uninstallApp('com.example.app', new AbortController().signal);
    uninstalled.fake.respond('capture.snapshot', notRunning);
    await expect(uninstalled.handle.locate!(ABOUT, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });
});

describe('the trace', () => {
  it('emits a snapshot event on locate only when traced, with no extra snapshot, and reports device info', async () => {
    const h = harness({ device: 'iPhone 16' });
    await h.start();
    await h.open({ traced: true });
    await h.handle.openApp!(undefined, operation());
    expect(await h.handle.info!(operation())).toEqual({ platform: 'ios', device: 'iPhone 16' });
    const screens = (): EngineSnapshot[] => h.events.flatMap((event) => (event.type === 'snapshot' ? [event.snapshot] : []));
    await h.handle.observe!({}, operation());
    const snapshots = h.fake.calls.filter((call) => call.method === 'capture.snapshot').length;
    await h.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    expect(h.fake.calls.filter((call) => call.method === 'capture.snapshot')).toHaveLength(snapshots + 1);
    expect(screens()).toHaveLength(1);
    expect(named(screens()[0]!.root, 'Back').role).toBe('button');
    expect(screens()[0]!.location).toBe('app / General');

    const untraced = harness();
    await openHandle(untraced);
    await untraced.handle.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } } }, operation());
    expect(untraced.events).toEqual([]);
  });
});
