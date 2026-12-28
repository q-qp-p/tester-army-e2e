import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ElectronProcess } from '../../../packages/electron/src/launcher.ts';
import { PageTarget } from '../../../packages/electron/src/page.ts';
import { electronBinary, launchEnvironment } from '../../../packages/electron/tests/integration/electron-binary.ts';

const MAIN = `
const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => new BrowserWindow({ show: false, width: 800, height: 600 }).loadURL('about:blank'));
app.on('window-all-closed', () => app.quit());
`;

const STARTUP_MS = 20_000;

interface TestWindow {
  readonly page: PageTarget;
  close(): Promise<void>;
}

export async function openTestWindow(switches: readonly string[] = []): Promise<TestWindow> {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-test-'));
  writeFileSync(path.join(directory, 'main.js'), MAIN);
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'test-window', main: 'main.js' }));
  const app = new ElectronProcess({ executable: electronBinary(), args: [`--user-data-dir=${path.join(directory, 'data')}`, ...switches, directory], cwd: directory, env: launchEnvironment() });
  const { root } = app.browser;

  const stop = async (): Promise<void> => {
    app.killNow();
    await app.exited;
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };

  const opened = new Promise<PageTarget>((resolve, reject) => {
    setTimeout(() => reject(new Error(`Electron opened no window within ${STARTUP_MS}ms:\n${app.stderrTail(10).join('\n')}`)), STARTUP_MS).unref();
    void app.exited.then(() => reject(new Error(`Electron exited before it opened a window:\n${app.stderrTail(10).join('\n')}`)));
    root.on('Target.targetCreated', ({ targetInfo }) => {
      if (targetInfo.type !== 'page') return;
      void (async () => {
        const { sessionId } = await root.send('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true });
        const target = new PageTarget(targetInfo.targetId, app.browser.session(sessionId), targetInfo.url);
        await target.session.send('Page.enable');
        await target.session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        resolve(target);
      })().catch(reject);
    });
    root.send('Target.setDiscoverTargets', { discover: true }).catch(reject);
  });
  const page = await opened.catch(async (cause: unknown) => {
    await stop();
    throw cause;
  });

  return {
    page,
    close: stop,
  };
}
