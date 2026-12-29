import { waitDeadline } from '@e2e-dev/core/engine';
import type { RawObservedNode } from '@e2e-dev/dom';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { touchEmulationError, type PageRead } from '../../src/devtools.ts';
import { PageTarget } from '../../src/page.ts';
import { screenId, type Windows } from '../../src/windows.ts';
import { answeringSession } from './helpers/session.ts';
import { call, testSurface } from './helpers/surface.ts';

function openWindow(windows: Windows, id: string, answer?: (method: string) => object, refuse?: (method: string) => string | undefined) {
  const window = windows.add(new PageTarget(id, answeringSession(answer, refuse), `file:///${id}.html`));

  if (window === undefined) {
    throw new Error(`window ${id} was not registered`);
  }

  return window;
}

describe('screen.activate', () => {
  it('keeps the active screen and shows no window when the wait is cancelled while the window comes to the front', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    const cancel = new AbortController();
    const first = openWindow(windows, '1');
    const second = openWindow(windows, '2', (method) => {
      if (method === 'Page.bringToFront') {
        cancel.abort();
      }

      return {};
    });
    const shown: unknown[] = [];
    windows.onShown = (window) => shown.push(window);

    await expect(surface.activateWindow(second, call(5_000, cancel.signal))).rejects.toMatchObject({ code: 'CANCELLED' });

    expect((await surface.screens(call())).activeId).toBe(screenId(first));
    expect(shown).toEqual([]);
  });
});

describe('reading a window that closes', () => {
  it('fails when a named window closes during a read, and reads no other window in its place', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    openWindow(windows, '1');
    const second = openWindow(windows, '2');
    const read: number[] = [];

    const reading = surface['inTarget'](screenId(second), waitDeadline(1_000), async (window) => {
      read.push(window.serial);

      throw new Error('Target closed');
    });

    await expect(reading).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' });
    expect(read).toEqual([second.serial]);
  });

  it('reads the window shown in its place when the shown window closes during a read that names no window', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    const first = openWindow(windows, '1');
    openWindow(windows, '2');
    const third = openWindow(windows, '3');
    windows.activate(third);
    const read: number[] = [];

    const serial = await surface['inTarget'](undefined, waitDeadline(1_000), async (window) => {
      read.push(window.serial);

      if (window === third) {
        throw new Error('Target closed');
      }

      return window.serial;
    });

    expect(read).toEqual([third.serial, first.serial]);
    expect(serial).toBe(first.serial);
    expect((await surface.screens(call())).activeId).toBe(screenId(first));
  });
});

describe('observing a window that navigates', () => {
  const ROOT: RawObservedNode = {
    role: null, name: null, labels: null, text: null, value: null, selection: null,
    inputPurpose: 'none', attributes: {}, testId: null, level: null,
    states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
    rect: null, origin: null, parent: -1,
  };

  function navigatingWindow(navigations: number, readMs = 0, torn = 0) {
    const surface = testSurface();
    vi.spyOn(surface['app'], 'running', 'get').mockReturnValue(true);
    const windows = surface['windowList'];
    let reads = 0;
    let refused = 0;
    const refuse = (method: string): string | undefined => {
      if (method !== 'Runtime.callFunctionOn' || refused >= torn) return undefined;
      refused += 1;
      return 'Inspected target navigated or closed';
    };
    const window = openWindow(windows, '1', (method) => {
      if (method === 'Runtime.evaluate') return { result: { objectId: 'reader' } };
      if (method !== 'Runtime.callFunctionOn') return {};
      reads += 1;
      if (readMs > 0) vi.setSystemTime(Date.now() + readMs);
      if (reads <= navigations) window.page.documentChanged();
      const read: PageRead = { nodes: [ROOT], ids: ['n1'], truncated: false, title: `document ${reads}`, viewport: { width: 800, height: 600 }, selected: {}, invalid: {} };
      return { result: { value: JSON.stringify(read) } };
    }, refuse);
    return { surface, window };
  }

  it('reads the document the window loaded when a navigation lands during the read', async () => {
    const { surface } = navigatingWindow(2);

    const snapshot = await surface.observe({}, call(5_000));

    expect(snapshot.root.name).toBe('document 3');
  });

  it('reads again when the target navigated away before the window reported the new document', async () => {
    const { surface } = navigatingWindow(0, 0, 2);

    const snapshot = await surface.observe({}, call(5_000));

    expect(snapshot.root.name).toBe('document 1');
  });

  it('fails at once when touchscreen emulation failed with a navigated-target error', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const { surface, window } = navigatingWindow(0);
    const failure = touchEmulationError('window', new Error('Inspected target navigated or closed'));
    vi.spyOn(window.page, 'touchEmulationError', 'get').mockImplementation(() => {
      vi.setSystemTime(Date.now() + 1_000);
      return failure;
    });
    const started = Date.now();

    await expect(surface.observe({}, call(5_000))).rejects.toBe(failure);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reads again until the call runs out of time while the window keeps navigating, then fails stale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const { surface } = navigatingWindow(Number.POSITIVE_INFINITY, 20);
    const started = Date.now();

    await expect(surface.observe({}, call(200))).rejects.toMatchObject({ code: 'NODE_STALE' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(180);
  });
});
