import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { keyChord } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import { Connection } from '@e2e-dev/dom/cdp';
import { DialogRouter } from '../../src/dialogs.ts';
import { resolveOptions } from '../../src/options.ts';
import { Windows } from '../../src/windows.ts';
import { AppProcess, launchEnv } from '../../src/app-process.ts';
import { ElectronProcess, processArguments, type LaunchCommand } from '../../src/launcher.ts';

vi.mock('../../src/launcher.ts', async (original) => ({ ...(await original<typeof import('../../src/launcher.ts')>()), ElectronProcess: vi.fn() }));

function launchOnStandIn(attach: () => Promise<void>, timeoutMs: number) {
  const app = Object.assign(new EventEmitter(), { whenReady: () => started, isReady: () => ready });
  let ready = false;
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const uncaught: unknown[] = [];
  let browser!: Connection;
  let ended: object | undefined;
  let exit!: (value: object) => void;
  const exited = new Promise<object>((resolve) => {
    exit = resolve;
  });
  vi.mocked(ElectronProcess).mockImplementation(function (command: LaunchCommand) {
    const at = command.args.indexOf('--require');
    if (at !== -1) {
      const file = command.args[at + 1] ?? '';
      const own = createRequire(file);
      const fakeProcess = {
        argv: [...command.args],
        nextTick: (fn: () => void) => {
          try {
            fn();
          } catch (error) {
            uncaught.push(error);
          }
        },
      };
      new Function('require', '__filename', 'process', readFileSync(file, 'utf8'))((name: string) => (name === 'electron' ? { app } : own(name)), file, fakeProcess);
    }
    let deliver: (message: unknown) => void = () => undefined;
    browser = new Connection({
      send(raw) {
        const { id, method } = raw as { id: number; method: string };
        if (method !== 'Target.setAutoAttach') return;
        attach().then(
          () => deliver({ id, result: {} }),
          (error: Error) => deliver({ id, error: { code: -32000, message: error.message } }),
        );
      },
      onMessage: (handler) => {
        deliver = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    });
    return {
      browser,
      exited,
      inspector: Promise.reject(new Error('no inspector')),
      onWaitingForInspector: () => undefined,
      get ended() {
        return ended;
      },
      killNow() {
        ended ??= { code: 0, signal: null };
        exit(ended);
      },
      stderrTail: () => [],
    } as unknown as ElectronProcess;
  } as unknown as typeof ElectronProcess);
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'e2e-launch-'));
  const controller = new AbortController();
  const launching = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter()).launch(
    { executable: 'electron', projectRoot: userDataDir, app: { appPath: 'main.js' }, env: {}, userDataDir, events: { log: () => undefined, navigated: () => undefined, versions: () => undefined } },
    { signal: controller.signal, timeoutMs, origin: 'test' },
  );
  launching.catch(() => undefined);
  const becomeReady = (): void => {
    ready = true;
    start();
    app.emit('ready');
  };
  return { app, browser, becomeReady, uncaught, launching, stop: () => controller.abort() };
}

describe('starting an app launched from its path', () => {
  it('holds its ready event and whenReady() until its windows are attached, and runs both past a ready listener that throws', async () => {
    let attach!: () => void;
    const standIn = launchOnStandIn(() => new Promise<void>((resolve) => {
      attach = resolve;
    }), 10_000);
    const seen: string[] = [];
    standIn.app.on('ready', () => {
      seen.push('ready');
      void standIn.app.whenReady().then(() => seen.push('inside ready'));
      throw new Error('listener broke');
    });
    standIn.becomeReady();
    void standIn.app.whenReady().then(() => seen.push('whenReady'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual([]);
    expect(standIn.app.isReady()).toBe(false);

    attach();
    await vi.waitFor(() => expect(seen).toEqual(['ready', 'whenReady', 'inside ready']));
    expect(standIn.app.isReady()).toBe(true);
    expect(standIn.uncaught).toMatchObject([{ message: 'listener broke' }]);
    standIn.stop();
    await expect(standIn.launching).rejects.toThrow();
  });

  it('waits for the target to confirm about:blank and opens as soon as its URL changes', async () => {
    const standIn = launchOnStandIn(async () => {}, 10_000);
    standIn.becomeReady();
    await standIn.app.whenReady();
    const targetInfo = { type: 'page', targetId: 'T1', url: '' };
    vi.spyOn(standIn.browser, 'send').mockImplementation(async (method) => {
      if (method === 'Runtime.evaluate') return { result: { value: ['complete', 'about:blank'] } };
      if (method === 'Target.getTargetInfo') return { targetInfo };
      if (method === 'Browser.getVersion') return { product: 'Chrome/1', userAgent: 'Electron/1' };
      return {};
    });
    const opened = vi.fn();
    void standIn.launching.then(opened);
    vi.useFakeTimers();
    try {
      standIn.browser.root.emit('Target.attachedToTarget', { sessionId: 'S1', targetInfo });
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).not.toHaveBeenCalled();

      targetInfo.url = 'about:blank';
      standIn.browser.root.emit('Target.targetInfoChanged', { targetInfo });
      await vi.advanceTimersByTimeAsync(0);
      expect(opened).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails at once with the reason when it cannot attach to the windows', async () => {
    const standIn = launchOnStandIn(() => Promise.reject(new Error('Target.setAutoAttach is not allowed')), 8_000);
    const begun = Date.now();

    await expect(standIn.launching).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('Target.setAutoAttach is not allowed') });
    expect(Date.now() - begun).toBeLessThan(5_000);
  });
});

it('does not wait for exit when a blocked main process never said it quit', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const blocked = new Promise<never>(() => undefined);
    const evaluate = vi.fn(() => blocked);
    Object.assign(app, { app: { main: { evaluate }, process: { exited: blocked }, quitting: false } });
    const budget = new Budget({ timeoutMs: 3_000, signal: new AbortController().signal, origin: 'test' }, 'app.open');
    const wait = expect(budget.run(() => app.waitForPendingExit(budget))).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_000);
    await wait;
    expect(evaluate).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { said: 'reported its quit', reported: true, answers: [] },
  { said: 'answered once that it was quitting, with no binding to report it on', reported: false, answers: [true] },
])('waits until exit for a main process that $said and is then too busy to answer', async ({ reported, answers }) => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const exited = new Promise<void>((resolve) => setTimeout(resolve, 2_000));
    const evaluate = () => (answers.length > 0 ? Promise.resolve(answers.shift()) : new Promise<never>(() => undefined));
    const running = { main: { evaluate }, process: { exited }, quitting: false };
    Object.assign(app, { app: running });
    const budget = new Budget({ timeoutMs: 5_000, signal: new AbortController().signal, origin: 'test' }, 'app.open');
    const finished = vi.fn();
    const wait = budget.run(() => app.waitForPendingExit(budget)).then(finished);
    await vi.advanceTimersByTimeAsync(100);
    if (reported) running.quitting = true;
    await vi.advanceTimersByTimeAsync(1_899);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('waits for process exit when the inspector disconnects before the first quit probe', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const exited = new Promise<void>((resolve) => setTimeout(resolve, 50));
    const evaluate = vi.fn().mockRejectedValue(new Error('connection closed'));
    Object.assign(app, { app: { main: { evaluate }, process: { exited }, quitting: false } });
    const budget = new Budget({ timeoutMs: 3_000, signal: new AbortController().signal, origin: 'test' }, 'app.open');
    const finished = vi.fn();
    const wait = budget.run(() => app.waitForPendingExit(budget)).then(finished);
    await vi.advanceTimersByTimeAsync(49);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps waiting for a confirmed quit past two seconds, until exit, veto or caller timeout', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    let resolveExited!: (value: object) => void;
    const exited = new Promise<object>((resolve) => { resolveExited = resolve; });
    let quitting = true;
    Object.assign(app, { app: { main: { evaluate: async () => quitting }, process: { exited }, quitting: false } });
    const wait = (timeoutMs: number) => {
      const budget = new Budget({ timeoutMs, signal: new AbortController().signal, origin: 'test' }, 'app.open');
      return budget.run(() => app.waitForPendingExit(budget));
    };
    const timedOut = expect(wait(3_000)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(3_000);
    await timedOut;
    const vetoed = wait(5_000);
    await vi.advanceTimersByTimeAsync(200);
    quitting = false;
    await vi.advanceTimersByTimeAsync(100);
    await vetoed;
    quitting = true;
    const ending = wait(5_000);
    await vi.advanceTimersByTimeAsync(2_500);
    resolveExited({});
    await ending;
  } finally {
    vi.useRealTimers();
  }
});

describe('launchEnv', () => {
  it('gives the app what a process needs to start and draw, never the rest of the run\'s environment', () => {
    const run = { PATH: '/bin', HOME: '/home/ada', DISPLAY: ':99', LC_ALL: 'C', SystemRoot: 'C:\\Windows', OPENAI_API_KEY: 'sk-secret', AI_GATEWAY_API_KEY: 'secret', GITHUB_TOKEN: 'ghs', MODE: 'run', UNSET: undefined };
    expect(launchEnv(run, [])).toEqual({ PATH: '/bin', HOME: '/home/ada', DISPLAY: ':99', LC_ALL: 'C', SystemRoot: 'C:\\Windows' });
  });

  it('adds the engine\'s env option over it, and never ELECTRON_RUN_AS_NODE or NODE_OPTIONS in any case', () => {
    expect(launchEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect' }, [{ PATH: '/app/bin', API_URL: 'http://localhost', electron_run_as_node: '1', Node_Options: '--x' }])).toEqual({ PATH: '/app/bin', API_URL: 'http://localhost' });
  });

  it('lays a test\'s variables over the engine\'s, by name in any case on Windows', () => {
    const layers = [{ TESTBED_MODE: 'engine', KEPT: '1' }, { testbed_mode: 'test' }];
    expect(launchEnv({ Path: 'C:\\bin' }, layers, 'win32')).toEqual({ Path: 'C:\\bin', KEPT: '1', testbed_mode: 'test' });
    expect(launchEnv({ Path: 'C:\\bin' }, [{ PATH: 'C:\\app' }], 'win32')).toEqual({ PATH: 'C:\\app' });
    expect(launchEnv({}, layers, 'linux')).toEqual({ TESTBED_MODE: 'engine', KEPT: '1', testbed_mode: 'test' });
    expect(launchEnv({}, [{ MODE: 'engine' }, { MODE: 'test' }], 'linux')).toEqual({ MODE: 'test' });
  });

  it('leaves out empty variable names and variable names holding =', () => {
    expect(launchEnv({ PATH: '/bin', 'LC_ALL=NODE_OPTIONS': '1' }, [{ '': '1', 'NODE_OPTIONS=--inspect': '1', 'A=B': '2', KEPT: 'yes' }])).toEqual({ PATH: '/bin', KEPT: 'yes' });
  });
});

describe('processArguments', () => {
  it('opens the main process\'s inspector and the DevTools pipe, and no port, before the caller\'s arguments', () => {
    const drawing = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
    expect(processArguments(['/app'], 'win32')).toEqual(['--inspect=0', '--remote-debugging-pipe', '--force-color-profile=srgb', ...drawing, '--disable-features=CalculateNativeWinOcclusion', '/app']);
    expect(processArguments(['--force-color-profile=display-p3-d65', '--disable-features=Other'], 'win32')).toEqual(['--inspect=0', '--remote-debugging-pipe', ...drawing, '--force-color-profile=display-p3-d65', '--disable-features=Other']);
  });

  it('treats switches after -- as positional arguments', () => {
    const args = processArguments(['/app', '--', '--no-sandbox'], 'linux');
    expect(args.slice(0, args.indexOf('--'))).toContain('--no-sandbox');
    expect(args.slice(-3)).toEqual(['/app', '--', '--no-sandbox']);
  });

  it('turns Chromium\'s sandbox off on Linux, once', () => {
    expect(processArguments([], 'linux')).toContain('--no-sandbox');
    expect(processArguments(['--no-sandbox'], 'linux').filter((argument) => argument === '--no-sandbox')).toHaveLength(1);
    expect(processArguments([], 'win32')).not.toContain('--no-sandbox');
  });

  it('keeps macOS from asking to reopen the windows of an app that quit uncleanly, after the app\'s path and arguments', () => {
    expect(processArguments(['/app', '--greeting=hi'], 'darwin').slice(-4)).toEqual(['/app', '--greeting=hi', '-ApplePersistenceIgnoreState', 'YES']);
    expect(processArguments(['/app'], 'linux')).not.toContain('-ApplePersistenceIgnoreState');
  });
});

describe('keyChord', () => {
  it('splits a key of the contract grammar into the key and the modifiers held with it', () => {
    expect(keyChord('Enter')).toEqual({ key: 'Enter', modifiers: [] });
    expect(keyChord('Space')).toEqual({ key: 'Space', modifiers: [] });
    expect(keyChord('Shift+Space')).toEqual({ key: 'Space', modifiers: ['Shift'] });
    expect(keyChord('ControlOrMeta+A')).toEqual({ key: 'A', modifiers: ['ControlOrMeta'] });
    expect(keyChord('Shift++')).toEqual({ key: '+', modifiers: ['Shift'] });
  });

  it('refuses a key the keyboard has none for', () => {
    expect(() => keyChord('é')).toThrow(/cannot press/);
    expect(() => keyChord('Not+A+Key+At+All')).toThrow(/not a key of the contract grammar/);
  });
});
