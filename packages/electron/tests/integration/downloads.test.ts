import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { launchApp, oneWindow } from './app.ts';

const LOADED = oneWindow('<title>Loaded</title>');

function savingFirstDownloadIn(folder: string): string {
  return `let first = true;
  app.whenReady().then(() => {
    require('electron').session.defaultSession.on('will-download', (_event, item) => {
      if (first) item.setSavePath(require('node:path').join(${folder}, item.getFilename()));
      first = false;
    });
    const server = require('node:http').createServer((request, response) => {
      if (request.url === '/') return response.end('<title>Loaded</title>');
      response.setHeader('Content-Disposition', 'attachment; filename="' + request.url.slice(1) + '"');
      response.end(request.url);
    });
    server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
  });`;
}

function filesIn(folder: string): string[] {
  return existsSync(folder) ? readdirSync(folder).toSorted() : [];
}

describe('context.waitForDownload', () => {
  it('fails a download wait within its timeout, without running the trigger, while the main process is busy', async () => {
    await using context = await launchApp(LOADED);
    await context.app.open();

    void context.app.evaluate(() => {
      const until = Date.now() + 4000;
      while (Date.now() < until);
    }).catch(() => undefined);

    let triggered = false;
    const started = Date.now();

    await expect(context.waitForDownload(async () => {
      triggered = true;
    }, { timeout: 1000 })).rejects.toThrow(/no download finished within \d+ms: the app's main process did not answer/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(triggered).toBe(false);
  });

  it('stops a download wait at once when the context is cancelled while the main process is busy', async () => {
    const cancel = new AbortController();
    await using context = await launchApp(LOADED, { signal: cancel.signal });
    await context.app.open();

    void context.app.evaluate(() => {
      const until = Date.now() + 1500;
      while (Date.now() < until);
    }).catch(() => undefined);
    setTimeout(() => cancel.abort(), 50);

    const started = Date.now();

    await expect(context.waitForDownload(async () => undefined, { timeout: 1000 })).rejects.toThrow('context.waitForDownload cancelled');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('fails a download wait at once when the app cancels the download inside its will-download listener', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      require('electron').session.defaultSession.on('will-download', (_event, item) => item.cancel());
      const server = require('node:http').createServer((request, response) => {
        if (request.url === '/') return response.end('<title>Loaded</title>');
        response.setHeader('Content-Disposition', 'attachment; filename="report.txt"');
        response.end('report');
      });
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await context.app.open();
    const url = new URL('/report.txt', await context.screen.url()).href;

    await expect(context.waitForDownload(async () => {
      await context.app.evaluate(({ BrowserWindow }, address) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(address), url);
    }, { timeout: 20_000 })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'the download of report.txt was cancelled' });
  });

  it('fails a download wait at once when the app cancels the download from its own updated listener', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      require('electron').session.defaultSession.on('will-download', (_event, item) => item.once('updated', () => item.cancel()));
      const server = require('node:http').createServer((request, response) => {
        if (request.url === '/') return response.end('<title>Loaded</title><a href="/export" download="report.csv">Export</a>');
        response.write(' '.repeat(2048));
      });
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await context.app.open();

    await expect(context.waitForDownload(() => context.screen.getByRole('link', { name: 'Export' }).tap(), { timeout: 20_000 }))
      .rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'the download of report.csv was cancelled' });
  });

  it('fails a download wait at once when the server answers the download with an error status', async () => {
    await using context = await launchApp(`app.whenReady().then(() => {
      const server = require('node:http').createServer((request, response) => {
        if (request.url === '/') return response.end('<title>Loaded</title><a href="/export" download="report.csv">Export</a>');
        response.statusCode = 500;
        response.end('boom');
      });
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await context.app.open();

    await expect(context.waitForDownload(() => context.screen.getByRole('link', { name: 'Export' }).tap(), { timeout: 20_000 }))
      .rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'download failed: Electron interrupted the download of report.csv before it finished' });
  });
});

describe.skipIf(process.platform === 'win32')('downloads', () => {
  it('saves a download into the test\'s folder when the app creates the session before opening any window', async () => {
    await using context = await launchApp(`app.setPath('downloads', require('node:path').join(__dirname, 'outside'));
    app.whenReady().then(() => {
      require('electron').session.fromPartition('persist:later');
      const server = require('node:http').createServer((request, response) => {
        if (request.url !== '/file') return response.end('<title>Loaded</title>');
        response.setHeader('Content-Disposition', 'attachment; filename="later.txt"');
        response.end('later');
      });
      server.listen(0, '127.0.0.1', () => new BrowserWindow({ show: false }).loadURL('http://127.0.0.1:' + server.address().port + '/'));
    });`);
    await context.app.open();
    const origin = new URL(await context.screen.url()).origin;
    const outside = path.join(await context.app.evaluate(({ app }) => app.getAppPath()), 'outside');

    await context.app.evaluate(({ BrowserWindow, session }, url) => {
      new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition('persist:later') } }).webContents.downloadURL(url);
    }, `${origin}/file`);

    await expect.poll(() => filesIn(path.join(context.app.userDataDir, 'Downloads'))).toContain('later.txt');
    expect(filesIn(outside)).toEqual([]);
  });

  it('numbers a download to avoid a filename that the app saved itself or a file written after launch, and shortens a name too long for the file system', async () => {
    await using context = await launchApp(savingFirstDownloadIn(`app.getPath('downloads')`));
    await context.app.open();
    const origin = new URL(await context.screen.url()).origin;
    const downloads = path.join(context.app.userDataDir, 'Downloads');

    const download = async (name: string, expected: string): Promise<void> => {
      await context.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(url), `${origin}/${name}`);
      await expect.poll(() => filesIn(downloads)).toContain(expected);
    };

    await context.app.evaluate(({ app }) => process.getBuiltinModule('node:fs').writeFileSync(`${app.getPath('downloads')}/notes.txt`, 'the app\'s own'));
    await download('report.txt', 'report.txt');
    await download('report.txt', 'report (1).txt');
    await download('notes.txt', 'notes (1).txt');
    await download(`${'a'.repeat(300)}.txt`, `${'a'.repeat(251)}.txt`);
    await download(`${'a'.repeat(300)}.txt`, `${'a'.repeat(247)} (1).txt`);

    expect(readFileSync(path.join(downloads, 'report.txt'), 'utf8')).toBe('/report.txt');
    expect(readFileSync(path.join(downloads, 'notes.txt'), 'utf8')).toBe('the app\'s own');
  });

  it('numbers a download to avoid a filename that an unfinished download holds', async () => {
    await using context = await launchApp(`let first = true;
    app.whenReady().then(() => {
      require('electron').session.defaultSession.on('will-download', (_event, item) => {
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
    await context.app.open();
    const origin = new URL(await context.screen.url()).origin;
    const downloads = path.join(context.app.userDataDir, 'Downloads');

    const download = (route: string): Promise<unknown> => context.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(url), `${origin}${route}`);

    await download('/held');
    await expect.poll(() => existsSync(path.join(downloads, 'report.txt'))).toBe(true);
    rmSync(path.join(downloads, 'report.txt'));
    await download('/now');

    await expect.poll(() => filesIn(downloads)).toEqual(['report (1).txt']);
    await expect.poll(() => readFileSync(path.join(downloads, 'report (1).txt'), 'utf8')).toBe('now');
  });

  it('keeps a download\'s original filename when the app saves a file with that name in another folder', async () => {
    await using context = await launchApp(savingFirstDownloadIn(`__dirname, 'exports'`));
    await context.app.open();
    const origin = new URL(await context.screen.url()).origin;
    const exports = path.join(await context.app.evaluate(({ app }) => app.getAppPath()), 'exports');

    const download = (name: string): Promise<unknown> => context.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0]?.webContents.downloadURL(url), `${origin}/${name}`);

    await download('report.txt');
    await expect.poll(() => filesIn(exports)).toContain('report.txt');
    await download('report.txt');

    await expect.poll(() => filesIn(path.join(context.app.userDataDir, 'Downloads'))).toEqual(['report.txt']);
  });
});
