import { EngineError, type EngineCall } from '@e2e-dev/core/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DriverFailure } from '../../src/driver.ts';
import type { WindowsRead } from '../../src/launch-report.ts';
import { STATUS_ITEMS_UNREAD, windowReadable, type LaunchedApp } from '../../src/launch-wait.ts';
import type { ProjectedScreen } from '../../src/nodes.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function screen(): ProjectedScreen {
  return {
    root: { ref: { id: 'root', revision: '' }, role: 'window' },
    bindings: new Map(),
    window: { x: 0, y: 0, width: 800, height: 600 },
    viewport: { width: 800, height: 600 },
    truncated: false,
    elided: false,
    cutShort: false,
    timedOut: false,
    rootUnread: false,
    windowId: 'w-mine',
  };
}

const unreadable = (): WindowsRead => ({ windows: [{ id: 'w-mine', pid: 1, accessible: false }], candidates: 1, failures: [] });

const listedNone = (): WindowsRead => ({ windows: [], candidates: 0, failures: [] });

const statusItems = (): WindowsRead => {
  const { windowId: _none, ...items } = screen();
  return { windows: [], candidates: 0, failures: [], screen: { ...items, root: { ref: { id: 'root', revision: '' }, role: 'application' }, viewport: { width: 0, height: 0 } } };
};

const readable = (): WindowsRead => ({ windows: [{ id: 'w-mine', pid: 1 }], candidates: 1, failures: [], screen: screen() });

interface ScriptedRead {
  readonly durationMs: number;
  readonly answer: WindowsRead | Error;
}

interface ReadStart {
  readonly budgetMs: number;
  readonly offsetMs: number;
}

function fakeApp(reads: readonly ScriptedRead[], { foreground = false, attached = false, exited = false, inDock = true }: { foreground?: boolean; attached?: boolean; exited?: boolean; inDock?: boolean } = {}): { app: LaunchedApp; starts: ReadStart[] } {
  const starts: ReadStart[] = [];
  let firstAt: number | undefined;
  let index = 0;
  const app: LaunchedApp = {
    app: 'SpikeForm',
    foreground,
    attached,
    runningBefore: [],
    async read(budgetMs: number): Promise<WindowsRead> {
      const now = Date.now();
      firstAt ??= now;
      starts.push({ budgetMs, offsetMs: now - firstAt });
      const scripted = reads[Math.min(index, reads.length - 1)]!;
      index += 1;
      if (budgetMs <= 0) throw new EngineError('OPERATION_TIMEOUT', "list windows: the operation's budget ran out before it was sent", { retryable: false });
      await new Promise((resolve) => setTimeout(resolve, Math.min(scripted.durationMs, budgetMs)));
      if (scripted.durationMs > budgetMs) throw new EngineError('OPERATION_TIMEOUT', 'list windows timed out', { retryable: false });
      if (scripted.answer instanceof Error) throw scripted.answer;
      return scripted.answer;
    },
    readable(read: WindowsRead): ProjectedScreen | undefined {
      if (read.screen !== undefined) return read.screen;
      if (read.candidates === 0) return undefined;
      throw new EngineError('NODE_STALE', 'no window of SpikeForm could be read through accessibility, or each closed while it was read', { retryable: true });
    },
    inDock: () => inDock,
    exited: () => Promise.resolve(exited),
    screenLocked: () => false,
  };
  return { app, starts };
}

async function waitFor(app: LaunchedApp, timeoutMs = 15_000): Promise<unknown> {
  const operation: EngineCall = { signal: new AbortController().signal, timeoutMs, origin: 'test' };
  const settled = windowReadable(operation, app).then(
    () => 'opened',
    (cause: unknown) => cause,
  );
  await vi.runAllTimersAsync();
  return settled;
}

describe('windowReadable', () => {
  it('reports an unreadable window the same way when the last read starts with a sliver of the wait left', async () => {
    const { app, starts } = fakeApp([{ durationMs: 130, answer: unreadable() }]);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'SpikeForm launched, but its window cannot be read through accessibility: the last read listed 1 window, 1 unreadable. The window may be off screen',
    });
    expect(starts.at(-1)?.budgetMs).toBe(240);
  });

  it('still says a read ran out of time when a read is slower than every read before it', async () => {
    const { app } = fakeApp([
      { durationMs: 50, answer: unreadable() },
      { durationMs: 60_000, answer: unreadable() },
    ]);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message:
        'SpikeForm launched, but its window cannot be read through accessibility (a read ran out of time): the last read that finished listed 1 window, 1 unreadable. The window may be off screen',
    });
  });

  it('says no read finished when the only read of the wait is cut off', async () => {
    const { app } = fakeApp([{ durationMs: 60_000, answer: unreadable() }]);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'SpikeForm launched, but its window cannot be read through accessibility (a read ran out of time): no read of its windows finished. The window may be off screen',
    });
  });

  it('opens when the window becomes readable in the last read the wait starts', async () => {
    const reads: ScriptedRead[] = [
      ...Array.from({ length: 43 }, () => ({ durationMs: 130, answer: unreadable() })),
      { durationMs: 130, answer: readable() },
    ];
    const { app } = fakeApp(reads);
    await expect(waitFor(app)).resolves.toBe('opened');
  });

  it('keeps an open that runs out of its own budget a timeout, and gives no read more than the operation has left', async () => {
    const { app, starts } = fakeApp([{ durationMs: 130, answer: unreadable() }]);
    const outcome = await waitFor(app, 1_500);
    expect(outcome).toMatchObject({
      code: 'OPERATION_TIMEOUT',
      message: 'SpikeForm launched, but the open ran out of time before its window could be read',
    });
    for (const start of starts) expect(start.budgetMs).toBeLessThanOrEqual(1_500 - start.offsetMs);
  });

  it('reports the same failure when a 10 s operation ends during the last read', async () => {
    const { app, starts } = fakeApp([{ durationMs: 130, answer: unreadable() }]);
    const outcome = await waitFor(app, 10_000);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'SpikeForm launched, but its window cannot be read through accessibility: the last read listed 1 window, 1 unreadable. The window may be off screen',
    });
    expect(starts.at(-1)?.budgetMs).toBe(110);
  });

  it('opens an app with no Dock icon on its status items, though it lists no window', async () => {
    const { app, starts } = fakeApp([{ durationMs: 130, answer: statusItems() }], { inDock: false });
    await expect(waitFor(app)).resolves.toBe('opened');
    expect(starts).toHaveLength(1);
  });

  it('waits for the window of an app with a Dock icon whose status item shows first', async () => {
    const { app, starts } = fakeApp([
      { durationMs: 130, answer: statusItems() },
      { durationMs: 130, answer: statusItems() },
      { durationMs: 130, answer: readable() },
    ]);
    await expect(waitFor(app)).resolves.toBe('opened');
    expect(starts).toHaveLength(3);
  });

  it('says an app with a Dock icon that shows only a status item opens on a window', async () => {
    const { app } = fakeApp([{ durationMs: 130, answer: statusItems() }], { foreground: true });
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message:
        'SpikeForm launched and shows a status item in the menu bar, but opened no window within 10 s. An app with a Dock icon is open once its window can be read; one with none (LSUIElement, or the accessory activation policy) is open on its status item alone',
    });
  });

  it('keeps the hint to bring the app forward for one in the background that shows only a status item', async () => {
    const { app } = fakeApp([{ durationMs: 130, answer: statusItems() }]);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/shows a status item in the menu bar, but opened no window.*run with --headed for them, or set desktop\(\{ physicalInput: true \}\)$/) });
  });

  it('says an app with no Dock icon showed neither a window nor a status item', async () => {
    const { app } = fakeApp([{ durationMs: 130, answer: listedNone() }], { inDock: false });
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({ code: 'ENGINE_FAILURE', message: 'SpikeForm launched, but showed no window and no status item in the menu bar within 10 s' });
  });

  it('says an app that lists no window did not answer for its status items, never that a window cannot be read', async () => {
    const unread = new EngineError('NODE_STALE', 'status items: the app did not answer in time', { retryable: true, cause: STATUS_ITEMS_UNREAD });
    const { app } = fakeApp([{ durationMs: 130, answer: unread }], { inDock: false });
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({ code: 'ENGINE_FAILURE', message: 'SpikeForm launched and listed no window, and did not answer for its status items in the menu bar within 10 s' });
  });

  it('waits past status items read only in part, which may leave out every one', async () => {
    const partial = statusItems();
    const { app, starts } = fakeApp([{ durationMs: 130, answer: { ...partial, screen: { ...partial.screen!, cutShort: true, truncated: true } } }, { durationMs: 130, answer: statusItems() }], { inDock: false });
    await expect(waitFor(app)).resolves.toBe('opened');
    expect(starts).toHaveLength(2);
  });

  it('says the app showed no status item once a whole read finds none, after one that went unanswered', async () => {
    const unread = new EngineError('NODE_STALE', 'status items: the app did not answer in time', { retryable: true, cause: STATUS_ITEMS_UNREAD });
    const { app } = fakeApp([{ durationMs: 130, answer: unread }, { durationMs: 130, answer: listedNone() }], { inDock: false });
    expect(await waitFor(app)).toMatchObject({ code: 'ENGINE_FAILURE', message: 'SpikeForm launched, but showed no window and no status item in the menu bar within 10 s' });
  });

  it('still says a background app opened no window when its reads list none', async () => {
    const { app } = fakeApp([{ durationMs: 130, answer: listedNone() }]);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/opened no window.*desktop\(\{ physicalInput: true \}\)/) });
  });

  it('reports the same failure when the last read hangs after starting with less than the slowest read left', async () => {
    const reads: ScriptedRead[] = [
      ...Array.from({ length: 43 }, () => ({ durationMs: 130, answer: unreadable() })),
      { durationMs: 60_000, answer: unreadable() },
    ];
    const { app, starts } = fakeApp(reads);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'SpikeForm launched, but its window cannot be read through accessibility: the last read listed 1 window, 1 unreadable. The window may be off screen',
    });
    expect(starts.at(-1)?.budgetMs).toBe(240);
  });

  it('does not count a read that failed retryably toward the slowest finished read', async () => {
    const stale = new EngineError('NODE_STALE', 'snapshot: the window was replaced while it was read', {
      retryable: true,
      cause: new DriverFailure({ code: 'STALE_REF', message: 'the window was replaced while it was read' }),
    });
    const { app, starts } = fakeApp([{ durationMs: 130, answer: stale }]);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message:
        'SpikeForm launched, but its window cannot be read through accessibility (a read ran out of time): the last read that finished failed with STALE_REF (the window was replaced while it was read). The window may be off screen',
    });
    expect(starts.at(-1)?.budgetMs).toBe(110);
  });

  it('reports the same failure when the last read hangs after starting with less than one poll tick left', async () => {
    const reads: ScriptedRead[] = [
      ...Array.from({ length: 83 }, () => ({ durationMs: 20, answer: unreadable() })),
      { durationMs: 60_000, answer: unreadable() },
    ];
    const { app, starts } = fakeApp(reads);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'SpikeForm launched, but its window cannot be read through accessibility: the last read listed 1 window, 1 unreadable. The window may be off screen',
    });
    expect(starts.at(-1)?.budgetMs).toBe(60);
  });

  it('still says a read ran out of time when no read finished before the last one was cut off', async () => {
    const stale = new EngineError('NODE_STALE', 'snapshot: the window was replaced while it was read', {
      retryable: true,
      cause: new Error('no window could be read'),
    });
    const reads: ScriptedRead[] = [
      ...Array.from({ length: 83 }, () => ({ durationMs: 20, answer: stale })),
      { durationMs: 60_000, answer: unreadable() },
    ];
    const { app, starts } = fakeApp(reads);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'SpikeForm launched, but its window cannot be read through accessibility (a read ran out of time): no read of its windows finished. The window may be off screen',
    });
    expect(starts.at(-1)?.budgetMs).toBe(40);
  });

  it('keeps the failure a read answered with when the driver reports the read timed out', async () => {
    const answered = new EngineError('OPERATION_TIMEOUT', 'list windows: TIMEOUT from the fake', {
      retryable: false,
      cause: new DriverFailure({ code: 'TIMEOUT', message: 'TIMEOUT from the fake' }),
    });
    const { app } = fakeApp([{ durationMs: 10, answer: answered }]);
    const outcome = await waitFor(app);
    expect(outcome).toMatchObject({
      code: 'ENGINE_FAILURE',
      message:
        'SpikeForm launched, but its window cannot be read through accessibility (a read ran out of time): the last read failed with TIMEOUT (TIMEOUT from the fake). The window may be off screen',
    });
  });

  it('opens an attached copy that lists no window at once, on an empty screen', async () => {
    const { app, starts } = fakeApp([{ durationMs: 50, answer: listedNone() }], { attached: true });
    expect(await waitFor(app)).toBe('opened');
    expect(starts).toHaveLength(1);
  });

  it('opens an attached copy with a Dock icon that shows only its status items at once, as one with no window', async () => {
    const { app, starts } = fakeApp([{ durationMs: 50, answer: statusItems() }], { attached: true });
    expect(await waitFor(app)).toBe('opened');
    expect(starts).toHaveLength(1);
  });

  it('fails an attached copy whose window stays unreadable as a launch does, naming it as running', async () => {
    const { app, starts } = fakeApp([{ durationMs: 50, answer: unreadable() }], { attached: true });
    expect(await waitFor(app)).toMatchObject({
      code: 'ENGINE_FAILURE',
      message: 'SpikeForm runs, but its window cannot be read through accessibility: the last read listed 1 window, 1 unreadable. The window may be off screen',
    });
    expect(starts.at(-1)?.offsetMs).toBeLessThan(10_000);
  });

  it('says an attached copy quit while the session waited for its window, not that it quit after a launch', async () => {
    const { app } = fakeApp([{ durationMs: 50, answer: unreadable() }], { attached: true, exited: true });
    expect(await waitFor(app)).toMatchObject({ code: 'ENGINE_FAILURE', message: 'SpikeForm quit while the session attached to it' });
  });

  it('fails an attached copy that quit while its windows were listed, rather than open on its empty list', async () => {
    const { app, starts } = fakeApp([{ durationMs: 50, answer: listedNone() }], { attached: true, exited: true });
    expect(await waitFor(app)).toMatchObject({ code: 'ENGINE_FAILURE', message: 'SpikeForm quit while the session attached to it' });
    expect(starts).toHaveLength(1);
  });
});
