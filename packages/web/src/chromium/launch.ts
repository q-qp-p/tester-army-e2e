import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { ConfigurationError, EngineError, raceAbort, withTimeout } from '@e2e-dev/core/engine';
import { Connection, pipeTransport } from '@e2e-dev/dom/cdp';
import { browserOfProduct, BROWSER_TITLES, type BrowserLaunchOptions, type BrowserName, type CdpTarget } from '../browser-connection.ts';
import { launchSupportProblem, projectEnv, runnableExecutable } from '../install.ts';
import { connectionFailure, openCdpSocket, type ConnectOptions } from './cdp/socket.ts';
import { killGroup, startWatchdog, type Watchdog } from './watchdog.ts';

const SAFARI_SUFFIX = ' Version/26.0 Safari/605.1.15';

export interface LaunchedChromium {
  readonly connection: Connection;
  readonly browser: BrowserName;
  readonly version: string;
  readonly userAgent?: string | undefined;
  readonly downloadRoot?: string | undefined;
  readonly windowScale?: number | undefined;
  isConnected(): boolean;
  onDisconnect(handler: () => void): () => void;
  close(): Promise<void>;
}

interface LaunchOptions extends ConnectOptions {
  readonly browserName?: BrowserName | undefined;
  readonly projectRoot?: string | undefined;
  readonly headed: boolean;
  readonly chromiumSandbox: boolean;
  readonly deviceScaleFactor?: number | undefined;
  readonly launch?: BrowserLaunchOptions | undefined;
}

const CLOSE_TIMEOUT_MS = 3_000;
const TERMINATE_TIMEOUT_MS = 1_500;

const CHROMIUM_ARGS = [
  '--disable-field-trial-config',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-back-forward-cache',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-component-extensions-with-background-pages',
  '--disable-component-update',
  '--no-default-browser-check',
  '--disable-default-apps',
  '--disable-dev-shm-usage',
  '--disable-extensions',
  '--allow-pre-commit-input',
  '--disable-hang-monitor',
  '--disable-ipc-flooding-protection',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-renderer-backgrounding',
  '--force-color-profile=srgb',
  '--metrics-recording-only',
  '--no-first-run',
  '--password-store=basic',
  '--use-mock-keychain',
  '--no-service-autorun',
  '--disable-search-engine-choice-screen',
  '--disable-infobars',
  `--disable-features=${[
    'AvoidUnnecessaryBeforeUnloadCheckSync',
    'DestroyProfileOnBrowserClose',
    'DialMediaRouteProvider',
    'GlobalMediaControls',
    'HttpsUpgrades',
    'LensOverlay',
    'MediaRouter',
    'PaintHolding',
    'ThirdPartyStoragePartitioning',
    'BlockOriginHeaderModificationOnRedirect',
    'AvoidCorsURLLoaderRestartOnRedirect',
    'Translate',
    'AutoDeElevate',
    'OptimizationHints',
    'NetworkTimeServiceQuerying',
    'AimEnabled',
  ].join(',')}`,
  '--enable-features=CDPScreenshotNewSurface',
  '--enable-unsafe-swiftshader',
];

function chromiumArgs(profile: string, options: LaunchOptions, fullBuild: boolean, windowScale: number | undefined): string[] {
  const enabled = new Set<string>();
  const disabled = new Set<string>();
  const args: string[] = [];
  for (const arg of [...CHROMIUM_ARGS, ...(options.launch?.args ?? [])]) {
    if (arg === '--remote-debugging-port' || arg.startsWith('--remote-debugging-port=')) continue;
    const match = /^--(enable|disable)-features=(.*)$/.exec(arg);
    if (!match) {
      args.push(arg);
      continue;
    }
    const features = match[1] === 'enable' ? enabled : disabled;
    for (const feature of match[2]!.split(',')) if (feature) features.add(feature);
  }
  if (!options.chromiumSandbox) args.push('--no-sandbox');
  if (windowScale !== undefined) args.push(`--force-device-scale-factor=${windowScale}`);
  if (!options.headed) {
    args.push(fullBuild ? '--headless=new' : '--headless', '--hide-scrollbars', '--mute-audio',
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4');
  }
  args.push(`--enable-features=${[...enabled].join(',')}`, `--disable-features=${[...disabled].join(',')}`);
  return [...args, '--remote-debugging-pipe=cbor', `--user-data-dir=${profile}`, 'about:blank'];
}

function connectSignal({ timeoutMs, signal }: ConnectOptions): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

interface BrowserVersion {
  readonly product: string;
  readonly userAgent?: string;
}

function safariUserAgent({ product, userAgent }: BrowserVersion): string | undefined {
  return browserOfProduct(product) === 'webkit' && userAgent?.includes('Safari/') === false ? `${userAgent}${SAFARI_SUFFIX}` : undefined;
}

function browserHandle(connection: Connection, version: BrowserVersion, close: () => Promise<void>, downloadRoot?: string, windowScale?: number): LaunchedChromium {
  const { product } = version;
  return {
    connection,
    browser: browserOfProduct(product),
    version: product.slice(product.indexOf('/') + 1),
    userAgent: safariUserAgent(version),
    downloadRoot,
    windowScale,
    isConnected: () => !connection.isClosed(),
    onDisconnect: (handler) => connection.onClose(handler),
    close,
  };
}

export async function connectChromium(target: CdpTarget, options: ConnectOptions): Promise<LaunchedChromium> {
  const signal = connectSignal(options);
  const socket = await openCdpSocket(target, { timeoutMs: options.timeoutMs, signal });
  const { connection } = socket;
  try {
    const version = await raceAbort(() => connection.root.send('Browser.getVersion'), signal, 'browser connection');
    return browserHandle(connection, version, async () => socket.close());
  } catch (cause) {
    socket.close();
    throw connectionFailure(target, cause);
  }
}

function launchFailure(child: ChildProcess, title: string, sandbox: boolean): Promise<never> {
  return new Promise((_, reject) => {
    let tail = '';
    const lines = createInterface({ input: child.stderr! });
    lines.on('line', (line) => {
      tail = `${tail}${line}\n`.slice(-8000);
      if (sandbox && /Chromium sandboxing failed!|No usable sandbox|Running as root without --no-sandbox|Failed to move to new namespace|namespace.*Operation not permitted/i.test(line)) {
        reject(new EngineError(
          'ENGINE_FAILURE',
          'Chromium failed to launch because its sandbox cannot start on this host. Pass web({ chromiumSandbox: false }) to launch without the sandbox.',
          { retryable: false },
        ));
      }
    });
    child.once('error', (cause) => reject(new EngineError('ENGINE_FAILURE', `${title} could not start: ${cause.message}`, { retryable: false, cause })));
    child.once('close', (code, signal) => reject(new EngineError('ENGINE_FAILURE', `${title} exited before it answered (${signal ?? String(code)})\n${tail.trim()}`, { retryable: false })));
  });
}

function listeningEndpoint(child: ChildProcess): Promise<string> {
  return new Promise((resolve) => {
    createInterface({ input: child.stderr! }).on('line', (line) => {
      const endpoint = /DevTools listening on (ws:\/\/\S+)/.exec(line)?.[1];
      if (endpoint !== undefined) resolve(endpoint);
    });
  });
}

interface LaunchCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly transport: 'pipe' | 'socket';
  readonly directory?: string;
  readonly downloadRoot?: string;
  readonly windowScale?: number | undefined;
}

function browsersEnv({ projectRoot }: LaunchOptions): NodeJS.ProcessEnv {
  return projectRoot === undefined ? process.env : projectEnv(projectRoot);
}

async function chromiumCommand(options: LaunchOptions, signal: AbortSignal): Promise<LaunchCommand> {
  const runnable = await raceAbort(() => runnableExecutable('chromium', browsersEnv(options), options.headed), signal, 'Chromium launch');
  if (runnable === undefined) throw new EngineError('ENGINE_FAILURE', 'Chromium is not installed. Run "npx @e2e-dev/web install chromium".', { retryable: false });
  signal.throwIfAborted();
  const profile = await mkdtemp(path.join(os.tmpdir(), 'e2e-chromium-'));
  const windowScale = options.headed || runnable.fullBuild ? options.deviceScaleFactor : undefined;
  return { executable: runnable.executable, args: chromiumArgs(profile, options, runnable.fullBuild, windowScale), transport: 'pipe', directory: profile, windowScale: windowScale ?? (options.headed ? undefined : 1) };
}

async function standaloneCommand(browserName: Exclude<BrowserName, 'chromium'>, options: LaunchOptions, signal: AbortSignal): Promise<LaunchCommand> {
  const runnable = await raceAbort(() => runnableExecutable(browserName, browsersEnv(options), false), signal, `${BROWSER_TITLES[browserName]} launch`);
  if (runnable === undefined) throw new EngineError('ENGINE_FAILURE', `${browserName} is not installed. Run "npx @e2e-dev/web install ${browserName}".`, { retryable: false });
  signal.throwIfAborted();
  const env = { ...process.env };
  delete env['E2E_CDP_DOWNLOAD_DIR'];
  if (process.platform === 'win32') {
    return {
      executable: runnable.executable,
      args: ['--engine', browserName, '--remote-debugging-port=0'],
      env: { ...env, E2E_WORKER_DIR: path.join(path.dirname(runnable.executable), 'build', 'engines') },
      transport: 'socket',
      windowScale: 1,
    };
  }
  if (process.platform === 'linux') delete env['DBUS_SESSION_BUS_ADDRESS'];
  const command: LaunchCommand = { executable: runnable.executable, args: ['--remote-debugging-pipe'], env, transport: 'pipe', windowScale: 1 };
  if (browserName !== 'webkit' || process.platform !== 'linux') return command;
  const files = await mkdtemp('/tmp/e2e-wpe-');
  await chmod(files, 0o700);
  return { ...command, env: { ...env, E2E_WPE_FILES_DIR: files }, directory: files, downloadRoot: files };
}

export async function launchChromium(options: LaunchOptions): Promise<LaunchedChromium> {
  const signal = connectSignal(options);
  const { browserName = 'chromium' } = options;
  const title = BROWSER_TITLES[browserName];
  const problem = launchSupportProblem(browserName, options.headed);
  if (problem !== undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', problem);
  const command = browserName === 'chromium' ? await chromiumCommand(options, signal) : await standaloneCommand(browserName, options, signal);
  let child: ChildProcess | undefined;
  let watchdog: Watchdog | undefined;
  let exited: Promise<void> | undefined;
  let connection: Connection | undefined;
  let closing: Promise<void> | undefined;
  const running = (): boolean => child?.pid !== undefined && child.exitCode === null && child.signalCode === null;
  const cleanup = async (): Promise<void> => {
    if (connection !== undefined && !connection.isClosed()) {
      const { root } = connection;
      const asked = root.send('Browser.close').catch((cause: unknown) => {
        if (connection?.isClosed() !== true) throw cause;
      });
      await withTimeout(asked.then(() => exited), CLOSE_TIMEOUT_MS, () => new Error(`${title} did not exit`)).catch(() => undefined);
    }
    connection?.close();
    if (child?.pid !== undefined && running() && process.platform !== 'win32' && killGroup(child.pid, 'SIGTERM')) {
      await withTimeout(Promise.resolve(exited), TERMINATE_TIMEOUT_MS, () => new Error(`${title} did not exit after SIGTERM`)).catch(() => undefined);
    }
    if (child?.pid !== undefined && running()) {
      const killed = killGroup(child.pid);
      if (!killed && process.platform === 'win32') child.kill('SIGKILL');
    }
    if (exited) await withTimeout(exited, 5_000, () => new Error(`${title} did not exit after SIGKILL`)).catch(() => undefined);
    try {
      if (command.directory !== undefined) await rm(command.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } finally {
      watchdog?.release();
    }
  };
  const close = (): Promise<void> => closing ??= Promise.resolve().then(cleanup);
  try {
    signal.throwIfAborted();
    child = spawn(command.executable, command.args, {
      env: command.env, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe', ...(command.transport === 'pipe' ? ['pipe', 'pipe'] as const : [])], windowsHide: true,
    });
    const pid = child.pid;
    if (pid !== undefined) {
      watchdog = startWatchdog(pid, command.directory);
      exited = new Promise((resolve) => {
        child!.once('exit', () => {
          if (process.platform !== 'win32') killGroup(pid);
          watchdog?.exited();
          resolve();
        });
      });
    }
    const failure = launchFailure(child, title, browserName === 'chromium' && options.chromiumSandbox);
    if (command.transport === 'socket') {
      const socket = listeningEndpoint(child).then((endpoint) => openCdpSocket({ endpoint }, { timeoutMs: options.timeoutMs, signal }));
      ({ connection } = await raceAbort(Promise.race([socket, failure]), signal, `${title} launch`));
    } else {
      connection = new Connection(pipeTransport(child.stdio[4] as Readable, child.stdio[3] as Writable, browserName === 'chromium' ? 'cbor' : 'json'));
    }
    const answer = connection.root.send('Browser.getVersion').catch((cause: unknown) => {
      if (connection?.isClosed()) return failure;
      throw cause;
    });
    const version = await raceAbort(Promise.race([answer, failure]), signal, `${title} launch`);
    const answered = browserOfProduct(version.product);
    if (answered !== browserName) throw new EngineError('ENGINE_FAILURE', `the ${title} launch started ${BROWSER_TITLES[answered]} (${version.product}) instead`, { retryable: false });
    connection.onClose(() => void close().catch(() => undefined));
    return browserHandle(connection, version, close, command.downloadRoot, command.windowScale);
  } catch (cause) {
    connection?.close();
    await close();
    throw cause;
  }
}
