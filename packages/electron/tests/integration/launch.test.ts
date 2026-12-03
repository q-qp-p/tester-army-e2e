/**
 * Launching and quitting real apps: the shapes of app that a launcher which
 * waits on every window, or on the main process's inspector, cannot start.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { Transformer } from '@napi-rs/image';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineAttemptContext, OperationContext, SemanticNode } from '@e2e-dev/core/engine';
import type { Protocol } from 'devtools-protocol';
import { pressKey } from '../../src/actions.ts';
import { AppProcess, type LaunchSetup } from '../../src/app-process.ts';
import { Budget, withBudget } from '../../src/budget.ts';
import type { Connection } from '../../src/cdp/connection.ts';
import { screenshotFile, withPixels } from '../../src/capture.ts';
import { DevTools } from '../../src/devtools.ts';
import { ensureFfmpeg } from '../../src/ffmpeg.ts';
import { locateIn, projectRead, readWindow } from '../../src/locate.ts';
import { resolveOptions } from '../../src/options.ts';
import { ElectronSurface } from '../../src/surface.ts';
import { Recorder } from '../../src/video.ts';
import { DialogRouter } from '../../src/dialogs.ts';
import { Windows, type AppWindow } from '../../src/windows.ts';
import { electronBinary } from './electron-binary.ts';

const LOADED = `new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Loaded</title><h1>Loaded</h1>')`;
/** Whether a window whose pixels a test reads is shown: Windows captures nothing of a hidden one, and Linux draws on a virtual display. Hidden on macOS, where a shown one would take the developer's screen. */
const SHOWN = process.platform !== 'darwin';
/**
 * How long a test keeps a window on screen before the app hides it. A window
 * hidden the moment it loaded can have drawn nothing yet, and a capture of
 * one sometimes never returns on Windows and Linux: a gap of its own, which
 * these tests leave out.
 */
const SHOWN_MS = 1000;
const directories: string[] = [];
const apps: AppProcess[] = [];

interface Launched {
  readonly app: AppProcess;
  readonly windows: Windows;
  readonly dialogs: DialogRouter;
  readonly logs: string[];
  readonly directory: string;
  /** Launches; with `spentMs`, after the operation spent that much of its time, as a restart's quit does. */
  launch(timeoutMs?: number, signal?: AbortSignal, spentMs?: number): Promise<void>;
}

/** An app whose main script runs `body` once Electron is ready, with `electron`'s exports in scope. */
function appWith(body: string, launchArguments: readonly string[] = []): Launched {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-launch-'));
  directories.push(directory);
  writeFileSync(path.join(directory, 'main.js'), `const { app, BrowserWindow, WebContentsView } = require('electron');\n${body}\n`);
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'launch-test', main: 'main.js' }));
  const windows = new Windows();
  const dialogs = new DialogRouter();
  const app = new AppProcess(resolveOptions({}), windows, dialogs);
  apps.push(app);
  const logs: string[] = [];
  const attempt = { appLog: (entry: { readonly text: string }) => void logs.push(entry.text), navigation: () => undefined, environment: () => undefined } as unknown as EngineAttemptContext;
  const setup: LaunchSetup = { executable: electronBinary(), projectRoot: directory, app: { appPath: '.', launchArguments }, env: process.env, userDataDir: path.join(directory, 'data'), attempt };
  return {
    app,
    windows,
    dialogs,
    logs,
    directory,
    launch: async (timeoutMs = 20_000, signal = new AbortController().signal, spentMs) => {
      const operation = { signal, timeoutMs, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
      if (spentMs === undefined) return await app.launch(setup, operation);
      const budget = new Budget(operation, 'app.open');
      await new Promise((resolve) => setTimeout(resolve, spentMs));
      await app.launch(setup, operation, budget);
    },
  };
}

/** The processes started from an app's directory that are still alive. */
function processesOf(directory: string): string[] {
  if (process.platform === 'win32') return [];
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((line) => line.includes(directory));
}

async function gone(directory: string): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (processesOf(directory).length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.quit({ timeoutMs: 1000 }, 1000);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('launch', () => {
  it('opens an app beside a window that loads nothing, which is no window to read', async () => {
    const { app, windows, launch } = appWith(`app.whenReady().then(() => { new BrowserWindow({ show: false }); ${LOADED}; });`);
    await launch();
    expect(windows.open()).toHaveLength(1);
    expect(await windows.require().page.title()).toBe('Loaded');
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length, undefined)).toBe(2);
  });

  it('lists a <webview> guest as a window of its own', async () => {
    const page = `<title>Host</title><webview src="data:text/html,<title>Guest</title>"></webview>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    // A window is listed once it starts loading, before its document has a title.
    await expect.poll(() => Promise.all(windows.open().map((window) => window.page.title()))).toEqual(['Host', 'Guest']);
  });

  it('opens an app with a view that loads nothing', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => { const window = new BrowserWindow({ show: false }); window.contentView.addChildView(new WebContentsView()); window.loadURL('data:text/html,<title>Loaded</title>'); });`);
    await launch();
    expect(windows.open()).toHaveLength(1);
  });

  it('waits for a window that loads its page late, and makes a blank one a window once it loads', async () => {
    const { app, windows, launch } = appWith(`app.whenReady().then(() => { const late = new BrowserWindow({ show: false }); setTimeout(() => late.loadURL('data:text/html,<title>Late</title>'), 700); globalThis.late = late; });`);
    await launch();
    expect(await windows.require().page.title()).toBe('Late');
    await app.evaluate(({ BrowserWindow }) => void new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Second</title>'), undefined);
    await expect.poll(() => windows.open().length).toBe(2);
  });

  it('waits for a first page its server is slow to send', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => {
      const server = require('node:http').createServer((_request, response) => setTimeout(() => response.end('<title>Slow</title><h1>Slow</h1>'), 800));
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await launch();
    const { page } = windows.require();
    const { result } = await page.session.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
    expect(result.value).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(await page.title()).toBe('Slow');
  });

  it('opens on the window that loads when the first one closes before it ever does', async () => {
    const { windows, launch } = appWith(`app.on('window-all-closed', () => {}); app.whenReady().then(() => {
      const server = require('node:http').createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.write('<title>Splash</title><p>partial'); });
      server.listen(0, '127.0.0.1', () => {
        const splash = new BrowserWindow({ show: false });
        splash.loadURL('http://127.0.0.1:' + server.address().port + '/').catch(() => {});
        setTimeout(() => splash.destroy(), 600);
        setTimeout(() => { ${LOADED}; }, 900);
      });
    });`);
    await launch(5000);
    expect(await windows.require().page.title()).toBe('Loaded');
  });

  it('reads the window that loaded, not a first one still on its way', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => {
      const server = require('node:http').createServer((_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.write('<title>Splash</title><p>partial'); });
      server.listen(0, '127.0.0.1', () => {
        new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/').catch(() => {});
        setTimeout(() => { ${LOADED}; }, 500);
      });
    });`);
    await launch(5000);
    expect(windows.open()).toHaveLength(2);
    expect(await windows.require().page.title()).toBe('Loaded');
  });

  it('quotes a last stderr line that has no newline', async () => {
    const { launch } = appWith(`process.stderr.write('license failure'); process.exit(3);`);
    expect(String(await launch().then(() => undefined, (error: unknown) => error))).toMatch(/license failure/);
  });

  it('quotes no part of a long stderr line, which could cut a secret that holds white space', async () => {
    const { launch } = appWith(`process.stderr.write('short line\\n' + 'x'.repeat(498) + ' secret value ' + 'y'.repeat(5000) + '\\n'); process.exit(3);`);
    const message = String(await launch().then(() => undefined, (error: unknown) => error));
    expect(message).toContain('short line\n(a line of 5512 characters)');
    expect(message).not.toMatch(/x{2}|secret/);
    expect(message.length).toBeLessThan(2000);
  });

  it('says how the app ended, with what it wrote to stderr, when it quits before a window', async () => {
    const { directory, launch } = appWith(`console.error('license check failed'); process.exit(3);`);
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'INVALID_STATE' });
    expect(String(failure)).toMatch(/the app quit before it opened a window \(with exit code 3\)\. The app wrote to stderr:\n(.*\n)*license check failed/);
    expect(await gone(directory)).toBe(true);
  });

  it('says a window that loaded nothing is why no window opened, and leaves no process', async () => {
    const { directory, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }));`);
    const failure = await launch(2000).then(() => undefined, (error: unknown) => error);
    expect(String(failure)).toMatch(/opened no window that loaded a page within \d+ms: 1 window has loaded nothing yet/);
    expect(await gone(directory)).toBe(true);
  });

  it('says why a launch failed when the operation spent part of its time before it, as a restart\'s quit does', async () => {
    const { launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }));`);
    // The operation's signal ends with its time, as the runner's does; the quit before the launch spent half of it.
    const failure = await launch(4000, AbortSignal.timeout(4000), 2000).then(() => undefined, (error: unknown) => error);
    expect(failure).not.toMatchObject({ code: 'CANCELLED' });
    expect(String(failure)).toMatch(/1 window has loaded nothing yet/);
  });

  it('reports why a launch failed within the operation\'s time, for an app whose main process is stuck', async () => {
    const { directory, launch } = appWith(`app.whenReady().then(() => { new BrowserWindow({ show: false }); const until = Date.now() + 60_000; while (Date.now() < until); });`);
    const started = Date.now();
    const failure = await launch(8000, AbortSignal.timeout(8000)).then(() => undefined, (error: unknown) => error);
    // Its reasons and its quit fit in what the launch left, so the caller's own timeout never takes the failure's place.
    expect(Date.now() - started).toBeLessThan(8000);
    expect(String(failure)).toMatch(/the app opened no window within \d+ms/);
    expect(await gone(directory)).toBe(true);
  });

  it('gives the first window nearly all of the launch\'s time, keeping only a moment to say why it failed', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => setTimeout(() => { ${LOADED}; }, 2500));`);
    await launch(4000);
    expect(windows.open()).toHaveLength(1);
  });

  it('starts no app when the operation spent all its time before the launch', async () => {
    const { directory, launch } = appWith(`require('node:fs').writeFileSync(require('node:path').join(__dirname, 'started'), '1'); app.whenReady().then(() => { ${LOADED}; });`);
    const failure = await launch(500, AbortSignal.timeout(5000), 700).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(existsSync(path.join(directory, 'started'))).toBe(false);
  });

  it('kills the whole app when its launch is cancelled', async () => {
    const { directory, launch } = appWith(`app.whenReady().then(() => { new BrowserWindow({ show: false }); require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ready'), '1'); });`);
    const cancel = new AbortController();
    const launching = launch(20_000, cancel.signal).then(() => undefined, (error: unknown) => error);
    await expect.poll(() => existsSync(path.join(directory, 'ready')), { timeout: 10_000 }).toBe(true);
    cancel.abort();
    expect(await launching).toMatchObject({ code: 'CANCELLED' });
    expect(await gone(directory)).toBe(true);
  });

  it('says the binary could not be started', async () => {
    const launched = appWith(`app.quit();`);
    const windows = new Windows();
    const app = new AppProcess(resolveOptions({}), windows, new DialogRouter());
    const attempt = { appLog: () => undefined, navigation: () => undefined, environment: () => undefined } as unknown as EngineAttemptContext;
    const setup: LaunchSetup = { executable: path.join(launched.directory, 'no-such-binary'), projectRoot: launched.directory, app: { appPath: '.' }, env: process.env, userDataDir: path.join(launched.directory, 'data'), attempt };
    const failure = await app.launch(setup, { signal: new AbortController().signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/could not launch .*no-such-binary with \.: spawn .* ENOENT/) });
  });
});

describe('quit', () => {
  it('quits the app through its own quit handlers, and kills one that refuses to go', async () => {
    const polite = appWith(`app.on('will-quit', () => require('node:fs').writeFileSync(require('node:path').join(__dirname, 'quit-handled'), '1')); app.whenReady().then(() => { ${LOADED}; });`);
    await polite.launch();
    await polite.app.quit({ timeoutMs: 5000 }, 5000);
    expect(processesOf(polite.directory)).toEqual([]);
    expect(() => execFileSync('ls', [path.join(polite.directory, 'quit-handled')])).not.toThrow();

    const stubborn = appWith(`app.on('before-quit', (event) => event.preventDefault()); app.whenReady().then(() => { ${LOADED}; });`);
    await stubborn.launch();
    const started = Date.now();
    await stubborn.app.quit({ timeoutMs: 5000 }, 300);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await gone(stubborn.directory)).toBe(true);
  });

  it('notices an app that quits on its own, and says how', async () => {
    const { app, windows, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    await app.evaluate(({ app: main }) => void setTimeout(() => main.exit(4), 20), undefined);
    // The engine reports the app gone once its process has ended, and on Windows a process that called `app.exit()`
    // takes its time to: half a second on a CI runner, and over a second on a busy one. The default second is under that.
    await expect.poll(() => app.running, { timeout: 10_000 }).toBe(false);
    expect(windows.open()).toEqual([]);
    expect(app.notRunning().message).toMatch(/quit on its own with exit code 4/);
  });

  it('closes one window past its beforeunload guard', async () => {
    const { app, windows, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Guarded</title><script>onbeforeunload = (event) => event.preventDefault()</script>'); });`);
    await launch();
    await expect.poll(() => windows.open().length).toBe(2);
    const guarded = windows.open().find((window) => window.page.url().includes('Guarded'))!;
    // Chromium honours the guard only in a page its user has acted in; then an ordinary close is held back.
    await guarded.page.mouse.click(10, 10);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.getTitle() === 'Guarded')?.close(), undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(guarded.page.isClosed()).toBe(false);
    await app.closeWindow(guarded.page);
    expect(guarded.page.isClosed()).toBe(true);
    expect(windows.open()).toHaveLength(1);
  });

  it('does not reload past a beforeunload guard, and keeps the document', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Guarded</title><script>onbeforeunload = (event) => event.preventDefault()</script>'));`);
    await launch();
    await expect.poll(() => windows.open().length).toBe(1);
    const [guarded] = windows.open();
    // Electron cancels the unload with no JavaScript dialog unless the app handles will-prevent-unload, so nothing accepts it.
    await guarded!.page.mouse.click(10, 10);
    await guarded!.page.evaluateInPage('() => { globalThis.marker = 1; }', undefined);
    const reloaded = guarded!.page.reload().then(() => 'reloaded', () => 'closed');
    expect(await Promise.race([reloaded, new Promise((resolve) => setTimeout(() => resolve('held'), 1500))])).toBe('held');
    expect(await guarded!.page.evaluateInPage('() => globalThis.marker ?? null', undefined)).toBe(1);
  });
});

describe('windows', () => {
  it('goes back to the window that opened the one that closed, not the one shown before it', async () => {
    const { app, windows, launch } = appWith(`app.on('web-contents-created', (_event, contents) => contents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { show: false } }))); app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const [first] = windows.open();
    await app.evaluate(({ BrowserWindow }) => void new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Second</title>'), undefined);
    await expect.poll(() => windows.open().length).toBe(2);
    const second = windows.open()[1]!;
    await first!.page.session.send('Runtime.evaluate', { expression: 'void window.open("data:text/html,<title>Popup</title>")', userGesture: true });
    await expect.poll(() => windows.open().length).toBe(3);
    const popup = windows.open()[2]!;
    windows.activate(second);
    windows.activate(popup);
    await app.closeWindow(popup.page);
    expect(windows.current()).toBe(first);
    // A window the main process opened has no opener: the one shown before it is next.
    windows.activate(second);
    await app.closeWindow(second.page);
    expect(windows.current()).toBe(first);
  });

  it('starts the app with the switches of app.launchArguments, Chromium\'s as well as its own', async () => {
    const { app, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`, ['--lang=de', '--no-update-check']);
    await launch();
    expect(await app.evaluate(({ app: main }) => [main.commandLine.getSwitchValue('lang'), process.argv.includes('--no-update-check')], undefined)).toEqual(['de', true]);
  });
});

describe('dialogs', () => {
  const ASKING = `new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Asking</title><script>setTimeout(() => { alert("Heads up"); document.title = String(confirm("Sure?")); }, 50)</script>')`;

  it('dismisses a dialog nothing answers, and holds it as the failure of the next step', async () => {
    const { windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${ASKING}; });`);
    await launch();
    await expect.poll(() => windows.require().page.title()).toBe('false');
    expect(dialogs.take()).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled alert dialog: Heads up; answer it with electron\.onDialog/) });
    // Once: the step after the one it failed goes on.
    expect(dialogs.take()).toBeUndefined();
  });

  it('answers every dialog as the newest handler says, until it is removed', async () => {
    const { windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${ASKING}; });`);
    dialogs.add('dismiss');
    const seen: string[] = [];
    const off = dialogs.add(async (dialog) => {
      seen.push(`${dialog.type}: ${dialog.message}`);
      await dialog.accept();
    });
    await launch();
    await expect.poll(() => windows.require().page.title()).toBe('true');
    expect(seen).toEqual(['alert: Heads up', 'confirm: Sure?']);
    expect(dialogs.take()).toBeUndefined();
    off();
    await windows.require().page.session.send('Runtime.evaluate', { expression: 'document.title = String(confirm("Again?"))' });
    expect(await windows.require().page.title()).toBe('false');
    expect(dialogs.take()).toBeUndefined();
  });

  it('dismisses a dialog its handler leaves open or throws on, and fails the next step', async () => {
    const { windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${ASKING}; });`);
    const off = dialogs.add(() => undefined);
    await launch();
    await expect.poll(() => windows.require().page.title()).toBe('false');
    expect(dialogs.take()).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/returned without calling accept or dismiss for alert dialog: Heads up/) });
    off();
    dialogs.add(() => {
      throw new Error('boom');
    });
    await windows.require().page.session.send('Runtime.evaluate', { expression: 'document.title = String(confirm("Again?"))' });
    expect(await windows.require().page.title()).toBe('false');
    expect(dialogs.take()).toMatchObject({ code: 'ENGINE_FAILURE', message: 'dialog handler failed: boom' });
  });
});

describe('electron.waitForWindow', () => {
  it('shows no window for a wait cancelled while its trigger ran', async () => {
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const first = windows.require();
    const cancel = new AbortController();
    const operation = { signal: cancel.signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const failure = await surface.waitForWindow(async () => {
      await app.evaluate(({ BrowserWindow }) => void new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Second</title>'), undefined);
      await expect.poll(() => windows.open().length).toBe(2);
      cancel.abort();
    }, operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'CANCELLED' });
    expect(windows.current()).toBe(first);
  });

  it('shows no window for a wait cancelled while the window is brought to the front', async () => {
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const first = windows.require();
    const cancel = new AbortController();
    const operation = { signal: cancel.signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const failure = await surface.waitForWindow(async () => {
      await app.evaluate(({ BrowserWindow }) => void new BrowserWindow({ show: false }).loadURL('data:text/html,<title>Second</title>'), undefined);
      await expect.poll(() => windows.open().length).toBe(2);
      const second = windows.open()[1]!;
      // The step is cancelled while the engine raises the new window.
      Object.assign(second.page, {
        bringToFront: () => {
          cancel.abort();
          return Promise.resolve();
        },
      });
    }, operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'CANCELLED' });
    expect(windows.current()).toBe(first);
  });

  it('ends as cancelled, then, when its step is cancelled while its trigger still runs', async () => {
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 50);
    const operation = { signal: cancel.signal, timeoutMs: 2000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const started = Date.now();
    const failure = await surface.waitForWindow(() => new Promise<void>(() => undefined), operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'CANCELLED' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('runs no trigger for a step cancelled before it starts', async () => {
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const cancel = new AbortController();
    cancel.abort();
    const operation = { signal: cancel.signal, timeoutMs: 2000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    let triggered = false;
    const failure = await surface.waitForWindow(() => {
      triggered = true;
      return Promise.resolve();
    }, operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'CANCELLED' });
    expect(triggered).toBe(false);
  });
});

describe('electron.waitForDownload', () => {
  it('fails in its time, and runs no trigger, while the app\'s main process is too busy to answer', async () => {
    const { app, windows, dialogs, directory, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs, attempt: { artifactsDir: path.join(directory, 'artifacts') } });
    // The main process loops for four seconds: nothing it is asked is answered until then.
    void app.evaluate(() => {
      const until = Date.now() + 4000;
      while (Date.now() < until);
    }, undefined).catch(() => undefined);
    let triggered = false;
    const operation = { signal: new AbortController().signal, timeoutMs: 1000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const started = Date.now();
    const failure = await surface.waitForDownload(() => {
      triggered = true;
      return Promise.resolve();
    }, operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'ACTION_FAILED', message: 'no download finished within 1000ms: the app\'s main process did not answer' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(triggered).toBe(false);
  });

  it('ends as cancelled, at once, when its step is cancelled while the busy main process is asked', async () => {
    const { app, windows, dialogs, directory, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs, attempt: { artifactsDir: path.join(directory, 'artifacts') } });
    void app.evaluate(() => {
      const until = Date.now() + 1500;
      while (Date.now() < until);
    }, undefined).catch(() => undefined);
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 50);
    const operation = { signal: cancel.signal, timeoutMs: 1000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const started = Date.now();
    const failure = await surface.waitForDownload(() => Promise.resolve(), operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'CANCELLED', message: 'electron.waitForDownload cancelled' });
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('runs no trigger for a step cancelled while the app was asked for its downloads', async () => {
    const { app, windows, dialogs, directory, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs, attempt: { artifactsDir: path.join(directory, 'artifacts') } });
    const cancel = new AbortController();
    cancel.abort();
    let triggered = false;
    const operation = { signal: cancel.signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const failure = await surface.waitForDownload(() => {
      triggered = true;
      return Promise.resolve();
    }, operation).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ code: 'CANCELLED', message: 'electron.waitForDownload cancelled' });
    expect(triggered).toBe(false);
  });
});

describe('app.back()', () => {
  it('ends once the window shows the page before, loaded', async () => {
    const { app, windows, dialogs, directory, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'a.html')));`);
    writeFileSync(path.join(directory, 'a.html'), '<title>A</title><h1>A</h1>');
    writeFileSync(path.join(directory, 'b.html'), '<title>B</title><h1>B</h1>');
    await launch();
    await app.evaluate(({ BrowserWindow }, file) => BrowserWindow.getAllWindows()[0]?.loadFile(file), path.join(directory, 'b.html'));
    await expect.poll(() => windows.require().page.url()).toMatch(/b\.html$/);
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    await surface.back(operation);
    expect(windows.require().page.url()).toMatch(/a\.html$/);
    expect((await surface.observe(operation)).location).toMatch(/a\.html$/);
  });

  it('ends once the page before has fired its load event, not as its document commits', async () => {
    // The page before holds its load on an image the server answers late, every time it is asked.
    const { app, windows, dialogs, launch } = appWith(`const server = require('node:http').createServer((request, response) => {
      if (request.url === '/slow.svg') {
        setTimeout(() => { response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }); response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'); }, 1500);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      response.end(request.url === '/b' ? '<title>B</title><h1>B</h1>' : '<title>A</title><h1>A</h1><img src="/slow.svg">');
    });
    server.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/a')));`);
    await launch();
    const shown = windows.require().page;
    await shown.evaluateInPage('() => { location.href = "/b"; }', undefined);
    await expect.poll(() => shown.url()).toMatch(/\/b$/);
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 10_000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    await surface.back(operation);
    expect(shown.url()).toMatch(/\/a$/);
    expect(await shown.evaluateInPage('() => document.readyState', undefined)).toBe('complete');
  });

  it('says the back may have happened when the page before is still loading as the step runs out, and refuses one with no page before', async () => {
    // The page before holds its load on an image the server answers well after the step's timeout.
    const { app, windows, dialogs, launch } = appWith(`const server = require('node:http').createServer((request, response) => {
      if (request.url === '/slow.svg') {
        setTimeout(() => { response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }); response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'); }, 5000);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      response.end(request.url === '/b' ? '<title>B</title><h1>B</h1>' : '<title>A</title><h1>A</h1><img src="/slow.svg">');
    });
    server.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/a')));`);
    await launch();
    const shown = windows.require().page;
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 1500, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    // Nothing was sent: there is no page to go back to.
    await expect(surface.back(operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    await shown.evaluateInPage('() => { location.href = "/b"; }', undefined);
    await expect.poll(() => shown.url()).toMatch(/\/b$/);
    // The back was sent and the page before committed, but its load had not ended when the step ran out.
    await expect(surface.back(operation)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(shown.url()).toMatch(/\/a$/);
  });

  it('ends at the page before, not at a navigation a frame of the page it leaves makes on its own', async () => {
    // The page before answers late, and the page it leaves holds a frame that keeps going to another fragment in place.
    const { app, windows, dialogs, launch } = appWith(`const server = require('node:http').createServer((request, response) => {
      const send = (html) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); response.end(html); };
      if (request.url === '/b') return send('<title>B</title><iframe src="/frame"></iframe>');
      if (request.url === '/frame') return send('<script>let n = 0; setInterval(() => location.replace("#" + (n += 1)), 20);</script>');
      setTimeout(() => send('<title>A</title><h1>A</h1>'), 1000);
    });
    server.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/a')));`);
    await launch();
    const shown = windows.require().page;
    await shown.evaluateInPage('() => { location.href = "/b"; }', undefined);
    await expect.poll(() => shown.url()).toMatch(/\/b$/);
    await expect.poll(() => shown.evaluateInPage('() => document.querySelector("iframe")?.contentWindow.location.hash ?? ""', undefined)).not.toBe('');
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 10_000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const framed = shown.childFrameNavigations;
    await surface.back(operation);
    // The frame navigated while the page before was on its way, and none of that ended the step.
    expect(shown.childFrameNavigations).toBeGreaterThan(framed);
    expect(shown.url()).toMatch(/\/a$/);
    expect(await shown.evaluateInPage('() => document.title', undefined)).toBe('A');
  });

  it('ends once the window has gone back to an entry of the same document at the same URL', async () => {
    const page = `<title>Steps</title><h1 id="step">one</h1><script>
      history.pushState({ step: 'two' }, '');
      document.getElementById('step').textContent = 'two';
      addEventListener('popstate', (event) => { document.getElementById('step').textContent = event.state?.step ?? 'one'; });
    </script>`;
    const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    // The renderer is busy as the step starts, so the navigation commits well after the command answers.
    const shown = windows.require().page;
    const navigations = shown.sameDocumentNavigations;
    void shown.evaluateInPage('() => { const until = Date.now() + 300; while (Date.now() < until); }', undefined).catch(() => undefined);
    await surface.back(operation);
    // The window has gone back by the time back() returns, not only been told to.
    expect(shown.sameDocumentNavigations).toBe(navigations + 1);
    expect(await shown.evaluateInPage('() => document.getElementById("step").textContent', undefined)).toBe('one');
  });

  it('ends once the window has gone back to an entry only a frame inside the page made', async () => {
    const { app, windows, dialogs, directory, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'outer.html')));`);
    writeFileSync(path.join(directory, 'outer.html'), '<title>Outer</title><iframe src="inner.html"></iframe>');
    writeFileSync(path.join(directory, 'inner.html'), '<title>Inner</title><h1>Inner</h1>');
    await launch();
    const shown = windows.require().page;
    const innerHash = (): Promise<unknown> => shown.evaluateInPage('() => document.querySelector("iframe").contentWindow.location.hash', undefined);
    await expect.poll(() => shown.evaluateInPage('() => document.querySelector("iframe").contentDocument?.readyState', undefined)).toBe('complete');
    // A fragment the frame goes to is an entry of the window's history the page's own document never sees.
    await shown.evaluateInPage('() => { document.querySelector("iframe").contentWindow.location.hash = "two"; }', undefined);
    await expect.poll(innerHash).toBe('#two');
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    await surface.back(operation);
    expect(await innerHash()).toBe('');
  });

  it('ends once the window has gone back to an entry a cross-origin frame in its own renderer made', async () => {
    // The page is on 127.0.0.1 and its frame on localhost: another site, which Chromium puts in another renderer.
    const { app, windows, dialogs, launch } = appWith(`const http = require('node:http');
    const serve = (html) => http.createServer((request, response) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); response.end(html(request)); });
    const inner = serve(() => '<title>Inner</title><h1>Inner</h1>');
    inner.listen(0, '127.0.0.1', () => {
      const outer = serve(() => '<title>Outer</title><iframe src="http://localhost:' + inner.address().port + '/inner"></iframe>');
      outer.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + outer.address().port + '/outer')));
    });`);
    await launch();
    const shown = windows.require().page;
    const browser = (app as unknown as { readonly app: { readonly process: { readonly browser: Connection } } }).app.process.browser;
    const { root } = browser;
    const frameTarget = async (): Promise<Protocol.Target.TargetInfo | undefined> => (await root.send('Target.getTargets')).targetInfos.find((info) => info.type === 'iframe');
    await expect.poll(async () => (await frameTarget())?.url ?? '').toMatch(/^http:\/\/localhost:\d+\/inner$/);
    const frame = await frameTarget();
    if (frame === undefined) throw new Error('the frame is not in a renderer of its own');
    const { sessionId } = await root.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
    const inner = browser.session(sessionId);
    const innerHash = async (): Promise<unknown> => ((await inner.send('Runtime.evaluate', { expression: 'location.hash', returnByValue: true })).result.value);
    await expect.poll(async () => (await inner.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })).result.value).toBe('complete');
    // A fragment the frame goes to is an entry of the window's history that neither the page's document nor its renderer sees.
    await inner.send('Runtime.evaluate', { expression: 'location.hash = "two"' });
    await expect.poll(innerHash).toBe('#two');
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    await surface.back(operation);
    expect(await innerHash()).toBe('');
    expect(shown.url()).toMatch(/\/outer$/);
  });

  it('ends once the window has gone back to the document a cross-origin frame in its own renderer showed before', async () => {
    // The page is on 127.0.0.1 and its frame on localhost: another site, which Chromium puts in another renderer.
    const { app, windows, dialogs, launch } = appWith(`const http = require('node:http');
    const serve = (html) => http.createServer((request, response) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); response.end(html(request)); });
    const inner = serve((request) => '<title>' + request.url + '</title><h1>' + request.url + '</h1>');
    inner.listen(0, '127.0.0.1', () => {
      const outer = serve(() => '<title>Outer</title><iframe src="http://localhost:' + inner.address().port + '/inner"></iframe>');
      outer.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + outer.address().port + '/outer')));
    });`);
    await launch();
    const shown = windows.require().page;
    const { root } = (app as unknown as { readonly app: { readonly process: { readonly browser: Connection } } }).app.process.browser;
    const frameUrl = async (): Promise<string> => (await root.send('Target.getTargets')).targetInfos.find((info) => info.type === 'iframe')?.url ?? '';
    await expect.poll(frameUrl).toMatch(/^http:\/\/localhost:\d+\/inner$/);
    // The frame goes to another document: an entry of the window's history that neither the page's document nor its renderer sees.
    const frame = await shown.evaluateInPage('() => document.querySelector("iframe").src', undefined);
    await shown.evaluateInPage('(url) => { document.querySelector("iframe").src = url + "2"; }', frame);
    await expect.poll(frameUrl).toMatch(/\/inner2$/);
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    await surface.back(operation);
    expect(await frameUrl()).toMatch(/\/inner$/);
    expect(shown.url()).toMatch(/\/outer$/);
  });

  it('ends once the window has gone back to an entry a cross-origin frame inside a cross-origin frame made', async () => {
    // The page and the innermost frame are on 127.0.0.1, the frame between them on localhost. The innermost frame's parent is in
    // another renderer, so DevTools gives it a target of its own, which only the session of the frame between them is told about.
    const { app, windows, dialogs, launch } = appWith(`const http = require('node:http');
    const serve = (html) => http.createServer((request, response) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); response.end(html(request)); });
    const deep = serve(() => '<title>Deep</title><h1>Deep</h1>');
    deep.listen(0, '127.0.0.1', () => {
      const middle = serve(() => '<title>Middle</title><iframe src="http://127.0.0.1:' + deep.address().port + '/deep"></iframe>');
      middle.listen(0, '127.0.0.1', () => {
        const outer = serve(() => '<title>Outer</title><iframe src="http://localhost:' + middle.address().port + '/middle"></iframe>');
        outer.listen(0, '127.0.0.1', () => app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + outer.address().port + '/outer')));
      });
    });`);
    await launch();
    const shown = windows.require().page;
    const browser = (app as unknown as { readonly app: { readonly process: { readonly browser: Connection } } }).app.process.browser;
    const { root } = browser;
    const deepTarget = async (): Promise<Protocol.Target.TargetInfo | undefined> => (await root.send('Target.getTargets')).targetInfos.find((info) => info.type === 'iframe' && info.url.endsWith('/deep'));
    await expect.poll(async () => (await deepTarget())?.url ?? '').toMatch(/^http:\/\/127\.0\.0\.1:\d+\/deep$/);
    const frame = await deepTarget();
    if (frame === undefined) throw new Error('the innermost frame is not in a renderer of its own');
    const { sessionId } = await root.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
    const deep = browser.session(sessionId);
    const deepHash = async (): Promise<unknown> => ((await deep.send('Runtime.evaluate', { expression: 'location.hash', returnByValue: true })).result.value);
    await expect.poll(async () => (await deep.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })).result.value).toBe('complete');
    // A fragment the innermost frame goes to is an entry of the window's history that neither the page's session nor the middle frame's sees.
    await deep.send('Runtime.evaluate', { expression: 'location.hash = "two"' });
    await expect.poll(deepHash).toBe('#two');
    const surface = new ElectronSurface(resolveOptions({}));
    Object.assign(surface, { app, windowList: windows, dialogs });
    const operation = { signal: new AbortController().signal, timeoutMs: 5000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    await surface.back(operation);
    expect(await deepHash()).toBe('');
    expect(shown.url()).toMatch(/\/outer$/);
  });
});

describe('electron.evaluate', () => {
  it('returns a number JSON has no word for, and refuses an argument that is not JSON as the test\'s own mistake', async () => {
    const { app, launch } = appWith(`app.whenReady().then(() => { ${LOADED}; });`);
    await launch();
    expect(await app.evaluate(() => Number.NaN, undefined)).toBeNaN();
    expect(await app.evaluate(() => Number.POSITIVE_INFINITY, undefined)).toBe(Number.POSITIVE_INFINITY);
    expect(await app.evaluate(({ BrowserWindow }) => typeof BrowserWindow.getAllWindows()[0], undefined)).toBe('object');
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0], undefined)).toBeTypeOf('object');
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(await app.evaluate(() => 1, cyclic).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => 1, 10n).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    // The protocol would send these as null, or leave them out: the function would run on other data than the test's.
    expect(await app.evaluate(() => 1, { value: Number.POSITIVE_INFINITY }).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => 1, { fn: () => 42 }).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => 1, { id: 1, extra: undefined }).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => 1, { at: new Date(0) }).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await app.evaluate(() => { throw new Error('mine'); }, undefined).then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'EVALUATE_FAILED', message: 'electron.evaluate: Error: mine' });
  });
});

describe('downloads', () => {
  it.skipIf(process.platform === 'win32')('saves inside the attempt a download from a session the app made before any window used it', async () => {
    const launched = appWith(`app.setPath('downloads', require('node:path').join(__dirname, 'outside'));
      app.whenReady().then(() => {
        require('electron').session.fromPartition('persist:later');
        const server = require('node:http').createServer((request, response) => {
          if (request.url !== '/file') return response.end('<title>Loaded</title>');
          response.setHeader('Content-Disposition', 'attachment; filename="later.txt"');
          response.end('later');
        });
        server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
      });`);
    await launched.launch();
    const origin = new URL(launched.windows.require().page.url()).origin;
    await launched.app.evaluate(({ BrowserWindow, session }, url) => {
      new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition('persist:later') } }).webContents.downloadURL(url);
    }, `${origin}/file`);
    const downloads = path.join(launched.directory, 'data', 'Downloads');
    await expect.poll(() => (existsSync(downloads) ? readdirSync(downloads) : [])).toContain('later.txt');
    expect(existsSync(path.join(launched.directory, 'outside', 'later.txt'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('numbers a download whose name the app took itself, by a download or a file written after launch', async () => {
    const launched = appWith(`let first = true;
      app.whenReady().then(() => {
        require('electron').session.defaultSession.on('will-download', (_event, item) => {
          // The app saves its first download itself, under the name it suggests.
          if (first) item.setSavePath(require('node:path').join(app.getPath('downloads'), item.getFilename()));
          first = false;
        });
        const server = require('node:http').createServer((request, response) => {
          if (request.url === '/') return response.end('<title>Loaded</title>');
          response.setHeader('Content-Disposition', 'attachment; filename="' + request.url.slice(1) + '"');
          response.end(request.url);
        });
        server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
      });`);
    await launched.launch();
    const origin = new URL(launched.windows.require().page.url()).origin;
    const downloads = path.join(launched.directory, 'data', 'Downloads');
    const download = async (name: string, expected: string): Promise<void> => {
      await launched.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(url), `${origin}/${name}`);
      await expect.poll(() => (existsSync(downloads) ? readdirSync(downloads).toSorted() : [])).toContain(expected);
    };
    await download('report.txt', 'report.txt');
    await download('report.txt', 'report (1).txt');
    // A file the app wrote there itself after launch.
    writeFileSync(path.join(downloads, 'notes.txt'), 'the app\'s own');
    await download('notes.txt', 'notes (1).txt');
    expect(readFileSync(path.join(downloads, 'report.txt'), 'utf8')).toBe('/report.txt');
    expect(readFileSync(path.join(downloads, 'notes.txt'), 'utf8')).toBe('the app\'s own');
  });

  it.skipIf(process.platform === 'win32')('numbers a download whose name the app took for one still downloading, with no file of that name on disk', async () => {
    const launched = appWith(`let first = true;
      app.whenReady().then(() => {
        require('electron').session.defaultSession.on('will-download', (_event, item) => {
          // The app saves its first download itself, under the name it suggests.
          if (first) item.setSavePath(require('node:path').join(app.getPath('downloads'), item.getFilename()));
          first = false;
        });
        const server = require('node:http').createServer((request, response) => {
          if (request.url === '/') return response.end('<title>Loaded</title>');
          response.setHeader('Content-Disposition', 'attachment; filename="report.txt"');
          if (request.url === '/now') return response.end('now');
          // The first download never finishes: Chromium starts a download once it has a kilobyte of the body.
          response.write(' '.repeat(2048));
        });
        server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
      });`);
    await launched.launch();
    const origin = new URL(launched.windows.require().page.url()).origin;
    const downloads = path.join(launched.directory, 'data', 'Downloads');
    const download = (route: string): Promise<unknown> => launched.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(url), `${origin}${route}`);
    const placed = async (): Promise<string[][]> => (await launched.app.downloads()).map(({ path: saved, state }) => [path.basename(saved), state]);
    await download('/held');
    await expect.poll(placed).toEqual([['report.txt', 'progressing']]);
    // Chromium writes the file as soon as the app names it, so it is removed: only the name the app took is left to number around.
    await expect.poll(() => existsSync(path.join(downloads, 'report.txt'))).toBe(true);
    rmSync(path.join(downloads, 'report.txt'));
    await download('/now');
    await expect.poll(placed).toEqual([
      ['report.txt', 'progressing'],
      ['report (1).txt', 'completed'],
    ]);
    expect(readFileSync(path.join(downloads, 'report (1).txt'), 'utf8')).toBe('now');
  });

  it.skipIf(process.platform === 'win32')('gives a download the name of one the app saved in a folder of its own', async () => {
    const launched = appWith(`let first = true;
      app.whenReady().then(() => {
        require('electron').session.defaultSession.on('will-download', (_event, item) => {
          // The app saves its first download itself, in a folder outside the downloads folder.
          if (first) item.setSavePath(require('node:path').join(__dirname, 'exports', item.getFilename()));
          first = false;
        });
        const server = require('node:http').createServer((request, response) => {
          if (request.url === '/') return response.end('<title>Loaded</title>');
          response.setHeader('Content-Disposition', 'attachment; filename="' + request.url.slice(1) + '"');
          response.end(request.url);
        });
        server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
      });`);
    await launched.launch();
    const origin = new URL(launched.windows.require().page.url()).origin;
    const downloads = path.join(launched.directory, 'data', 'Downloads');
    const exports = path.join(launched.directory, 'exports');
    const download = async (name: string): Promise<void> => {
      await launched.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(url), `${origin}/${name}`);
    };
    await download('report.txt');
    await expect.poll(() => (existsSync(exports) ? readdirSync(exports) : [])).toContain('report.txt');
    await download('report.txt');
    await expect.poll(() => (existsSync(downloads) ? readdirSync(downloads) : [])).toEqual(['report.txt']);
  });
});

describe('an app with no inspector', () => {
  it.skipIf(process.platform === 'win32')('opens and saves a download inside the attempt', async () => {
    const launched = appWith(`app.whenReady().then(() => {
      const server = require('node:http').createServer((request, response) => {
        if (request.url !== '/file') return response.end('<title>Loaded</title><a href="/file">file</a>');
        response.setHeader('Content-Disposition', 'attachment; filename="saved.txt"');
        response.end('saved');
      });
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    // Drops the engine's first switch, --inspect=0, as a binary with the EnableNodeCliInspectArguments fuse off ignores it.
    const wrapper = path.join(launched.directory, 'no-inspector');
    writeFileSync(wrapper, `#!/bin/sh\nshift\nexec "${electronBinary()}" "$@"\n`, { mode: 0o755 });
    const attempt = { appLog: (entry: { readonly text: string }) => void launched.logs.push(entry.text), navigation: () => undefined, environment: () => undefined } as unknown as EngineAttemptContext;
    const data = path.join(launched.directory, 'data');
    const setup: LaunchSetup = { executable: wrapper, projectRoot: launched.directory, app: { appPath: '.' }, env: process.env, userDataDir: data, attempt };
    await launched.app.launch(setup, { signal: new AbortController().signal, timeoutMs: 20_000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext);
    expect(launched.logs.join('\n')).toMatch(/opened no inspector/);
    expect(await launched.app.evaluate(() => 1, undefined).then(() => undefined, (error: unknown) => error)).toMatchObject({ message: expect.stringMatching(/opened no inspector/) });
    await launched.windows.require().page.evaluate(() => document.querySelector('a')?.click());
    await expect.poll(() => (existsSync(path.join(data, 'Downloads')) ? readdirSync(path.join(data, 'Downloads')) : [])).toContain('saved.txt');
  });

  it.skipIf(process.platform === 'win32')('takes its own directory from the window the launch ends on, when the splash it waited for closes during setup', async () => {
    const launched = appWith(`app.on('window-all-closed', () => {}); app.whenReady().then(() => {
      const splash = new BrowserWindow({ show: false });
      splash.webContents.once('did-finish-load', () => setTimeout(() => {
        splash.destroy();
        new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'bundle', 'ui', 'index.html'));
      }, 150));
      splash.loadFile(require('node:path').join(__dirname, 'bundle', 'splash', 'index.html'));
    });`);
    for (const part of ['splash', 'ui']) {
      mkdirSync(path.join(launched.directory, 'bundle', part), { recursive: true });
      writeFileSync(path.join(launched.directory, 'bundle', part, 'index.html'), `<title>${part}</title>`);
    }
    // A packaged app's binary: no app path on the command line, and no inspector to report one.
    const wrapper = path.join(launched.directory, 'packaged');
    writeFileSync(wrapper, `#!/bin/sh\nshift\nexec "${electronBinary()}" "${launched.directory}" "$@"\n`, { mode: 0o755 });
    const attempt = { appLog: (entry: { readonly text: string }) => void launched.logs.push(entry.text), navigation: () => undefined, environment: () => undefined } as unknown as EngineAttemptContext;
    const setup: LaunchSetup = { executable: wrapper, projectRoot: launched.directory, app: {}, env: process.env, userDataDir: path.join(launched.directory, 'data'), attempt };
    await launched.app.launch(setup, { signal: new AbortController().signal, timeoutMs: 20_000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext);
    expect(await launched.windows.require().page.title()).toBe('ui');
    expect(launched.app.appDirectory).toBe(realpathSync(path.join(launched.directory, 'bundle', 'ui')));
  });
});

describe('values and states read from the DOM', () => {
  it('reads an editing host\'s text, an option\'s value, and a hidden switch\'s checked state', async () => {
    const page = `<body><div contenteditable data-testid="editor">Hello</div><div contenteditable hidden data-testid="hidden-editor">Hidden <b>text</b></div><select data-testid="country"><option data-testid="us" value="us">United States</option><option data-testid="plain">Plain text</option></select><div role="switch" aria-checked="true" data-testid="switch" hidden>Wi-Fi</div></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    const byTestId = (testId: string): SemanticNode | undefined => nodes.find((node) => node.testId === testId);
    expect(byTestId('editor')?.value).toBe('Hello');
    expect(byTestId('hidden-editor')?.value).toBe('Hidden text');
    expect(byTestId('us')?.value).toBe('us');
    expect(byTestId('plain')?.value).toBe('Plain text');
    expect(byTestId('switch')?.states?.checked).toBe(true);
  });

  it('reads a hidden control as disabled by a fieldset in its own tree only', async () => {
    const page = `<body><fieldset disabled><div id="host"></div><input type="checkbox" data-testid="light" style="display:none"></fieldset><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input type="checkbox" data-testid="shadowed" style="display:none">';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    const light = nodes.find((node) => node.testId === 'light');
    const shadowed = nodes.find((node) => node.testId === 'shadowed');
    expect([light?.states?.disabled, shadowed === undefined, Boolean(shadowed?.states?.disabled)]).toEqual([true, false, false]);
  });

  it('reads the role an inherited aria-disabled needs from the first valid role token, and a hidden cell\'s from its table', async () => {
    const hidden = 'style="display:none"';
    const page = `<body><div aria-disabled="true">
      <div role="x-foo button" data-testid="listed" ${hidden}>Save</div>
      <table role="grid"><tr><td data-testid="gridcell" ${hidden}>1</td></tr></table>
      <table><tr><td data-testid="cell" ${hidden}>1</td></tr></table>
      <table><tr><th data-testid="lone" ${hidden}>Name</th></tr></table>
      <table><tr><th data-testid="header" ${hidden}>Name</th></tr><tr><td>1</td></tr></table>
    </div></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    // A missing node fails the test: `undefined` must mean a projected node with no disabled state.
    const disabled = (testId: string): boolean | undefined => {
      const node = nodes.find((each) => each.testId === testId);
      if (node === undefined) throw new Error(`no node with test id ${testId}`);
      return node.states?.disabled;
    };
    expect(['listed', 'gridcell', 'cell', 'lone', 'header'].map(disabled)).toEqual([true, true, undefined, undefined, true]);
  });

  it('reads a hidden control slotted into a shadow tree as disabled by a fieldset around its host', async () => {
    const page = `<body><fieldset disabled><div id="host"><input type="checkbox" data-testid="slotted" style="display:none"></div></fieldset><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div>';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    const slotted = nodes.find((node) => node.testId === 'slotted');
    expect(slotted).toBeDefined();
    expect(slotted?.states?.disabled).toBe(true);
  });

  it('reads a hidden control in a shadow tree as enabled when a fieldset in a nested component\'s shadow tree is disabled', async () => {
    // A Lit-style app: the control sits in #outer's shadow tree, slotted into an inner component whose own shadow tree
    // wraps the slot in a disabled fieldset. The fieldset is in another tree, so the browser does not disable it.
    const page = `<body><div id="outer"></div><script>
      customElements.define('x-group', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<fieldset disabled><slot></slot></fieldset>'; } });
      document.getElementById('outer').attachShadow({ mode: 'open' }).innerHTML = '<x-group><input type="checkbox" data-testid="nested" style="display:none"></x-group>';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    expect(await window.page.evaluate(() => document.getElementById('outer')?.shadowRoot?.querySelector('input')?.matches(':disabled'))).toBe(false);
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    const nested = nodes.find((node) => node.testId === 'nested');
    expect(nested).toBeDefined();
    expect(nested?.states?.disabled).toBe(false);
  });
});

describe('a checkbox its label draws', () => {
  it('is shown through a label in its own shadow tree, and not through a label outside it', async () => {
    const page = `<body><label for="inner">Outside</label><div id="host"></div><div id="paired"></div><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input type="checkbox" id="inner" data-testid="inner" style="display:none">';
      document.getElementById('paired').attachShadow({ mode: 'open' }).innerHTML = '<div><label for="pair">Box</label></div><div><input type="checkbox" id="pair" data-testid="pair" style="display:none"></div>';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    const pair = nodes.find((node) => node.testId === 'pair');
    expect(pair).toBeDefined();
    expect(pair?.states?.hidden).toBeUndefined();
    expect(nodes.find((node) => node.testId === 'inner')?.states?.hidden).toBe(true);
  });

  it('is shown through a label around the host of the shadow tree it is slotted into', async () => {
    const page = `<body><label>Wrapped <span id="host"><input type="checkbox" data-testid="wrapped" style="display:none"></span></label><script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<b><slot></slot></b>';
    </script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    const wrapped = nodes.find((node) => node.testId === 'wrapped');
    expect(wrapped).toBeDefined();
    expect(wrapped?.states?.hidden).toBeUndefined();
  });
});

describe('a modal dialog', () => {
  it('leaves the page behind it to a text query, with no role, as inert content is', async () => {
    // The field's wrapper is one Chromium's tree leaves out; the script's source is text only the DOM holds.
    const page = `<body><button>Behind modal</button><dialog id="modal"><p>In modal</p><div class="field"><input aria-label="Name"><span style="display:none">Required</span></div><button>Submit</button></dialog><script>document.getElementById('modal').showModal(); // only-in-script</script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const raw = await readWindow(new DevTools(), window);
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(raw, 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    expect(nodes.filter((node) => node.text === 'Behind modal').map((node) => node.role)).toEqual(['generic']);
    expect(nodes.filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Submit']);
    expect(nodes.some((node) => node.role === 'dialog')).toBe(true);
    // The dialog's content and the elements that hold the dialog are in the tree, so none of them reads the DOM's
    // text: not the hidden message in the dialog, nor the script.
    expect(nodes.filter((node) => node.text?.includes('Required') === true)).toEqual([]);
    expect(nodes.filter((node) => node.text?.includes('only-in-script') === true)).toEqual([]);
  });

  it.each([
    ['aria-modal="false"', 'aria-modal="false"'],
    ['role="menu"', 'role="menu"'],
  ])('that Chromium does not call modal (%s) leaves no container to answer with the DOM text', async (_label, attributes) => {
    // showModal() still blocks the page, but the dialog's node carries no `modal: true`, so no dialog is found to
    // exempt the elements that hold it: blocking everything would place <body> with the script's source.
    const page = `<body><button>Behind modal</button><dialog id="modal" ${attributes}><p>In modal</p></dialog><script>document.getElementById('modal').showModal(); // only-in-script</script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    expect(nodes.filter((node) => node.text?.includes('only-in-script') === true)).toEqual([]);
  });
});

describe('node boxes', () => {
  it('are where the page draws them under a page zoom, far down the document', async () => {
    const page = `<body style="margin:0"><div style="height:30000px"></div><button id="far" style="height:12px">Far</button></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { zoomFactor: 1.5 } }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const drawn = (await window.page.evaluateInPage(`() => { const far = document.getElementById('far'); far.scrollIntoView(); return far.getBoundingClientRect().y; }`, undefined)) as number;
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'tree', { testIdAttribute: 'data-testid', open: [window] }).root);
    const far = nodes.find((node) => node.role === 'button');
    expect(Math.abs((far?.rect?.y ?? Number.NaN) - drawn)).toBeLessThan(1);
  });
});

describe('a link', () => {
  it('reads as the page resolves it, against its <base href>', async () => {
    const page = `<head><base href="https://example.com/help/"></head><body><a href="faq">FAQ</a></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const tree = JSON.stringify(projectRead(await readWindow(new DevTools(), window), 'tree', { testIdAttribute: 'data-testid', open: [window] }).root);
    expect(tree).toContain('https://example.com/help/faq');
  });
});

describe('a display: contents wrapper', () => {
  it('holds the controls in it for a query scoped to it', async () => {
    // With no id or other attribute of note, Chromium's tree leaves the wrapper out.
    const page = `<body><span style="display:contents"><button>Inside</button></span><button>Outside</button></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const found = await locateIn(devtools, await readWindow(devtools, window), { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true } }, scope: { kind: 'selector', selector: 'span[style="display:contents"]' } }, { testIdAttribute: 'data-testid', open: [window] });
    expect(found.map((node) => node.name)).toEqual(['Inside']);
  });

  it('takes the controls it holds from beside it, so each is read once', async () => {
    const page = `<body><span style="display:contents" data-testid="wrapper"><button>Inside</button></span><button>Outside</button></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    expect(nodes.filter((node) => node.role === 'button').map((node) => node.name)).toEqual(['Inside', 'Outside']);
    expect(nodes.find((node) => node.testId === 'wrapper')?.children?.map((child) => child.name)).toEqual(['Inside']);
  });

  it('keeps the text of hidden content in it beside the controls it holds', async () => {
    const page = `<body><span style="display:contents" data-testid="wrapper"><button>Go</button><span aria-hidden="true">Note</span></span></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const nodes: SemanticNode[] = [];
    const walk = (node: SemanticNode): void => {
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(projectRead(await readWindow(new DevTools(), window), 'node', { testIdAttribute: 'data-testid', open: [window] }).root);
    const wrapper = nodes.find((node) => node.testId === 'wrapper');
    expect(wrapper?.children?.some((child) => child.role === 'button')).toBe(true);
    expect(wrapper?.text).toContain('Note');
  });
});

/**
 * An app whose one window shows `page`, at `scale` device pixels per CSS pixel. The page is a file beside the main
 * script, so none of its text becomes part of the script's code.
 */
function pageApp(page: string, { width, height, scale }: { readonly width: number; readonly height: number; readonly scale: number }): Launched {
  const launched = appWith(
    `app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: ${width}, height: ${height} }).loadFile(require('node:path').join(__dirname, 'page.html')));`,
    [`--force-device-scale-factor=${scale}`],
  );
  writeFileSync(path.join(launched.directory, 'page.html'), page);
  return launched;
}

/** A surface on an app whose one hidden window shows `page`, with a way to find a node by role and name. */
async function surfaceOn(page: string): Promise<{ surface: ElectronSurface; windows: Windows; operation: OperationContext; named(role: string, name: string): Promise<SemanticNode> }> {
  const { app, windows, dialogs, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
  await launch();
  const surface = new ElectronSurface(resolveOptions({}));
  Object.assign(surface, { app, windowList: windows, dialogs });
  const operation = { signal: new AbortController().signal, timeoutMs: 3000, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
  const named = async (role: string, name: string): Promise<SemanticNode> => (await surface.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: role, exact: true }, name: { kind: 'string', value: name, exact: true } } }, operation))[0]!;
  return { surface, windows, operation, named };
}

describe('check()', () => {
  it('reads a switch Chromium knows by ElementInternals, a role list, or an upper-case aria-checked', async () => {
    const page = `<body>
      <x-switch tabindex="0" style="display:block;width:40px;height:20px">Internal</x-switch>
      <div role="switch checkbox" aria-checked="false" tabindex="0" style="width:40px;height:20px" onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))">Listed</div>
      <div role="checkbox" aria-checked="TRUE" tabindex="0" style="width:40px;height:20px" onclick="document.title = 'clicked'">Upper</div>
      <script>
        customElements.define('x-switch', class extends HTMLElement {
          constructor() {
            super();
            this.internals = this.attachInternals();
            this.internals.role = 'switch';
            this.internals.ariaChecked = 'false';
            this.addEventListener('click', () => { this.internals.ariaChecked = String(this.internals.ariaChecked !== 'true'); });
          }
        });
      </script></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    await surface.perform((await named('switch', 'Internal')).ref, { kind: 'check' }, operation);
    expect((await named('switch', 'Internal')).states?.checked).toBe(true);
    await surface.perform((await named('switch', 'Listed')).ref, { kind: 'check' }, operation);
    expect((await named('switch', 'Listed')).states?.checked).toBe(true);
    // Already checked: nothing is clicked.
    await surface.perform((await named('checkbox', 'Upper')).ref, { kind: 'check' }, operation);
    expect(await windows.require().page.title()).not.toBe('clicked');
  });

  it('checks the control a label\'s text names, waits on that control to be enabled, and reads it after the click', async () => {
    const page = `<body>
      <label><input type="checkbox">Plain</label>
      <label><input type="checkbox" aria-disabled="true">Locked</label>
      <input type="checkbox" id="kept"><label for="kept" onclick="event.preventDefault(); this.replaceWith(this.cloneNode(true))">Kept</label>
      <label onclick="event.preventDefault(); this.replaceWith(this.cloneNode(true))"><input type="checkbox">Wrapped</label>
      <ul><li><label><input type="checkbox" onchange="document.title = 'done ' + this.checked; this.closest('li').remove()">Buy milk</label></li>
      <li><input type="checkbox" id="eggs" onchange="this.closest('li').remove()"><label for="eggs">Buy eggs</label></li></ul>
      <input type="checkbox" id="swap" onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', id: 'swap' }))"><label for="swap">Swap</label>
      <input type="checkbox" id="taken" onchange="this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', id: 'taken' }))"><label for="taken">Taken</label>
      <label><input type="checkbox" onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', checked: true }))">Clone</label>
      <input type="checkbox" id="saved" onchange="this.replaceWith(Object.assign(document.createElement('span'), { textContent: 'Saved' }))"><label for="saved">Save</label>
      <input type="checkbox" aria-label="Reset" onclick="event.preventDefault(); this.replaceWith(Object.assign(document.createElement('input'), { type: 'checkbox', ariaLabel: 'Reset again' }))"></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    const text = async (value: string): Promise<SemanticNode> => (await surface.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact: true } } }, operation))[0]!;
    await surface.perform((await text('Plain')).ref, { kind: 'check' }, operation);
    expect((await named('checkbox', 'Plain')).states?.checked).toBe(true);
    // The label is enabled; the checkbox it names is not, and a click on the label would toggle it.
    await expect(surface.perform((await text('Locked')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/the control its label names is disabled/) });
    expect((await named('checkbox', 'Locked')).states?.checked).not.toBe(true);
    // The label cancels the click and puts a copy of itself in its place: the checkbox it names is still unchecked.
    await expect(surface.perform((await text('Kept')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not check it/) });
    expect((await named('checkbox', 'Kept')).states?.checked).not.toBe(true);
    // The same with a label that wraps its checkbox: the checkbox leaves the page with the label, and its copy is unchecked.
    await expect(surface.perform((await text('Wrapped')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not check it/) });
    expect((await named('checkbox', 'Wrapped')).states?.checked).not.toBe(true);
    // A todo list removes the row, label and box, once the box is checked: the click took.
    await surface.perform((await text('Buy milk')).ref, { kind: 'check' }, operation);
    expect(await windows.require().page.title()).toBe('done true');
    await surface.perform((await text('Buy eggs')).ref, { kind: 'check' }, operation);
    // The label stays and names a new box: that box is read, as the page shows it, whatever the one that left was.
    await expect(surface.perform((await text('Swap')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/the control its label names now is unchecked/) });
    await expect(surface.perform((await text('Taken')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/the control its label names now is unchecked/) });
    await surface.perform((await text('Clone')).ref, { kind: 'check' }, operation);
    expect((await named('checkbox', 'Clone')).states?.checked).toBe(true);
    // The label stays and its box, checked, gives way to a "Saved": the click took.
    await surface.perform((await text('Save')).ref, { kind: 'check' }, operation);
    // The box itself, clicked and replaced by an unchecked one.
    await expect(surface.perform((await named('checkbox', 'Reset')).ref, { kind: 'check' }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not check it: it left the page unchecked/) });
  });
});

describe('fill()', () => {
  it('clears an empty element in an editing host without deleting the text after it', async () => {
    const page = `<body><div id="editor" contenteditable>Before <span data-testid="part"></span> after</div></body>`;
    const { surface, windows, operation } = await surfaceOn(page);
    const [part] = await surface.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'part', exact: true } } }, operation);
    await surface.perform(part!.ref, { kind: 'clear' }, operation);
    expect(await windows.require().page.evaluate(() => document.getElementById('editor')?.textContent)).toBe('Before  after');
    // A comment inside the element leaves the same caret.
    await windows.require().page.evaluate(() => document.querySelector('[data-testid="part"]')?.append(document.createComment('note')));
    await surface.perform(part!.ref, { kind: 'clear' }, operation);
    expect(await windows.require().page.evaluate(() => document.getElementById('editor')?.textContent)).toBe('Before  after');
  });

  it('refuses the text of a label inside an open modal dialog when the control it names is behind the modal', async () => {
    const page = `<body><input id="due" type="date" value="2026-01-02" oninput="document.title = 'written'"><dialog id="modal"><label for="due">Due</label></dialog>
      <script>document.getElementById('modal').showModal()</script></body>`;
    const { surface, windows, operation } = await surfaceOn(page);
    const [label] = await surface.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Due', exact: true } } }, operation);
    await expect(surface.perform(label!.ref, { kind: 'fill', value: '2026-03-04', sensitive: false }, operation)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/inert/) });
    expect(await windows.require().page.evaluate(() => [(document.getElementById('due') as HTMLInputElement).value, document.title])).toEqual(['2026-01-02', '']);
  });
});

describe('setInputFiles', () => {
  const note = { kind: 'setInputFilePayloads', files: [{ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('note') }] } as const;

  it('fails through a file chooser whose click handler made its input a text one, and fires no change', async () => {
    const page = `<body>
      <input id="picker" type="file" style="display:none" onchange="document.title = 'changed'">
      <button onclick="const picker = document.getElementById('picker'); picker.click(); picker.type = 'text'">Pick</button></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    await expect(surface.perform((await named('button', 'Pick')).ref, note, operation)).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringMatching(/no longer takes files/) });
    expect(await windows.require().page.title()).not.toBe('changed');
  });

  it('gives a directory, the files under it, to an input with webkitdirectory, and refuses it to one without, and files to one with it', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'e2e-electron-folder-'));
    directories.push(folder);
    mkdirSync(path.join(folder, 'sub'));
    writeFileSync(path.join(folder, 'a.txt'), 'a');
    writeFileSync(path.join(folder, 'sub', 'b.txt'), 'b');
    const listed = "document.title = [...this.files].map((file) => file.webkitRelativePath).sort().join(',')";
    const page = `<body>
      <input type="file" webkitdirectory data-testid="folder" onchange="${listed}">
      <input type="file" data-testid="plain" onchange="document.title = 'plain'">
      <button onclick="const picker = document.createElement('input'); picker.type = 'file'; picker.webkitdirectory = true; picker.onchange = function () { ${listed} }; picker.click()">Pick folder</button>
      <button onclick="const picker = document.createElement('input'); picker.type = 'file'; picker.onchange = () => { document.title = 'picked'; }; picker.click()">Pick files</button></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    const byTestId = async (value: string): Promise<SemanticNode> => (await surface.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }, operation))[0]!;
    const base = path.basename(folder);
    const uploaded = `${base}/a.txt,${base}/sub/b.txt`;
    // Chromium lists the directory in a later task, and the input's change event fires after it.
    await surface.perform((await byTestId('folder')).ref, { kind: 'setInputFiles', paths: [folder] }, operation);
    await expect.poll(() => windows.require().page.title()).toBe(uploaded);
    await windows.require().page.evaluate(() => (document.title = ''));
    await surface.perform((await named('button', 'Pick folder')).ref, { kind: 'setInputFiles', paths: [folder] }, operation);
    await expect.poll(() => windows.require().page.title()).toBe(uploaded);
    await expect(surface.perform((await byTestId('plain')).ref, { kind: 'setInputFiles', paths: [folder] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes no directory/) });
    await expect(surface.perform((await named('button', 'Pick files')).ref, { kind: 'setInputFiles', paths: [folder] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes no directory/) });
    // A directory beside another path is no folder upload.
    await expect(surface.perform((await byTestId('folder')).ref, { kind: 'setInputFiles', paths: [folder, path.join(folder, 'a.txt')] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/one directory alone/) });
    // An input with webkitdirectory lets the user pick a folder only: a file, from disk or from memory, is refused.
    await expect(surface.perform((await byTestId('folder')).ref, { kind: 'setInputFiles', paths: [path.join(folder, 'a.txt')] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes a directory/) });
    await expect(surface.perform((await byTestId('folder')).ref, note, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes a directory/) });
    await expect(surface.perform((await named('button', 'Pick folder')).ref, { kind: 'setInputFiles', paths: [path.join(folder, 'a.txt')] }, operation)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/takes a directory/) });
    expect(await windows.require().page.title()).toBe(uploaded);
  });

  it('gives the files to a file chooser\'s input the app never put in the document', async () => {
    const page = `<body><button onclick="const picker = document.createElement('input'); picker.type = 'file'; picker.onchange = () => { document.title = picker.files[0].name + ' ' + picker.files[0].type; }; picker.click()">Pick</button></body>`;
    const { surface, windows, operation, named } = await surfaceOn(page);
    await surface.perform((await named('button', 'Pick')).ref, note, operation);
    expect(await windows.require().page.title()).toBe('note.txt text/plain');
  });
});

describe('pixels', () => {
  it('withholds the pixels when the page takes the masks away', async () => {
    const page = `<body style="margin:0"><iframe style="border:0;width:300px;height:200px" srcdoc="<body style=margin:0;background:red>"></iframe><script>new MutationObserver((records) => { for (const record of records) for (const node of record.addedNodes) if (node.popover) node.remove(); }).observe(document.documentElement, { childList: true });</script></body>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const result = await withPixels(devtools, await readWindow(devtools, window), { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
    expect(result.pixels).toBeUndefined();
    expect(result.maskedRegionCount).toBe(1);
  });

  it('masks a nested document in a page its root zooms', async () => {
    const page = `<html style="zoom:2"><body style="margin:0"><div style="height:20px"></div><iframe style="border:0;margin-left:30px;width:100px;height:50px" srcdoc="<body style=margin:0;background:red>"></iframe></body></html>`;
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 400, height: 300 }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const { pixels } = await withPixels(devtools, await readWindow(devtools, window), { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
    const rgba = new Transformer(pixels!.data).rawPixelsSync();
    let red = 0;
    for (let at = 0; at < rgba.length; at += rgba.length / (pixels!.width * pixels!.height)) if (rgba[at]! > 200 && rgba[at + 1]! < 50) red += 1;
    expect(red).toBe(0);
  });

  /** An observation with pixels of a window showing `page`, and how many of its pixels are red. */
  async function observed(page: string): Promise<{ readonly pixels: boolean; readonly red: number; readonly masked: number | undefined }> {
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(page))}));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const { pixels, maskedRegionCount } = await withPixels(devtools, await readWindow(devtools, window), { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
    if (pixels === undefined) return { pixels: false, red: 0, masked: maskedRegionCount };
    const rgba = new Transformer(pixels.data).rawPixelsSync();
    let red = 0;
    for (let at = 0; at < rgba.length; at += rgba.length / (pixels.width * pixels.height)) if (rgba[at]! > 200 && rgba[at + 1]! < 50) red += 1;
    return { pixels: true, red, masked: maskedRegionCount };
  }

  const RED_FRAME = `<iframe style="border:0;width:200px;height:100px" srcdoc="<body style=margin:0;background:red>"></iframe>`;
  /** Runs `reaction` in the page the moment the masks are placed. */
  const onMasks = (reaction: string): string => `<script>new MutationObserver((records) => { for (const record of records) for (const node of record.addedNodes) if (node.popover) { ${reaction} } }).observe(document.documentElement, { childList: true });</script>`;

  it('paints its masks over the app\'s own !important styles', async () => {
    for (const rule of ['[popover]{opacity:0 !important}', 'div{opacity:0 !important}', 'div{background:transparent !important}', 'div{visibility:hidden !important}']) {
      expect(await observed(`<style>${rule}</style><body style="margin:0">${RED_FRAME}</body>`), rule).toEqual({ pixels: true, red: 0, masked: 1 });
    }
  });

  it('refuses a screenshot when a password field appears, or a masked element moves, after the masks are placed', async () => {
    const refusal = async (reaction: string): Promise<string> => {
      const { windows, launch, directory } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(`<body style="margin:0">${RED_FRAME}${onMasks(reaction)}</body>`))}));`);
      await launch();
      return String(await screenshotFile(new DevTools(), windows.require(), directory, 'shot.png', () => undefined).then(() => 'taken', (error: unknown) => error));
    };
    expect(await refusal(`const field = document.createElement('input'); field.type = 'password'; document.body.append(field);`)).toMatch(/appeared while the screenshot was taken/);
    expect(await refusal(`document.querySelector('iframe').style.marginLeft = '60px';`)).toMatch(/moved while the screenshot was taken/);
  });

  it('writes no screenshot of a window that left the app while it was captured', async () => {
    const { windows, launch, directory } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${process.platform === 'linux'}, width: 300, height: 200 }).loadURL('data:text/html,<title>Loaded</title>'));`);
    await launch();
    // In the app when the screenshot is asked for, gone from it once the capture is done.
    const answers = [undefined, 'the window left the app'];
    const refused = await screenshotFile(new DevTools(), windows.require(), directory, 'left.png', () => answers.shift()).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringMatching(/left the app/) });
    expect(existsSync(path.join(directory, 'screenshots', 'left.png'))).toBe(false);
  });

  it('writes no screenshot when the window loaded another document while it was captured', async () => {
    const { windows, launch, directory } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${process.platform === 'linux'}, width: 300, height: 200 }).loadURL('data:text/html,<title>Loaded</title>'));`);
    await launch();
    const window = windows.require();
    // In the app at both checks, with another document loaded in between, as two navigations would leave it.
    const refused = await screenshotFile(new DevTools(), window, directory, 'swapped.png', () => {
      setTimeout(() => window.page.documentChanged(), 0);
      return undefined;
    }).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringMatching(/loaded another document/) });
    expect(existsSync(path.join(directory, 'screenshots', 'swapped.png'))).toBe(false);
  });

  it('gives each of two captures taken at once its own masks', async () => {
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL('data:text/html,<body style="margin:0"><iframe style="border:0;width:300px;height:200px" srcdoc="<body style=margin:0;background:red>"></iframe></body>'));`);
    await launch();
    const window = windows.require();
    const devtools = new DevTools();
    const raw = await readWindow(devtools, window);
    const snapshot = { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } };
    const captures = await Promise.all([1, 2, 3].map(() => withPixels(devtools, raw, snapshot)));
    for (const { pixels } of captures) {
      const rgba = new Transformer(pixels!.data).rawPixelsSync();
      expect([rgba[0], rgba[1], rgba[2]]).toEqual([0, 0, 0]);
    }
  });

  it('captures the part of the document the window shows, one image pixel per CSS pixel, on a dense display', async () => {
    const page = `<body style="margin:0"><div style="height:2000px;background:rgb(255,0,0)"></div><div style="height:2000px;background:rgb(0,128,0)"></div></body>`;
    // Shown where it can be without taking the screen: a window never shown draws no frame under xvfb, and a capture waits seconds for one.
    // The menu bar is hidden because on Linux it arrives tens of milliseconds after the page loads, and shrinks the viewport between the capture and the size read below.
    const { windows, launch } = appWith(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 400, height: 300, autoHideMenuBar: true }).loadURL('data:text/html,${page}'));`, ['--force-device-scale-factor=2']);
    await launch();
    const window = windows.require();
    expect(await window.page.evaluate(() => devicePixelRatio)).toBe(2);
    await window.page.evaluate(() => scrollTo(0, 2500));
    const raw = await readWindow(new DevTools(), window);
    const { pixels } = await withPixels(new DevTools(), raw, { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
    const size = await window.page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    expect(pixels).toMatchObject({ width: size.width, height: size.height, scale: 1 });
    const rgba = new Transformer(pixels!.data).rawPixelsSync();
    const channels = rgba.length / (size.width * size.height);
    const middle = (Math.floor(size.height / 2) * size.width + Math.floor(size.width / 2)) * channels;
    // Scrolled into the green half: the document's top, which a clip that ignored the scroll would show, is red.
    expect([rgba[middle], rgba[middle + 1], rgba[middle + 2]]).toEqual([0, 128, 0]);
  });

  it('captures a window the app showed and then hid, and one it opens and hides later', async () => {
    const { app, windows, launch } = appWith(`const page = (colour) => 'data:text/html,<body style="margin:0;background:' + colour + '"></body>';
      const open = async (url) => { const window = new BrowserWindow({ show: ${SHOWN}, width: 400, height: 300 }); await window.loadURL(url); await new Promise((resolve) => setTimeout(resolve, ${SHOWN_MS})); window.hide(); };
      app.whenReady().then(() => open(page('rgb(0,128,0)')));
      globalThis.openSecond = () => setTimeout(() => open(page('rgb(0,0,255)')));`);
    await launch();
    const hidden = (): Promise<boolean[]> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.isVisible()), undefined);
    const corner = async (window: AppWindow): Promise<number[]> => {
      const raw = await readWindow(new DevTools(), window);
      const { pixels } = await withPixels(new DevTools(), raw, { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } });
      return [...new Transformer(pixels!.data).rawPixelsSync().subarray(0, 3)];
    };
    const first = windows.require();
    await expect.poll(hidden, { timeout: 10_000 }).toEqual([false]);
    expect(await corner(first)).toEqual([0, 128, 0]);
    await app.evaluate(() => void (globalThis as unknown as { openSecond: () => unknown }).openSecond(), undefined);
    await expect.poll(() => windows.open().length, { timeout: 10_000 }).toBe(2);
    await expect.poll(hidden, { timeout: 10_000 }).toEqual([false, false]);
    expect(await corner(windows.open().find((window) => window !== first)!)).toEqual([0, 0, 255]);
  });

  it('captures the whole page, one image pixel per CSS pixel, on a dense display, and says how far it is scrolled', async () => {
    const page = `<body style="margin:0;overflow-x:hidden"><div style="height:2000px;background:rgb(255,0,0)"></div><div style="height:2000px;background:rgb(0,128,0)"></div></body>`;
    const { windows, launch } = pageApp(page, { width: 400, height: 300, scale: 2 });
    await launch();
    const window = windows.require();
    await window.page.evaluate(() => scrollTo(0, 2500));
    const raw = await readWindow(new DevTools(), window);
    const { pixels } = await withPixels(new DevTools(), raw, { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } }, { fullPage: true });
    expect(pixels).toMatchObject({ height: 4000, scale: 1, scroll: { x: 0, y: 2500 } });
    const rgba = new Transformer(pixels!.data).rawPixelsSync();
    const channels = rgba.length / (pixels!.width * pixels!.height);
    const at = (y: number): number[] => [...rgba.subarray(y * pixels!.width * channels, y * pixels!.width * channels + 3)];
    expect(at(10)).toEqual([255, 0, 0]);
    expect(at(3990)).toEqual([0, 128, 0]);
    // The capture paints past the viewport without moving it.
    expect(await window.page.evaluate(() => scrollY)).toBe(2500);
  });

  /** How many red pixels a PNG holds, and the RGB at one point of it. */
  function inspect(png: Buffer): { readonly width: number; readonly height: number; readonly red: number; at(x: number, y: number): number[] } {
    const image = new Transformer(png);
    const { width, height } = image.metadataSync();
    const rgba = image.rawPixelsSync();
    const channels = rgba.length / (width * height);
    let red = 0;
    for (let offset = 0; offset < rgba.length; offset += channels) if (rgba[offset]! > 200 && rgba[offset + 1]! < 50) red += 1;
    return { width, height, red, at: (x, y) => [...rgba.subarray((y * width + x) * channels, (y * width + x) * channels + 3)] };
  }

  const PASSWORD = '<input type="password" value="hunter2" style="display:block;border:0;width:200px;height:40px;background:red">';

  it('masks a password field and a nested document below the viewport in a whole-page screenshot', async () => {
    const page = `<body style="margin:0;background:white"><div style="height:900px"></div>${PASSWORD}<div style="height:200px"></div>${RED_FRAME}<div style="height:200px"></div></body>`;
    // One image pixel per CSS pixel, so the field's place in the page is its place in the file.
    const { windows, launch, directory } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    const relative = await screenshotFile(new DevTools(), windows.require(), directory, 'page.png', () => undefined, { fullPage: true });
    const image = inspect(readFileSync(path.join(directory, relative)));
    expect(image.height).toBeGreaterThan(1300);
    expect(image.red).toBe(0);
    expect(image.at(100, 920)).toEqual([0, 0, 0]);
  });

  // The masks are fixed boxes measured at the current scroll: this holds only while the capture paints them where they show.
  it('masks fields above, below, and fixed to the bottom of a scrolled window in a whole-page screenshot', async () => {
    const fixed = '<input type="password" value="pinned" style="position:fixed;bottom:0;left:0;border:0;width:200px;height:30px;background:red">';
    const page = `<body style="margin:0;background:white"><div style="height:100px"></div>${PASSWORD}<div style="height:900px"></div>${PASSWORD}<div style="height:300px"></div>${fixed}</body>`;
    const { windows, launch, directory } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    const window = windows.require();
    await window.page.evaluate(() => scrollTo(0, 500));
    const relative = await screenshotFile(new DevTools(), window, directory, 'scrolled.png', () => undefined, { fullPage: true });
    const image = inspect(readFileSync(path.join(directory, relative)));
    expect(image.red).toBe(0);
    expect(image.at(100, 120)).toEqual([0, 0, 0]);
    expect(image.at(100, 1060)).toEqual([0, 0, 0]);
    expect(await window.page.evaluate(() => scrollY)).toBe(500);
  });

  it('captures the whole page and its clip at the window\'s zoom, and reads the pixels back at one per CSS pixel', async () => {
    const page = `<body style="margin:0;background:white"><div style="height:900px"></div>${PASSWORD}<div style="height:640px"></div></body>`;
    const { app, windows, launch, directory } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(1.5), undefined);
    const window = windows.require();
    await expect.poll(() => window.page.evaluate(() => devicePixelRatio)).toBe(1.5);
    const whole = inspect(readFileSync(path.join(directory, await screenshotFile(new DevTools(), window, directory, 'zoomed.png', () => undefined, { fullPage: true }))));
    // 200 CSS pixels wide and 1580 tall, at 1.5 image pixels each.
    expect([whole.width, whole.height, whole.red]).toEqual([300, 2370, 0]);
    const clipped = inspect(readFileSync(path.join(directory, await screenshotFile(new DevTools(), window, directory, 'zoomed-clip.png', () => undefined, { fullPage: true, clip: { x: 0, y: 900, width: 100, height: 40 } }))));
    expect([clipped.width, clipped.height, clipped.at(10, 10)]).toEqual([150, 60, [0, 0, 0]]);
    const raw = await readWindow(new DevTools(), window);
    const { pixels } = await withPixels(new DevTools(), raw, { root: { ref: { id: 'window', revision: '' }, role: 'document' }, viewport: { width: 0, height: 0 } }, { fullPage: true });
    expect(pixels).toMatchObject({ width: 200, height: 1580, scale: 1 });
  });

  it('refuses a whole-page capture past the pixels Electron paints in one screenshot, and takes a clip of it', async () => {
    const page = `<body style="margin:0;background:white"><div style="height:20000px"></div></body>`;
    const { windows, launch, directory } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    const window = windows.require();
    const refused = await screenshotFile(new DevTools(), window, directory, 'tall.png', () => undefined, { fullPage: true }).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('past the 16384 pixels') });
    const clipped = inspect(readFileSync(path.join(directory, await screenshotFile(new DevTools(), window, directory, 'tall-clip.png', () => undefined, { fullPage: true, clip: { x: 0, y: 18000, width: 100, height: 100 } }))));
    expect([clipped.width, clipped.height]).toEqual([100, 100]);
  });

  it('cuts a whole-page screenshot to a clip in the page, and refuses one with nothing of the page inside it', async () => {
    const page = `<body style="margin:0;overflow-x:hidden"><div style="height:1000px;background:rgb(255,0,0)"></div><div style="height:1000px;background:rgb(0,128,0)"></div></body>`;
    const { windows, launch, directory } = pageApp(page, { width: 300, height: 200, scale: 1 });
    await launch();
    const window = windows.require();
    const relative = await screenshotFile(new DevTools(), window, directory, 'clip.png', () => undefined, { fullPage: true, clip: { x: 10, y: 1500, width: 50, height: 40 } });
    const image = new Transformer(readFileSync(path.join(directory, relative)));
    expect(image.metadataSync()).toMatchObject({ width: 50, height: 40 });
    const rgba = image.rawPixelsSync();
    expect([rgba[0], rgba[1], rgba[2]]).toEqual([0, 128, 0]);
    const outside = await screenshotFile(new DevTools(), window, directory, 'far.png', () => undefined, { fullPage: true, clip: { x: 0, y: 5000, width: 10, height: 10 } }).then(() => undefined, (error: unknown) => error);
    expect(outside).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('is outside the') });
  });
});

describe('video', () => {
  const page = (title: string, colour: string): string => `'data:text/html,' + ${JSON.stringify(encodeURIComponent(`<title>${title}</title><body style="margin:0;background:${colour}">`))}`;
  const TWO_WINDOWS = `app.whenReady().then(async () => {
    await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('One', 'rgb(255,0,0)')});
    await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('Two', 'rgb(0,0,255)')});
  });`;

  /** Each frame of a video as one averaged colour. */
  function frameColours(ffmpeg: string, file: string): (readonly [number, number, number])[] {
    const { stdout, status } = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });
    expect(status).toBe(0);
    const frames: (readonly [number, number, number])[] = [];
    for (let at = 0; at + 2 < stdout.length; at += 3) frames.push([stdout[at]!, stdout[at + 1]!, stdout[at + 2]!]);
    return frames;
  }

  async function twoWindows(): Promise<{ readonly app: AppProcess; readonly windows: Windows; readonly directory: string; readonly ffmpeg: string }> {
    const { app, windows, launch, directory } = appWith(TWO_WINDOWS);
    await launch();
    await expect.poll(() => windows.open().length).toBe(2);
    return { app, windows, directory, ffmpeg: await ensureFfmpeg(process.env, new AbortController().signal) };
  }

  it('records the shown window, and the next one shown, into one file', async () => {
    const { windows, directory, ffmpeg } = await twoWindows();
    const [one, two] = windows.open();
    const recorder = new Recorder(ffmpeg, directory, 'video/video.webm', () => true);
    recorder.follow(one!.page);
    await new Promise((resolve) => setTimeout(resolve, 400));
    recorder.follow(two!.page);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const segments = await recorder.stop();
    expect(segments).toEqual([{ path: 'video/video.webm', startedAt: expect.any(String) as string }]);
    const frames = frameColours(ffmpeg, path.join(directory, 'video', 'video.webm'));
    expect(frames.length).toBeGreaterThan(20);
    const [red, , blue] = frames[0]!;
    expect(red).toBeGreaterThan(180);
    expect(blue).toBeLessThan(80);
    const last = frames.at(-1)!;
    expect(last[0]).toBeLessThan(80);
    expect(last[2]).toBeGreaterThan(180);
  });

  it('records a window the app hid', async () => {
    const { app, windows, launch, directory } = appWith(`const blinking = '<body style="margin:0;background:rgb(255,0,0)"><script>let blue = false; setInterval(() => { blue = !blue; document.body.style.background = blue ? "rgb(0,0,255)" : "rgb(255,0,0)"; }, 100)</script>';
      app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL('data:text/html,' + encodeURIComponent(blinking)));`);
    await launch();
    const ffmpeg = await ensureFfmpeg(process.env, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, SHOWN_MS));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide(), undefined);
    const recorder = new Recorder(ffmpeg, directory, 'video/hidden.webm', () => true);
    recorder.follow(windows.require().page);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await recorder.stop()).toHaveLength(1);
    // The page turns blue and back while it is hidden: a recording of a window that stopped drawing would hold one colour.
    const frames = frameColours(ffmpeg, path.join(directory, 'video', 'hidden.webm'));
    expect(frames.some(([red, , blue]) => red > 180 && blue < 80)).toBe(true);
    expect(frames.some(([red, , blue]) => red < 80 && blue > 180)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('fails, and keeps no file, when the encoder fails before it writes any video', async () => {
    const { windows, directory } = await twoWindows();
    // An encoder that opens its output, as ffmpeg does before it reads a frame, and then fails.
    const failing = path.join(directory, 'failing-ffmpeg.sh');
    writeFileSync(failing, '#!/bin/sh\nfor output; do :; done\n: > "$output"\ncat > /dev/null\nexit 23\n', { mode: 0o755 });
    const recorder = new Recorder(failing, directory, 'video/failed.webm', () => true);
    recorder.follow(windows.open()[0]!.page);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await recorder.stop().then(() => undefined, (error: unknown) => error)).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('exited with 23') as string });
    expect(existsSync(path.join(directory, 'video', 'failed.webm'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('ends, in its close time, a recording whose encoder stopped reading', async () => {
    // Noise, redrawn every frame: each JPEG is large, so the encoder's input pipe fills in a moment.
    const { windows, launch, directory } = appWith(`const noise = '<body style="margin:0"><canvas width="600" height="400"></canvas><script>const c = document.querySelector("canvas").getContext("2d"); const image = c.createImageData(600, 400); setInterval(() => { for (let i = 0; i < image.data.length; i += 1) image.data[i] = Math.random() * 256; c.putImageData(image, 0, 0); }, 30)</script>';
      app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 600, height: 400 }).loadURL('data:text/html,' + encodeURIComponent(noise)));`);
    await launch();
    // An encoder that never reads a frame: its input pipe fills, and a write waits on it for good.
    const stuck = path.join(directory, 'stuck-ffmpeg.sh');
    writeFileSync(stuck, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    const recorder = new Recorder(stuck, directory, 'video/stuck.webm', () => true);
    recorder.follow(windows.require().page);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const started = Date.now();
    await expect(recorder.stop()).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(Date.now() - started).toBeLessThan(14_000);
  });

  it('ends a recording whose window never answers the start of its screencast', async () => {
    const { windows, directory, ffmpeg } = await twoWindows();
    const busy = windows.open()[0]!.page;
    // A page that never yields: the window answers no DevTools call its renderer handles.
    void busy.session.send('Runtime.evaluate', { expression: 'while (true) {}' }).catch(() => undefined);
    const recorder = new Recorder(ffmpeg, directory, 'video/busy.webm', () => true);
    recorder.follow(busy);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    expect(await recorder.stop()).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(existsSync(path.join(directory, 'video', 'busy.webm'))).toBe(false);
  });

  it('ends a recording, in its close time, while the app\'s main process answers nothing', async () => {
    const { app, windows, directory, ffmpeg } = await twoWindows();
    const recorder = new Recorder(ffmpeg, directory, 'video/blocked.webm', () => true);
    recorder.follow(windows.open()[0]!.page);
    await new Promise((resolve) => setTimeout(resolve, 500));
    // The main process runs the browser's DevTools handlers: while it is busy, no window answers the end of its screencast.
    void app.evaluate(() => {
      const end = Date.now() + 15_000;
      while (Date.now() < end);
    }, undefined).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    expect(await recorder.stop()).toEqual([{ path: 'video/blocked.webm', startedAt: expect.any(String) as string }]);
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it('keeps no frame of a window it may not show, and writes no file for a recording with none', async () => {
    const { windows, directory, ffmpeg } = await twoWindows();
    const [one, two] = windows.open();
    const partial = new Recorder(ffmpeg, directory, 'video/partial.webm', (shown) => shown === one!.page);
    partial.follow(one!.page);
    await new Promise((resolve) => setTimeout(resolve, 300));
    partial.follow(two!.page);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await partial.stop()).toHaveLength(1);
    for (const [red, , blue] of frameColours(ffmpeg, path.join(directory, 'video', 'partial.webm'))) {
      expect(red).toBeGreaterThan(180);
      expect(blue).toBeLessThan(80);
    }
    const none = new Recorder(ffmpeg, directory, 'video/none.webm', () => false);
    none.follow(one!.page);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await none.stop()).toEqual([]);
    expect(existsSync(path.join(directory, 'video', 'none.webm'))).toBe(false);
  });
});

describe('held input across windows', () => {
  it('applies a held modifier and mouse button in another window, releases them on up or close, and isolates a hung chord', async () => {
    const html = `<input id="field" value="abc" /><script>globalThis.moves = []; globalThis.wheels = []; addEventListener('mousemove', (event) => globalThis.moves.push([event.buttons, event.shiftKey])); addEventListener('wheel', (event) => globalThis.wheels.push([event.buttons, event.shiftKey]));</script>`;
    const { app, windows, launch } = appWith(`app.whenReady().then(async () => {
      await new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(`<title>First</title>${html}`))});
      await new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(`<title>Second</title>${html}`))});
      await new BrowserWindow({ show: false }).loadURL('data:text/html,' + ${JSON.stringify(encodeURIComponent(`<title>Third</title>${html}`))});
    });`);
    await launch();
    await expect.poll(() => windows.open().length, { timeout: 10_000 }).toBe(3);
    const [first, second, third] = windows.open();

    await first!.page.evaluateInPage('() => { const el = document.getElementById("field"); el.focus(); el.setSelectionRange(3, 3); }', undefined);
    await second!.page.evaluateInPage('() => { const el = document.getElementById("field"); el.focus(); el.setSelectionRange(3, 3); }', undefined);

    await first!.page.keyboard.down('Shift');
    await first!.page.mouse.move(220, 120);
    await first!.page.mouse.down('left');
    await first!.page.evaluateInPage('() => { const el = document.getElementById("field"); el.focus(); el.setSelectionRange(3, 3); }', undefined);

    // The wheel goes before the edit: on Linux, Chromium can drop a wheel event sent right after a text edit in a hidden window, held input or not.
    await second!.page.mouse.move(30, 30);
    await second!.page.mouse.wheel(0, 40);
    await second!.page.keyboard.press('ArrowLeft');
    await second!.page.keyboard.press('Backspace');
    await expect.poll(() => second!.page.evaluateInPage('() => [document.getElementById("field").value, globalThis.moves.at(-1), globalThis.wheels.at(-1)]', undefined)).toEqual(['ab', [1, true], [1, true]]);

    await second!.page.keyboard.up('Shift');
    await second!.page.mouse.up('left');

    await first!.page.keyboard.press('ArrowLeft');
    await first!.page.keyboard.press('Backspace');
    await first!.page.mouse.move(40, 40);
    expect(await first!.page.evaluateInPage('() => [document.getElementById("field").value, globalThis.moves.at(-1)]', undefined)).toEqual(['ac', [0, false]]);

    // Input held only on `third` is released on close, while keys and buttons also held on `first` stay held.
    await first!.page.keyboard.down('Shift');
    await first!.page.mouse.down('left');
    await third!.page.keyboard.down('Shift');
    await third!.page.keyboard.down('Meta');
    await third!.page.mouse.move(20, 20);
    await third!.page.mouse.down('left');
    await third!.page.mouse.down('right');
    await app.closeWindow(third!.page);
    await first!.page.mouse.move(50, 50);
    expect(await first!.page.evaluateInPage('() => globalThis.moves.at(-1)', undefined)).toEqual([1, true]);
    await first!.page.keyboard.up('Shift');
    await first!.page.mouse.up('left');
    await first!.page.mouse.move(60, 50);
    expect(await first!.page.evaluateInPage('() => globalThis.moves.at(-1)', undefined)).toEqual([0, false]);

    // A chord timed out on a blocked window fails with ACTION_MAY_HAVE_COMMITTED and never leaks its modifier into another window.
    // The page announces the loop from inside the same script, so the chord starts only once the renderer is busy.
    const busy = new Promise<void>((resolve) => {
      const off = second!.page.session.on('Runtime.consoleAPICalled', ({ args }) => {
        if (args[0]?.value !== 'e2e-busy-loop') return;
        off();
        resolve();
      });
    });
    void second!.page.session.send('Runtime.evaluate', { expression: 'console.log("e2e-busy-loop"); const end = Date.now() + 5000; while (Date.now() < end) {}' }).catch(() => undefined);
    await busy;
    const shortOperation = { signal: new AbortController().signal, timeoutMs: 120, runId: 'run', attemptId: 'attempt', origin: 'test' } as OperationContext;
    const hungOutcome = await withBudget(shortOperation, 'press', (budget) => pressKey(second!, 'Control+A', budget)).then(() => 'resolved', (error: unknown) => error);
    expect(hungOutcome).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', message: expect.stringMatching(/press timed out/) });
    await first!.page.evaluateInPage('() => { const el = document.getElementById("field"); el.focus(); el.setSelectionRange(2, 2); }', undefined);
    await first!.page.keyboard.type('x');
    expect(await first!.page.evaluateInPage('() => document.getElementById("field").value', undefined)).toBe('acx');
  });
});
