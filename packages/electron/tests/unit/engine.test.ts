import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineSessionHandle, EngineRuntime, Screen } from '@e2e-dev/core/engine';
import { describe, expect, it, onTestFinished } from 'vitest';
import { electron } from '../../src/engine.ts';
import type { ElectronApp, ElectronExtension } from '../../src/fixtures.ts';
import { checkCwd, checkLaunchArguments, checkLaunchOptions, ownedArgument, resolveOptions } from '../../src/options.ts';
import { ElectronSurface } from '../../src/surface.ts';
import { testSteps } from './helpers/steps.ts';

describe('electron()', () => {
  const signal = new AbortController().signal;

  async function startRuntime(): Promise<EngineRuntime<ElectronExtension>> {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-electron-runtime-'));
    const runtime = await electron({ executablePath: process.execPath }).start!({ projectRoot: root, headed: false, signal, onEvent: () => undefined });
    onTestFinished(async () => {
      await runtime.dispose({ signal });
      rmSync(root, { recursive: true, force: true });
    });
    return runtime;
  }

  function dataDirectory(handle: EngineSessionHandle<ElectronExtension>): string {
    return (handle.extend!(testSteps(1_000), {} as Screen).app as ElectronApp).userDataDir;
  }

  it('identifies an app by its path, else its executable, relative to the project', () => {
    const first = path.resolve('/runner-a/repo');
    const second = path.resolve('/runner-b/checkout');
    const executablePath = '.\\dist\\App';
    for (const [options, projectRoot, identity] of [
      [{ app: { appPath: './build/../main.js' }, executablePath }, first, 'main.js'],
      [{ app: { appPath: path.join(first, 'main.js') } }, first, 'main.js'],
      [{ app: { appPath: path.join(second, 'main.js') } }, second, 'main.js'],
      [{ executablePath }, first, 'dist/App'],
      [{ executablePath: path.join(second, 'dist', 'App') }, second, 'dist/App'],
      [{ executablePath: '/opt/App' }, first, '/opt/App'],
    ] as const) {
      expect(electron(options).appIdentity({ projectRoot })).toBe(identity);
    }
  });

  it('identifies an app the same when either path reaches the project through a symlink', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-electron-identity-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'project');
    const linked = path.join(root, 'linked');
    const outside = path.join(root, 'outside.js');
    mkdirSync(project);
    writeFileSync(outside, '');
    symlinkSync(project, linked, 'junction');
    const identity = (appPath: string, projectRoot: string) => electron({ app: { appPath } }).appIdentity({ projectRoot });
    expect(identity(path.join(project, 'build', 'main.js'), linked)).toBe('build/main.js');
    expect(identity(path.join(linked, 'build', 'main.js'), project)).toBe('build/main.js');
    expect(identity('../outside.js', linked)).toBe('../outside.js');
    symlinkSync(outside, path.join(project, 'main.js'));
    expect(identity(path.join(project, 'main.js'), project)).toBe('main.js');
  });

  it('checks the executable without reserving resources or limiting concurrency', async () => {
    const engine = electron({ executablePath: process.execPath });
    await expect(engine.provision?.({
      runId: 'run', targetName: 'electron',
      projectRoot: process.cwd(), headed: false, demand: 4, signal, onEvent: () => undefined,
    })).resolves.toEqual({});
  });

  it('rejects unsupported launch options before opening a handle', async () => {
    const runtime = await startRuntime();
    await expect(runtime.launch({ signal, overrides: { locale: 'fr' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('opens a plain handle with the operations of a Chromium window driven over the DevTools protocol', async () => {
    const handle = await (await startRuntime()).launch({ signal });
    expect(Object.getPrototypeOf(handle)).toBe(Object.prototype);
    expect(Object.keys(handle).toSorted()).toEqual([
      'actions',
      'artifacts',
      'back',
      'closeApp',
      'dispose',
      'domClasses',
      'errors',
      'extend',
      'flush',
      'info',
      'keyboard',
      'locate',
      'logs',
      'measureViewportIntersection',
      'observe',
      'openApp',
      'perform',
      'performAt',
      'pointerActions',
      'reset',
      'screens',
    ]);
    expect(handle.actions?.kinds).toContain('setInputFiles');
    expect(handle.actions?.kinds).toContain('setInputFilePayloads');
    expect(handle.actions?.modifiers).toBe(true);
    expect(handle.pointerActions?.kinds).toContain('swipeTo');
    expect(handle.artifacts?.startVideo).toBeTypeOf('function');
    expect(handle.artifacts?.stopVideo).toBeTypeOf('function');
    expect(Object.keys(handle.screens!).toSorted()).toEqual(['close', 'focus', 'list', 'title', 'url']);
    expect(Object.keys(handle.keyboard!).toSorted()).toEqual(['press', 'type']);
    expect(handle.logs).toBe(true);
    expect(handle.errors).toBe(true);
    expect(await handle.info!({ signal, timeoutMs: 1_000, origin: 'test' })).toEqual({});
  });

  it('needs app.appPath unless a packaged executable can locate the app', () => {
    expect(() => electron(undefined as never)).toThrow(/^electron\(\) needs app\.appPath/);
    expect(() => electron({ app: { appPath: './app/' } })).not.toThrow();
    expect(() => electron({ executablePath: '/Applications/My App.app/Contents/MacOS/My App' })).not.toThrow();
    expect(() => electron({ app: { appPath: '.', launchArguments: ['--lang=de'] } })).not.toThrow();
  });

  it('refuses app fields an Electron app has no use for, and a file for its URL', () => {
    const refused = (app: object, message: RegExp): void =>
      expect(() => electron({ app } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(message) }));
    refused({ appPath: '.', url: 'http://localhost:3000' }, /loads its own pages/);
    refused({ appPath: '.', url: 'file:///tmp/index.html' }, /loads its own pages/);
    refused({ appPath: '.', basicAuth: { username: 'a', password: 'b' } }, /app\.basicAuth/);
    refused({ appPath: '.', linkBase: 'myapp://' }, /app\.linkBase/);
    refused({ bundleId: 'com.example.app' }, /app\.bundleId/);
    refused({ appPath: '.', permissions: { camera: 'granted' } }, /app\.permissions/);
    refused({ appPath: '.', launchArguments: { lang: 'de' } }, /list of strings/);
    refused({ appPath: '.', launchArguments: '--lang=de' }, /app\.launchArguments must be/);
    refused({ appPath: '.', launchArguments: ['--lang=\u0000'] }, /NUL character/);
    refused({ appPath: '' }, /app\.appPath must be a path/);
    refused({ appPath: 3 }, /app\.appPath must be a path/);
  });

  it('includes touchscreen in replayProfile only when enabled', () => {
    expect(electron({ app: { appPath: '.' } }).replayProfile?.({})).toBeUndefined();
    expect(electron({ app: { appPath: '.' }, touchscreen: true }).replayProfile?.({})).toEqual({ touchscreen: true });
  });

  it('refuses an app key it does not know, naming the nearest one', () => {
    expect(() => electron({ app: { appPth: '.' } as never })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/app has unknown key "appPth".*appPath/) }));
    expect(() => electron({ app: { appPath: '.', deviceName: 'iPhone' } as never })).toThrow(/app has unknown key "deviceName"/);
    expect(() => electron({ app: { appPath: '.', identity: 'shop' } as never })).toThrow('app.identity belongs on the target: { engine: electron({ app }), appIdentity }');
  });

  it('opens handles that each launch an app of their own, on a user-data directory of their own', async () => {
    const runtime = await startRuntime();
    const first = await runtime.launch({ signal });
    const second = await runtime.launch({ signal });
    const [one, two] = [dataDirectory(first), dataDirectory(second)];
    expect(one).not.toBe(two);
    expect(existsSync(one) && existsSync(two)).toBe(true);
    await first.dispose({ signal });
    expect(existsSync(one)).toBe(false);
    expect(existsSync(two)).toBe(true);
    await runtime.dispose({ signal });
    expect(existsSync(two)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('still removes its scratch directory and leaves the runtime when its data directory cannot be removed', async () => {
    let released = false;
    const surface = new ElectronSurface(resolveOptions({}), { projectRoot: process.cwd(), app: {}, executable: process.execPath, env: {}, released: () => { released = true; } });
    const scratch = surface['scratch']();
    const stuck = path.join(surface.dataDirectory(), 'Default');
    mkdirSync(stuck);
    writeFileSync(path.join(stuck, 'Cookies'), '');
    chmodSync(stuck, 0o500);
    onTestFinished(() => {
      chmodSync(stuck, 0o700);
      rmSync(surface.dataDirectory(), { recursive: true, force: true });
    });
    await expect(surface.dispose({ signal })).rejects.toMatchObject({ code: expect.stringMatching(/^(ENOTEMPTY|EACCES|EPERM)$/) });
    expect(existsSync(scratch)).toBe(false);
    expect(released).toBe(true);
  });

  it('refuses an open once its dispose began, so no app outlives the runtime', async () => {
    const runtime = await startRuntime();
    const first = await runtime.launch({ signal });
    const directory = dataDirectory(first);
    const disposing = runtime.dispose({ signal });
    await expect(runtime.launch({ signal })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await disposing;
    expect(existsSync(directory)).toBe(false);
  });

  it('adds the app members to app, dialogs and downloads to context, its versions to metadata without fixture aliases', async () => {
    const runtime = await startRuntime();
    const handle = await runtime.launch({ signal });
    const extension = handle.extend!(testSteps(1_000), {} as Screen);
    expect(Object.keys(extension.app ?? {}).toSorted()).toEqual(['evaluate', 'menu', 'userDataDir']);
    expect(Object.keys(extension.context ?? {}).toSorted()).toEqual(['onDialog', 'waitForDownload']);
    expect(typeof handle.openApp).toBe('function');
    expect(Object.keys(extension.metadata ?? {}).toSorted()).toEqual(['chromium', 'version']);
    expect(extension.metadata?.chromium).toBeUndefined();
    await runtime.dispose({ signal });
  });
});

describe('resolveOptions', () => {
  it('applies the defaults', () => {
    expect(resolveOptions(undefined)).toEqual({ env: {}, testIdAttribute: 'data-testid', settleMs: 100, touchscreen: false });
    expect(resolveOptions({ settle: false }).settleMs).toBe(0);
    expect(resolveOptions({ touchscreen: true }).touchscreen).toBe(true);
  });

  it('refuses unknown keys and values of the wrong shape at config load', () => {
    expect(() => resolveOptions({ headless: true } as never)).toThrow(/headless/);
    expect(() => resolveOptions({ args: ['--disable-gpu'] } as never)).toThrow(/args/);
    expect(() => resolveOptions({ launchTimeout: 1000 } as never)).toThrow(/launchTimeout/);
    expect(() => resolveOptions({ dialogs: 'accept' } as never)).toThrow(/dialogs/);
    expect(() => resolveOptions({ env: { ELECTRON_RUN_AS_NODE: '1' } })).toThrow(/ELECTRON_RUN_AS_NODE/);
    expect(() => resolveOptions({ env: { electron_run_as_node: '1' } })).toThrow(/electron_run_as_node/);
    expect(() => resolveOptions({ env: { Node_Options: '--inspect' } })).toThrow(/Node_Options/);
    expect(() => resolveOptions({ env: { A: 1 } } as never)).toThrow(/string value/);
    expect(() => resolveOptions({ testIdAttribute: 'data test' })).toThrow(/testIdAttribute/);
    expect(() => resolveOptions(null as never)).toThrow(/must be an object/);
    expect(() => resolveOptions({ cwd: '' })).toThrow(/electron\(\{ cwd \}\) must be a path/);
    expect(resolveOptions({ cwd: 'app' }).cwd).toBe('app');
    expect(() => resolveOptions({ touchscreen: 'yes' } as never)).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/electron\(\{ touchscreen \}\) must be true or false/) }));
  });

  it('refuses empty variable names and variable names holding =', () => {
    expect(() => resolveOptions({ env: { '': '1' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/empty variable name/) }));
    expect(() => resolveOptions({ env: { 'NODE_OPTIONS=--inspect': '1' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/variable name containing "="/) }));
    let withSecretKey = '';
    try {
      resolveOptions({ env: { 'secret-pad==': '1' } });
    } catch (error) {
      withSecretKey = (error as Error).message;
    }
    expect(withSecretKey).toMatch(/must not have a variable name containing "="/);
    expect(withSecretKey).not.toContain('secret-pad');
    let withValueAfterEq = '';
    try {
      resolveOptions({ env: { 'A=secret-value': '1' } });
    } catch (error) {
      withValueAfterEq = (error as Error).message;
    }
    expect(withValueAfterEq).toMatch(/must not have a variable name containing "="/);
    expect(withValueAfterEq).not.toContain('secret-value');
  });

  it('refuses a cwd that names no directory, from the project root, in doctor as at launch', async () => {
    const root = import.meta.dirname;
    const doctor = (cwd: string) => electron({ executablePath: process.execPath, cwd }).doctor!({ projectRoot: root, headed: false, signal: new AbortController().signal, onEvent: () => undefined });
    expect(await doctor('no-such-directory')).toContainEqual({ id: 'electron-cwd', status: 'fail', message: expect.stringMatching(/no-such-directory, which is not a directory/) });
    expect(await doctor('.')).not.toContainEqual(expect.objectContaining({ id: 'electron-cwd' }));
    expect(() => checkCwd('electron({ cwd })', root, '.', 'INVALID_CONFIG')).not.toThrow();
    expect(() => checkCwd('electron({ cwd })', root, undefined, 'INVALID_CONFIG')).not.toThrow();
    expect(() => checkCwd('electron({ cwd })', root, 'no-such-directory', 'INVALID_CONFIG')).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/no-such-directory, which is not a directory/) }));
    expect(() => checkCwd('electron({ cwd })', root, 'engine.test.ts', 'INVALID_CONFIG')).toThrow(/not a directory/);
  });
});

describe('checkLaunchOptions', () => {
  const root = import.meta.dirname;

  it('gives a test\'s launch its arguments, variables, and directory, with nothing by default', () => {
    expect(checkLaunchOptions(undefined, root)).toEqual({ restart: false });
    expect(checkLaunchOptions({ launchArguments: ['--flag'], env: { A: '1' }, cwd: '.' }, root)).toEqual({ restart: false, extra: { args: ['--flag'], env: { A: '1' }, cwd: '.' } });
  });

  it('refuses what the config refuses, as the test\'s own mistake', () => {
    const refused = (options: unknown, message: RegExp): void =>
      expect(() => checkLaunchOptions(options, root)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(message) }));
    refused({ headless: true }, /headless/);
    refused({ args: ['--flag'] }, /args/);
    refused({ launchArguments: '--flag' }, /launchArguments \}\) must be a list of strings/);
    refused({ launchArguments: ['--lang=\u0000'] }, /NUL character/);
    refused({ launchArguments: ['--user-data-dir=/tmp/x'] }, /app\.open\(\{ launchArguments \}\) must not set --user-data-dir/);
    refused({ launchArguments: ['--inspect=9229'] }, /--inspect/);
    refused({ env: { A: 1 } }, /string value/);
    refused({ env: { node_options: '--inspect' } }, /node_options: the engine starts the app with its own Node\.js switches/);
    refused({ cwd: '' }, /cwd \}\) must be a path/);
    refused({ cwd: 'no-such-directory' }, /not a directory/);
  });

  it('refuses owned switches with one dash, surrounding whitespace, any letter case, or other inspector flags', () => {
    for (const flag of [
      '-user-data-dir=/tmp/x',
      '-user-data-dir',
      ' --user-data-dir=/tmp/x ',
      '\t--user-data-dir=/tmp/x\r\n',
      '\u00a0--user-data-dir=/tmp/x',
      '--USER-DATA-DIR=/tmp/x',
      '-inspect=9229',
      '--INSPECT-BRK',
      '--inspect-brk-node',
      '--inspect-brk-node=0',
      '--inspect-port=9229',
      '--debug-port=9229',
      '--inspect-publish-uid=http',
      '-remote-debugging-port=9222',
      '--REMOTE-DEBUGGING-PIPE',
    ]) {
      expect(() => electron({ app: { appPath: '.', launchArguments: [flag] } }), flag).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
      expect(() => checkLaunchArguments([flag]), flag).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
      expect(() => checkLaunchOptions({ launchArguments: [flag] }, root), flag).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(() => checkLaunchOptions({ launchArguments: ['--user-data-directory=/tmp/x', '--inspector-theme=dark'] }, root)).not.toThrow();
    for (const flag of ['/user-data-dir=C:\\elsewhere', '/remote-debugging-port=9222', '/INSPECT']) {
      expect(ownedArgument(flag, 'win32'), flag).toMatch(/must not set --/);
      expect(ownedArgument(flag, 'linux'), flag).toBeUndefined();
    }
    for (const flag of ['\u0085--user-data-dir=C:\\elsewhere', ' \u0085 /INSPECT \u0085\t', '--inspect\u0085']) {
      expect(ownedArgument(flag, 'win32'), JSON.stringify(flag)).toMatch(/must not set --/);
      expect(ownedArgument(flag, 'linux'), JSON.stringify(flag)).toBeUndefined();
    }
    expect(() => checkLaunchOptions({ env: { '': '1' } }, root)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/empty variable name/) }));
    expect(() => checkLaunchOptions({ env: { 'NODE_OPTIONS=--inspect': '1' } }, root)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/variable name containing "="/) }));
  });
});
