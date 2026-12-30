import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, vi } from 'vitest';
import { expect } from 'e2e';
import { dataUrl, launchApp, oneWindow, tempFolder } from './app.ts';

const LOADED = `new BrowserWindow({ show: false }).loadURL(${JSON.stringify(dataUrl('<title>Loaded</title><h1>Loaded</h1>'))})`;

const UNFINISHED_SERVER = `require('node:http').createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.write('<title>Splash</title><p>partial');
})`;

function processesOf(userDataDir: string): string[] {
  if (process.platform === 'win32') {
    return [];
  }

  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((line) => line.includes(userDataDir));
}

async function failureOf(promise: Promise<unknown>): Promise<string> {
  return await promise.then(() => 'resolved', (error: unknown) => String(error));
}

describe('opening the app', () => {
  it('opens on the window that loads a page even when another window or view loads nothing', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { new BrowserWindow({ show: false }); ${LOADED}; });`);
    await context.app.open();

    expect(await context.screen.title()).toBe('Loaded');
    expect(await context.screens()).toHaveLength(1);
    expect(await context.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2);

    await using withView = await launchApp(`app.whenReady().then(() => {
      const window = new BrowserWindow({ show: false });
      window.contentView.addChildView(new (require('electron').WebContentsView)());
      window.loadURL(${JSON.stringify(dataUrl('<title>Loaded</title>'))});
    });`);
    await withView.app.open();

    expect(await withView.screen.title()).toBe('Loaded');
    expect(await withView.screens()).toHaveLength(1);
  });

  it('lists a <webview> guest as a separate screen that reloads and closes without its host, and gives an untitled guest or view no title of its host window', async () => {
    const page = '<title>Host</title><webview src="data:text/html,<title>Guest</title>"></webview><webview src="data:text/html,<p>Untitled</p>"></webview>';
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL(${JSON.stringify(dataUrl(page))}));`);
    await context.app.open();

    const guest = await context.waitForScreen({ title: 'Guest' });
    const untitled = await context.waitForScreen({ url: 'data:text/html,<p>Untitled</p>' });

    expect(await context.screen.title()).toBe('Host');
    expect(await untitled.title()).toBe('');
    expect(await context.screens({ title: 'Host' })).toHaveLength(1);

    await context.app.evaluate(({ BaseWindow, WebContentsView }, url) => {
      const view = new WebContentsView();
      new BaseWindow({ show: false, title: 'Base' }).contentView.addChildView(view);
      void view.webContents.loadURL(url);
    }, 'data:text/html,<p>Viewed</p>');
    const viewed = await context.waitForScreen({ url: 'data:text/html,<p>Viewed</p>' });

    expect(await viewed.title()).toBe('');
    expect(await guest.isActive()).toBe(false);

    await context.screen.evaluate(() => Reflect.set(window, 'kept', true));
    await guest.evaluate(() => Reflect.set(window, 'kept', true));
    await guest.reload();

    expect(await guest.isClosed()).toBe(false);
    expect(await guest.evaluate(() => Reflect.get(window, 'kept') ?? null)).toBeNull();
    expect(await context.screen.evaluate(() => Reflect.get(window, 'kept') ?? null)).toBe(true);

    await guest.close();

    expect(await guest.isClosed()).toBe(true);
    expect(await context.screens({ title: 'Guest' })).toHaveLength(0);
    expect(await context.screen.title()).toBe('Host');
  });

  it('waits for a window that loads its first page late, and lists a later window once it loads', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      const late = new BrowserWindow({ show: false });
      setTimeout(() => late.loadURL(${JSON.stringify(dataUrl('<title>Late</title>'))}), 700);
    });`);
    await context.app.open();

    expect(await context.screen.title()).toBe('Late');

    await context.app.evaluate(({ BrowserWindow }, url) => void new BrowserWindow({ show: false }).loadURL(url), dataUrl('<title>Second</title>'));

    await context.waitForScreen({ title: 'Second' });
    expect(await context.screens()).toHaveLength(2);
  });

  it('waits for a first page that the server is slow to send', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      const server = require('node:http').createServer((_request, response) => setTimeout(() => response.end('<title>Slow</title><h1>Slow</h1>'), 800));
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await context.app.open();

    expect(await context.screen.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(await context.screen.title()).toBe('Slow');
  });

  it('waits for a module script that the server is slow to send, and stays on the window when its <webview> guest loads first', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      const server = require('node:http').createServer((request, response) => {
        if (request.url === '/bundle.js') setTimeout(() => response.writeHead(200, { 'Content-Type': 'text/javascript' }).end('document.title = "Ready"'), 800);
        else response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Waiting</title><webview src="data:text/html,<title>Guest</title>"></webview><script type="module" src="/bundle.js"></script>');
      });
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await context.app.open();

    expect(await context.screen.title()).toBe('Ready');
  });

  it('opens on a later window when the first one closes before it loads', async () => {
    await using context = await launchApp(`app.on('window-all-closed', () => undefined);
    app.whenReady().then(() => {
      const server = ${UNFINISHED_SERVER};
      server.listen(0, '127.0.0.1', () => {
        const splash = new BrowserWindow({ show: false });
        splash.loadURL('http://127.0.0.1:' + server.address().port + '/').catch(() => undefined);
        setTimeout(() => splash.destroy(), 600);
        setTimeout(() => { ${LOADED}; }, 900);
      });
    });`);
    await context.app.open();

    expect(await context.screen.title()).toBe('Loaded');
  });

  it('sets screen to the first window that loads while an earlier window is still loading', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      const server = ${UNFINISHED_SERVER};
      server.listen(0, '127.0.0.1', () => {
        const splash = new BrowserWindow({ show: false });
        // A window is listed only once its first page commits, which a slow machine can delay past any fixed wait.
        splash.webContents.once('did-navigate', () => { ${LOADED}; });
        splash.loadURL('http://127.0.0.1:' + server.address().port + '/').catch(() => undefined);
      });
    });`);
    await context.app.open();

    expect(await context.screen.title()).toBe('Loaded');
    expect(await context.screen.isActive()).toBe(true);
    await context.waitForScreen({ title: 'Splash' });
    expect(await context.screens()).toHaveLength(2);
  });

  it('fails and reports that the app quit before opening a window, with its exit code and stderr including a last line without a newline, and leaves no running process', async () => {
    await using context = await launchApp(`console.error('license check failed'); process.exit(3);`);

    await expect(context.app.open()).rejects.toThrow(/the app quit before it opened a window \(with exit code 3\)\. The app wrote to stderr:\n(.*\n)*license check failed/);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);

    await using unterminated = await launchApp(`process.stderr.write('license failure'); process.exit(3);`);

    await expect(unterminated.app.open()).rejects.toThrow(/license failure/);
  });

  it('shows only the length of a long stderr line so no part of a secret appears in the error', async () => {
    await using context = await launchApp(`process.stderr.write('short line\\n' + 'x'.repeat(498) + ' secret value ' + 'y'.repeat(5000) + '\\n'); process.exit(3);`);

    const message = await failureOf(context.app.open());

    expect(message).toContain('short line\n(a line of 5512 characters)');
    expect(message).not.toMatch(/x{2}|secret/);
    expect(message.length).toBeLessThan(2000);
  });

  it('fails when a window loads nothing, reports that as the reason, and leaves no running process', async () => {
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false }));`, { timeout: 4000 });

    const started = Date.now();
    const message = await failureOf(context.app.open());

    expect(Date.now() - started).toBeLessThan(4000);
    expect(message).toMatch(/opened no window that loaded a page within \d+ms: 1 window has loaded nothing yet/);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);
  });

  it('fails a restart and reports the reason when quitting the old app uses part of the timeout', async () => {
    await using context = await launchApp(`const marker = require('node:path').join(app.getPath('userData'), 'opened');
    const reopened = require('node:fs').existsSync(marker);
    require('node:fs').writeFileSync(marker, '');
    app.on('will-quit', () => {
      const until = Date.now() + 2000;
      while (Date.now() < until);
    });
    app.whenReady().then(() => reopened ? new BrowserWindow({ show: false }) : ${LOADED});`);
    await context.app.open();

    await expect(context.app.open({ restart: true, timeout: 10_000 })).rejects.toThrow(/1 window has loaded nothing yet/);
  });

  it('fails within the open timeout to open an app whose main process hangs, reports the reason, and leaves no running process', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      new BrowserWindow({ show: false });
      const until = Date.now() + 60_000;
      while (Date.now() < until);
    });`, { timeout: 8000 });

    const started = Date.now();
    const message = await failureOf(context.app.open());

    expect(Date.now() - started).toBeLessThan(8000);
    expect(message).toMatch(/the app opened no window (?:that loaded a page )?within \d+ms/);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);
  });

  it('starts no app when quitting the old one uses up the restart timeout', async () => {
    await using context = await launchApp(`require('node:fs').appendFileSync(require('node:path').join(app.getPath('userData'), 'starts'), 'started\\n');
    app.on('will-quit', () => {
      const until = Date.now() + 2000;
      while (Date.now() < until);
    });
    app.whenReady().then(() => { ${LOADED}; });`);
    await context.app.open();

    const message = await failureOf(context.app.open({ restart: true, timeout: 500 }));

    expect(message).toMatch(/timed out/);
    await context.app.close();
    expect(readFileSync(path.join(context.app.userDataDir, 'starts'), 'utf8')).toBe('started\n');
  });

  it('kills the whole app when its launch is cancelled', async () => {
    const cancel = new AbortController();
    await using context = await launchApp(`app.whenReady().then(() => {
      new BrowserWindow({ show: false });
      require('node:fs').writeFileSync(require('node:path').join(app.getPath('userData'), 'ready'), '');
    });`, { signal: cancel.signal });

    const opening = failureOf(context.app.open());
    await expect.poll(() => existsSync(path.join(context.app.userDataDir, 'ready')), { timeout: 10_000 }).toBe(true);
    cancel.abort();

    expect(await opening).toMatch(/cancelled/);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('fails and reports that the operating system could not start the app binary', async () => {
    await using context = await launchApp(`app.quit();`, {}, { executable: '#!/no/such/interpreter\n' });

    await expect(context.app.open()).rejects.toThrow(/could not launch .*executable with \.: spawn /);
  });

  it('passes a Chromium switch from app.launchArguments to Chromium', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { ${LOADED}; });`, { app: { appPath: '.', launchArguments: ['--lang=de'] } });
    await context.app.open({ env: { LANGUAGE: '', LC_ALL: 'en_US.UTF-8' } });

    expect(await context.screen.evaluate(() => navigator.language)).toBe('de');
    expect(await context.app.evaluate(({ app }) => app.commandLine.getSwitchValue('lang'))).toBe('de');
  });

  it.skipIf(process.platform === 'win32')('opens the app when TMPDIR is a relative path', async () => {
    const cwd = process.cwd();
    process.chdir(tempFolder());
    vi.stubEnv('TMPDIR', '.');
    try {
      await using context = await launchApp(oneWindow('<title>Loaded</title>'));
      await context.app.open();

      expect(await context.screen.title()).toBe('Loaded');
      expect(path.isAbsolute(context.app.userDataDir)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      process.chdir(cwd);
    }
  });
});

describe('closing the app', () => {
  it('quits an app that cancels its own quit', async () => {
    await using context = await launchApp(`setTimeout(() => app.exit(), 25_000); app.on('before-quit', (event) => event.preventDefault()); app.whenReady().then(() => { ${LOADED}; });`);
    await context.app.open();

    const started = Date.now();
    await context.app.close();

    expect(Date.now() - started).toBeLessThan(10_000);
    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);
  });

  it('keeps using the app when the app cancels a quit that it started, and app.open() does not relaunch it', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { ${LOADED}; });`);
    await context.app.open();
    const pid = await context.app.evaluate(() => process.pid);

    await context.app.evaluate(({ app: main }) => {
      main.once('before-quit', (event) => event.preventDefault());
      main.quit();
    });
    await context.app.open();

    expect(await context.screen.title()).toBe('Loaded');
    expect(await context.app.evaluate(() => process.pid)).toBe(pid);
  });

  it('keeps using the app when a <webview> guest closes itself and the host keeps the guest', async () => {
    const page = `<title>Host</title><webview src="data:text/html,<title>Guest</title><button onclick='window.close()'>Close</button>"></webview>`;
    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { webviewTag: true } }).loadURL(${JSON.stringify(dataUrl(page))}));`);
    await context.app.open();
    const pid = await context.app.evaluate(() => process.pid);
    const guest = await context.waitForScreen({ title: 'Guest' });

    await guest.getByRole('button', 'Close').tap();
    await expect.poll(() => guest.evaluate(() => window.closed)).toBe(true);
    await context.app.open();

    expect(await context.app.evaluate(() => process.pid)).toBe(pid);
    expect(await context.screen.title()).toBe('Host');

    await guest.close();

    expect(await guest.isClosed()).toBe(true);
  });

  it.each([
    ['its main process is busy before it quits', `app.on('window-all-closed', () => { const end = Date.now() + 300; while (Date.now() < end); app.quit(); });`, 'window.close()'],
    ['the page is busy before its close reaches the main process', `app.on('window-all-closed', () => app.quit());`, 'setTimeout(() => { const end = Date.now() + 300; while (Date.now() < end); }); window.close()'],
  ])('opens the app again when a tap closes its last window and the app quits, while %s', async (_case, quit, onclick) => {
    await using context = await launchApp(`${quit} ${oneWindow(`<title>Loaded</title><button onclick="${onclick}">Quit</button>`)}`);
    await context.app.open();
    const pid = await context.app.evaluate(() => process.pid);

    const tapped = await context.screen.getByRole('button', 'Quit').tap().then(() => 'tapped', (error: { readonly code?: unknown }) => error.code);
    await context.app.open();

    expect(['tapped', 'ACTION_FAILED']).toContain(tapped);
    expect(await context.app.evaluate(() => process.pid)).not.toBe(pid);
    expect(await context.screen.title()).toBe('Loaded');
  });

  it.skipIf(process.platform === 'win32')('ends the instance that app.relaunch() starts, so no part of the app runs after close()', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { ${LOADED}; });`);
    await context.app.open();
    const pid = await context.app.evaluate(() => process.pid);

    await context.app.evaluate(({ app: main }) => {
      setTimeout(() => {
        main.relaunch();
        main.exit(0);
      }, 50);
    });
    await expect.poll(() => processesOf(context.app.userDataDir).some((line) => line.trim().startsWith(`${pid} `)), { timeout: 30_000 }).toBe(false);
    await context.app.open();
    await context.app.close();

    await expect.poll(() => processesOf(context.app.userDataDir)).toEqual([]);
  }, 60_000);

  it('opens the app again when its main process is too busy quitting to answer', async () => {
    await using context = await launchApp(`app.whenReady().then(() => { ${LOADED}; });`);
    await context.app.open();
    const pid = await context.app.evaluate(() => process.pid);

    await context.app.evaluate(({ app: main }) => new Promise<void>((resolve) => {
      main.once('before-quit', () => {
        resolve();
        setImmediate(() => {
          const end = Date.now() + 2_000;
          while (Date.now() < end);
        });
      });
      setImmediate(() => main.quit());
    }));
    await context.app.open();

    expect(await context.app.evaluate(() => process.pid)).not.toBe(pid);
  });
});
