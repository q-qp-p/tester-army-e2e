import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { launchApp, noInspectorBinary } from './app.ts';

describe.skipIf(process.platform === 'win32')('an app with no inspector', () => {
  it('opens an app whose main process has no inspector, and saves its downloads in the test\'s folder', async () => {
    const notices: string[] = [];
    await using context = await launchApp(`app.whenReady().then(() => {
      const server = require('node:http').createServer((request, response) => {
        if (request.url !== '/file') return response.end('<title>Loaded</title><a href="/file">file</a>');
        response.setHeader('Content-Disposition', 'attachment; filename="saved.txt"');
        response.end('saved');
      });
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`, {
      onEvent: (event) => {
        if (event.type === 'system') {
          notices.push(event.text);
        }
      },
    }, { executable: noInspectorBinary() });
    await context.app.open();

    await expect.poll(() => notices).toContainEqual(expect.stringMatching(/the app's main process opened no inspector/));
    await expect(context.app.evaluate(() => 1)).rejects.toThrow(/opened no inspector/);

    await context.screen.getByRole('link', 'file').tap();

    const downloads = path.join(context.app.userDataDir, 'Downloads');
    await expect.poll(() => (existsSync(downloads) ? readdirSync(downloads) : [])).toContain('saved.txt');
  });

  it('reads the pages of a packaged app whose splash window closes while the app opens', async () => {
    await using context = await launchApp(`app.on('window-all-closed', () => undefined);
    app.whenReady().then(() => {
      const splash = new BrowserWindow({ show: false });
      splash.webContents.once('did-finish-load', () => setTimeout(() => {
        splash.destroy();
        new BrowserWindow({ show: false }).loadFile(require('node:path').join(__dirname, 'bundle', 'ui', 'index.html'));
      }, 150));
      splash.loadFile(require('node:path').join(__dirname, 'bundle', 'splash', 'index.html'));
    });`, { app: {} }, {
      files: {
        'bundle/splash/index.html': '<title>splash</title>',
        'bundle/ui/index.html': '<title>ui</title><h1>Welcome</h1><a href="../other/index.html">Other</a>',
        'bundle/other/index.html': '<title>other</title><h1>Other</h1>',
      },
      executable: noInspectorBinary({ ownFolder: true }),
    });
    await context.app.open();

    expect(await context.screen.title()).toBe('ui');
    expect(await context.screen.tree()).toContain('Welcome');

    await context.screen.getByRole('link', 'Other').tap();
    await expect(context.screen.getByRole('heading')).toHaveText('Other');
  });
});
