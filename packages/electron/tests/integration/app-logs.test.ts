import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'vitest';
import { expect } from 'e2e';
import type { SessionEvent } from '@e2e-dev/core';
import { launchApp, oneWindow, tempFolder } from './app.ts';

type SlowPageOptions = {
  readonly mainLogs?: boolean;
  readonly onEvent?: (event: SessionEvent) => void;
};

const LOADED = oneWindow('<title>Loaded</title>');

async function launchPage(script: string) {
  return await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'index.html')));`, {}, {
    files: { 'index.html': '<title>Page</title><script src="page.js"></script>', 'page.js': script },
  });
}

async function launchSlowPage(script: string, { mainLogs = false, onEvent }: SlowPageOptions = {}) {
  return await launchApp(`app.whenReady().then(() => {
    require('electron').session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      if (!details.url.endsWith('slow.js')) return callback({});
      if (${mainLogs}) setTimeout(() => console.log('after the window'), 100);
      setTimeout(() => callback({}), 1_000);
    });
    void new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'index.html'));
  });`, onEvent === undefined ? {} : { onEvent }, {
    files: { 'index.html': `<title>Slow</title><script>${script}; document.write('<script src="slow.js"></' + 'script>');</script>`, 'slow.js': '' },
  });
}

describe('the app log', () => {
  it('includes the script URL and 1-based line number on each console line, and drops empty lines', async () => {
    await using context = await launchPage("console.info('info');\nconsole.debug('debug');\nconsole.warn('warn');\nconsole.error('error');\nconsole.log('');");
    await context.app.open();
    const script = expect.stringMatching(/^file:\/\/\/.*\/page\.js$/);

    await expect.poll(async () => (await context.screen.logs.snapshot()).map(({ level, text, location }) => ({ level, text, location }))).toEqual([
      { level: 'info', text: 'info', location: { url: script, line: 1, column: expect.any(Number) } },
      { level: 'debug', text: 'debug', location: { url: script, line: 2, column: expect.any(Number) } },
      { level: 'warning', text: 'warn', location: { url: script, line: 3, column: expect.any(Number) } },
      { level: 'error', text: 'error', location: { url: script, line: 4, column: expect.any(Number) } },
    ]);
  });

  it('reports an error with no message, and a rejected value that is not an Error, as the app threw them', async () => {
    await using context = await launchPage("setTimeout(() => {\n  throw new RangeError();\n});\nsetTimeout(() => void Promise.reject('refused'), 50);");
    await context.app.open();

    await expect.poll(async () => (await context.screen.errors.snapshot()).map(({ name, message, stack }) => ({ name, message, stack }))).toEqual([
      { name: 'RangeError', message: '', stack: expect.stringMatching(/^RangeError\n {4}at .*page\.js:2:/) },
      { name: '', message: 'refused', stack: '' },
    ]);
  });

  it('keeps an error\'s full name separate from its message even when the name is not an identifier', async () => {
    await using context = await launchPage("class Blocked extends Error {\n  name = 'HTTP Error';\n}\nsetTimeout(() => {\n  throw new Blocked('blocked: by policy');\n});");
    await context.app.open();

    await expect.poll(async () => (await context.app.errors.snapshot()).map(({ name, message, stack }) => ({ name, message, stack }))).toEqual([
      { name: 'HTTP Error', message: 'blocked: by policy', stack: expect.stringMatching(/^HTTP Error: blocked: by policy\n {4}at /) },
    ]);
  });

  it('keeps a message line that looks like a stack frame as part of the message', async () => {
    await using context = await launchPage("setTimeout(() => {\n  throw new Error('private-prefix\\n    at private-suffix');\n});");
    await context.app.open();

    await expect.poll(async () => (await context.app.errors.snapshot()).map(({ name, message, stack }) => ({ name, message, stack }))).toEqual([
      {
        name: 'Error',
        message: 'private-prefix\n    at private-suffix',
        stack: expect.stringMatching(/^Error: private-prefix\n {4}at private-suffix\n[^]* {4}at .*page\.js:2:/),
      },
    ]);
  });

  it('keeps the order in which the main process and a window logged while the app opened', async () => {
    await using context = await launchSlowPage("console.log('from the window')", { mainLogs: true });
    await context.app.open();

    await expect.poll(async () => (await context.app.logs.snapshot()).map(({ text }) => text)).toEqual(['from the window', '[main] after the window']);
  });

  it('keeps an error that a window logged while the app opened, even when 600 lines follow it', async () => {
    await using context = await launchSlowPage("console.error('broke'); for (let i = 1; i <= 600; i++) console.log('line ' + i)");
    await context.app.open();

    await expect.poll(async () => (await context.app.logs.snapshot()).map(({ text }) => text)).toEqual([
      'broke',
      ...Array.from({ length: 500 }, (_, index) => `line ${index + 101}`),
    ]);
  });

  it('keeps an error and the newest very long lines a window logged while the app opened', async () => {
    await using context = await launchSlowPage("console.error('broke'); for (let i = 1; i <= 4; i++) console.log(i + 'x'.repeat(400_000))");
    await context.app.open();

    await expect.poll(async () => (await context.app.logs.snapshot()).map(({ text }) => text.slice(0, 5))).toEqual(['broke', '3xxxx', '4xxxx']);
  });

  it('keeps every console line that a window logged while the app opened, even when dialogs open after them', async () => {
    const dialogs: string[] = [];
    await using context = await launchSlowPage("for (let i = 1; i <= 500; i++) console.log('line ' + i); for (let i = 0; i < 5; i++) alert('Heads up')", {
      onEvent: (event) => {
        if (event.type === 'system') {
          dialogs.push(event.text);
        }
      },
    });
    await context.onDialog('accept');
    await context.app.open();

    await expect.poll(() => dialogs.length).toBe(5);
    expect((await context.screen.logs.snapshot()).map(({ text }) => text)).toEqual(Array.from({ length: 500 }, (_, index) => `line ${index + 1}`));
  });

  it('logs … for a string that V8 shortens inside an object so no part of a secret appears in the log', async () => {
    const token = `tok_${'a1b2c3d4e5'.repeat(14)}`;
    await using context = await launchApp(LOADED);
    await context.app.open();

    await context.app.evaluate((_, value) => console.log({ token: value }), token);
    await context.screen.evaluate((value) => console.log({ token: value }), token);

    await expect.poll(async () => (await context.app.logs.snapshot()).map(({ text }) => text)).toEqual(expect.arrayContaining(['{token: …}', '[main] {token: …}']));
    expect(JSON.stringify(await context.app.logs.snapshot())).not.toContain(token.slice(0, 50));
  });

  it('leaves Chromium\'s own console lines out of app.logs, and reports an opened dialog as a system event', async () => {
    const events: SessionEvent[] = [];
    await using context = await launchApp(oneWindow('<title>Broken</title><img src="http://127.0.0.1:9/missing.png"><script>setTimeout(() => alert("Heads up"), 50)</script>'), {
      onEvent: (event) => {
        events.push(event);
      },
    });
    await context.onDialog('accept');
    await context.app.open();

    await expect.poll(() => events.map((event) => {
      if (event.type === 'console') return `console ${event.traceOnly === true ? 'trace only' : 'kept'}: ${event.text.split(':')[0]}`;
      if (event.type === 'system') return `system: ${event.text}`;
      return event.type;
    })).toEqual(expect.arrayContaining([
      'console trace only: Failed to load resource',
      expect.stringMatching(/^system: alert dialog opened/),
    ]));
    expect(await context.app.logs.snapshot()).toEqual([]);
    expect(await context.screen.logs.snapshot()).toEqual([]);
  });

  it('leaves what the DevTools of an app window logs out of app.logs', async () => {
    await using context = await launchApp(LOADED);
    await context.app.open();

    await context.app.evaluate(async ({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0]?.webContents;
      if (contents === undefined) throw new Error('the app has no window');
      const opened = new Promise<void>((resolve) => contents.once('devtools-opened', () => resolve()));
      contents.openDevTools({ mode: 'detach', activate: false });
      await opened;
      await contents.devToolsWebContents?.executeJavaScript("console.error('from devtools')");
      await contents.executeJavaScript("console.log('from the window')");
    });

    await expect.poll(async () => (await context.app.logs.snapshot()).map(({ text }) => text)).toContain('from the window');
    expect((await context.app.logs.snapshot()).map(({ text }) => text)).toEqual(['from the window']);
  });

  it('lets the app collect an object it logged, in a window or the main process, once the console history drops it', async () => {
    await using context = await launchApp(`app.commandLine.appendSwitch('js-flags', '--expose-gc');
      require('node:v8').setFlagsFromString('--expose-gc');
      globalThis.collect = require('node:vm').runInNewContext('gc');
      ${LOADED}`);
    await context.app.open();
    const logRecord = (): void => {
      const record = { id: 1 };
      console.log('record', record);
      Reflect.set(globalThis, 'logged', new WeakRef(record));
      for (let line = 0; line < 1000; line += 1) console.log('filler');
      console.log('logged');
    };
    const collected = (): boolean => (Reflect.get(globalThis, 'logged') as WeakRef<object>).deref() === undefined;

    await context.screen.evaluate(logRecord);
    await expect.poll(async () => (await context.screen.logs.snapshot()).map(({ text }) => text)).toContain('logged');
    await context.screen.evaluate(() => (Reflect.get(globalThis, 'gc') as () => void)());
    expect(await context.screen.evaluate(collected)).toBe(true);

    await context.app.evaluate(logRecord);
    await expect.poll(async () => (await context.app.logs.snapshot()).map(({ text }) => text)).toContain('[main] logged');
    await context.app.evaluate(() => (Reflect.get(globalThis, 'collect') as () => void)());
    expect(await context.app.evaluate(collected)).toBe(true);
  });

  it('reports what a window logs and throws while it shows a file outside the app', async () => {
    const outside = path.join(tempFolder(), 'outside.html');
    writeFileSync(outside, '<title>Outside</title><script>console.error("outside line"); setTimeout(() => { throw new Error("outside error"); });</script>');
    await using context = await launchApp(`app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false });
  await window.loadFile(require('node:path').join(__dirname, 'index.html'));
  const other = new BrowserWindow({ show: false });
  await other.loadFile(${JSON.stringify(outside)});
});`, {}, { files: { 'index.html': '<title>App</title><script>console.error("app line")</script>' } });
    await context.app.open();

    await expect.poll(async () => (await context.app.errors.snapshot()).map(({ message }) => message)).toEqual(['outside error']);
    expect((await context.app.logs.snapshot()).map(({ text }) => text)).toEqual(['app line', 'outside line']);
  });

  it('reports a crashed window as an error in app.errors', async () => {
    await using context = await launchApp(LOADED);
    await context.app.open();

    await context.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer());

    await expect.poll(async () => (await context.app.errors.snapshot()).map(({ name, message, stack }) => ({ name, message, stack }))).toEqual([
      { name: 'Crash', message: 'a window\'s renderer crashed', stack: '' },
    ]);
    expect(await context.screen.errors.snapshot()).toHaveLength(1);
  });
});
