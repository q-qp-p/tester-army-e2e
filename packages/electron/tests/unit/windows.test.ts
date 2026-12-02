import { EventEmitter } from 'node:events';
import { stepTimeout, TestError, withTimeout, type EngineFixtureContext, type FixtureOperation, type OperationContext } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { createElectronFixture } from '../../src/electron.ts';
import type { PageTarget } from '../../src/page.ts';
import { inDocument } from '../../src/locate.ts';
import type { WindowMatcher } from '../../src/fixtures.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { nodeId, Windows, type AppWindow } from '../../src/windows.ts';

/** The part of a page target the registry reads: its URL, whether it closed, and its close event. */
class FakePage extends EventEmitter {
  private closed = false;
  readonly address: string;
  generation = 0;
  /** What the document says its title is: a busy renderer never answers. */
  titleAnswer: Promise<string> = Promise.resolve('');

  constructor(address = 'file:///app/index.html') {
    super();
    this.address = address;
  }

  url(): string {
    return this.address;
  }

  title(): Promise<string> {
    return this.titleAnswer;
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }
}

function open(windows: Windows, address?: string): { readonly page: FakePage; readonly serial: number } {
  const page = new FakePage(address);
  const window = windows.add(page as unknown as PageTarget);
  if (window === undefined) throw new Error('the page was not registered');
  return { page, serial: window.serial };
}

describe('Windows', () => {
  it('shows the first window the app opened, and one a later window does not take over', () => {
    const windows = new Windows();
    const first = open(windows);
    open(windows);
    expect(windows.current()?.serial).toBe(first.serial);
    expect(windows.open()).toHaveLength(2);
  });

  it('registers a page once, and never a closed one', () => {
    const windows = new Windows();
    const { page } = open(windows);
    expect(windows.add(page as unknown as PageTarget)).toBeUndefined();
    const closed = new FakePage();
    closed.close();
    expect(windows.add(closed as unknown as PageTarget)).toBeUndefined();
  });

  it('finds a window by its URL without waiting on the title of a busy one elsewhere', async () => {
    const windows = new Windows();
    open(windows).page.titleAnswer = new Promise<string>(() => undefined);
    const settings = open(windows, 'file:///app/settings.html');
    const operation = { signal: new AbortController().signal, timeoutMs: 1000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const started = Date.now();
    const found = await windows.find({ url: /settings/ }, () => Promise.resolve(undefined), operation);
    expect(found.serial).toBe(settings.serial);
    expect(Date.now() - started).toBeLessThan(500);
    await expect(windows.find({ url: /preferences/ }, () => Promise.resolve(undefined), operation)).rejects.toThrow('no window matches url /preferences/; open: "file:///app/index.html", "file:///app/settings.html"');
    // With a title too, and no window at the URL, the URLs are still what the miss shows.
    await expect(windows.find({ title: 'Settings', url: /preferences/ }, () => Promise.resolve(undefined), operation)).rejects.toThrow('no window matches title Settings and url /preferences/; open: "file:///app/index.html", "file:///app/settings.html"');
  });

  it('finds the first window by its title without waiting on a busy one after it', async () => {
    const windows = new Windows();
    const first = open(windows);
    first.page.titleAnswer = Promise.resolve('Sign In');
    open(windows, 'file:///app/settings.html').page.titleAnswer = new Promise<string>(() => undefined);
    const operation = { signal: new AbortController().signal, timeoutMs: 1000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const started = Date.now();
    expect((await windows.find({ title: 'Sign In' }, () => Promise.resolve(undefined), operation)).serial).toBe(first.serial);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('finds a window by its title within its time though a window before it is busy', async () => {
    const windows = new Windows();
    open(windows).page.titleAnswer = new Promise<string>(() => undefined);
    const settings = open(windows, 'file:///app/settings.html');
    settings.page.titleAnswer = Promise.resolve('Settings');
    const operation = { signal: new AbortController().signal, timeoutMs: 600, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const started = Date.now();
    expect((await windows.find({ title: 'Settings' }, () => Promise.resolve(undefined), operation)).serial).toBe(settings.serial);
    expect(Date.now() - started).toBeLessThan(900);
  });

  it('ends a title lookup by its own deadline though a window turns busy near the end', async () => {
    // On a fake clock, so the end is measured exactly rather than against a loaded machine's wall time.
    vi.useFakeTimers();
    try {
      const windows = new Windows();
      const { page } = open(windows);
      const started = Date.now();
      // Answers at first, then never: the last read starts with less than the title floor left.
      page.title = () => (Date.now() - started < 50 ? Promise.resolve('Sign In') : new Promise<string>(() => undefined));
      const operation = { signal: new AbortController().signal, timeoutMs: 100, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
      let endedAt = Number.POSITIVE_INFINITY;
      const lookup = windows.find({ title: 'Settings' }, () => Promise.resolve(undefined), operation).finally(() => {
        endedAt = Date.now();
      });
      const missed = expect(lookup).rejects.toThrow('no window matches title Settings');
      // Past every read's longest time, so a lookup that overruns its deadline still ends and the bound below fails.
      await vi.advanceTimersByTimeAsync(5_000);
      await missed;
      expect(endedAt - started).toBeLessThanOrEqual(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes back to the window shown before when the shown one closes, else to the newest', () => {
    const windows = new Windows();
    const first = open(windows);
    const second = open(windows);
    const third = open(windows);
    windows.show(2);
    windows.show(1);
    second.page.close();
    expect(windows.current()?.serial).toBe(third.serial);
    third.page.close();
    expect(windows.current()?.serial).toBe(first.serial);
    first.page.close();
    expect(windows.current()).toBeUndefined();
    expect(() => windows.require()).toThrow(/no open window/);
  });

  it('leaves an inspector the app opened out of its windows', () => {
    const windows = new Windows();
    open(windows);
    open(windows, 'devtools://devtools/bundled/devtools_app.html');
    expect(windows.open()).toHaveLength(1);
  });

  it('binds a ref to the shown window only, so a node of another window is stale', () => {
    const windows = new Windows();
    const first = open(windows);
    const second = open(windows);
    const shown = windows.current()!;
    expect(windows.bind({ id: nodeId(shown, 0, 42), revision: '' })).toEqual({ window: shown, backendNodeId: 42 });
    expect(() => windows.bind({ id: `${second.serial}.0.42`, revision: '' })).toThrow(/not shown now/);
    expect(() => windows.bind({ id: 'window', revision: '' })).toThrow(/not a node of this app/);
    expect(first.serial).not.toBe(second.serial);
  });

  it('refuses a ref from a document the window has left, whose node numbers the next document reuses', () => {
    const windows = new Windows();
    const { page } = open(windows);
    const shown = windows.current()!;
    const before = nodeId(shown, page.generation, 7);
    page.generation += 1;
    expect(() => windows.bind({ id: before, revision: '' })).toThrow(/a document the window no longer shows/);
    expect(windows.bind({ id: nodeId(shown, page.generation, 7), revision: '' })).toEqual({ window: shown, backendNodeId: 7 });
  });

  it('refuses to close the only window, and a window that is not there', () => {
    const windows = new Windows();
    open(windows);
    expect(() => windows.closable(0)).toThrow(/only window/);
    expect(() => windows.closable(3)).toThrow(/has 1 window open/);
    open(windows);
    expect(windows.closable(1).serial).toBe(2);
  });

  it('keeps a crashed window marked until it loads again, and forgets everything when the app quits', () => {
    const windows = new Windows();
    const { page } = open(windows);
    const shown = windows.current()!;
    windows.markCrashed(page as unknown as PageTarget);
    expect(windows.isCrashed(shown)).toBe(true);
    windows.markLoaded(page as unknown as PageTarget);
    expect(windows.isCrashed(shown)).toBe(false);
    windows.clear();
    expect(windows.open()).toEqual([]);
    expect(windows.current()).toBeUndefined();
  });
});

/**
 * A fixture context that runs each declared method under the timeout it
 * declares, as the harness does (`FixtureOperation.timeout`): the action
 * timeout by default, the one a function returns, none of its own for false.
 * A copy of `FixtureRecorder.run` in core's `src/run/fixture-recording.ts`,
 * which an engine's tests cannot import: keep the two in step.
 */
function timedContext(actionMs: number): EngineFixtureContext {
  const signal = new AbortController().signal;
  return {
    timeouts: { test: 30_000, action: actionMs, assertion: actionMs },
    signal,
    operation: (timeoutMs?: number) => ({ signal, timeoutMs: timeoutMs ?? actionMs, runId: 'run', attemptId: 'attempt', origin: 'test' }) as OperationContext,
    expectable: <T extends object>(target: T) => target,
    fixture<T extends object>(name: string, surface: T, operations: Record<string, FixtureOperation>): T {
      for (const [key, operation] of Object.entries(operations)) {
        const method: unknown = Reflect.get(surface, key);
        if (typeof method !== 'function' || operation.kind === undefined) continue;
        Reflect.set(surface, key, (...args: unknown[]) => {
          const declared = typeof operation.timeout === 'function' ? operation.timeout(...args) : operation.timeout;
          const pending = method.apply(surface, args) as Promise<unknown>;
          if (declared === false) return pending;
          const ms = stepTimeout(declared, `${name}.${key}`) ?? actionMs;
          return withTimeout(pending, ms, () => new TestError('ACTION_FAILED', `${name}.${key} exceeded its timeout of ${ms}ms`));
        });
      }
      return surface;
    },
  } as unknown as EngineFixtureContext;
}

describe('electron.window', () => {
  it('names the open windows when a window turns busy as the lookup ends', async () => {
    // On a fake clock, so the last title read ends exactly at the operation's end.
    vi.useFakeTimers();
    try {
      const windows = new Windows();
      open(windows).page.titleAnswer = Promise.resolve('Sign In');
      const { page } = open(windows, 'file:///app/settings.html');
      const started = Date.now();
      // Answers until the lookup's wait ends, then never: the last read starts there and runs to the operation's end.
      page.title = () => (Date.now() - started < 900 ? Promise.resolve('Preferences') : new Promise<string>(() => undefined));
      const surface = { findWindow: (which: WindowMatcher, operation: OperationContext) => windows.find(which, () => Promise.resolve(undefined), operation) } as unknown as ElectronSurface;
      const electron = createElectronFixture(surface, timedContext(5_000));
      const missed = expect(electron.window({ title: 'Settings' }, { timeout: 1000 })).rejects.toThrow('no window matches title Settings; open: "Sign In", ""');
      await vi.advanceTimersByTimeAsync(5_000);
      await missed;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('inDocument', () => {
  const windowAt = (page: { generation: number }): AppWindow => ({ page, serial: 1 }) as unknown as AppWindow;

  it('answers a read the document stayed under, and passes on its own failure', async () => {
    const page = { generation: 3 };
    expect(await inDocument(windowAt(page), 3, () => Promise.resolve('read'))).toBe('read');
    await expect(inDocument(windowAt(page), 3, () => Promise.reject(new Error('its own')))).rejects.toThrow('its own');
  });

  it('makes a read stale when the document changed under it, whether it answered or failed', async () => {
    const page = { generation: 3 };
    const navigate = <T>(outcome: () => Promise<T>) => (): Promise<T> => {
      page.generation += 1;
      return outcome();
    };
    await expect(inDocument(windowAt(page), 3, navigate(() => Promise.resolve('mixed')))).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    await expect(inDocument(windowAt(page), 4, navigate(() => Promise.reject(new Error('Cannot find context with specified id'))))).rejects.toMatchObject({ code: 'NODE_STALE' });
  });
});
