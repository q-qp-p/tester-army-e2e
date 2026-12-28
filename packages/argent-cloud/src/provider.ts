import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, constants, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DeviceProvider, DeviceRequest } from '@e2e-dev/mobile';
import { installLeasedApp } from '@e2e-dev/mobile/lease';
import { ConfigurationError, rejectUnknownKeys } from 'e2e/engine';
import { type Adb, connect, disconnect, findAdb, reversePort, startServer, touch } from './android.ts';
import { acquire, acquireEmulator, argentCloud, type CloudSession, logout, pickSimulator, reverse, simulators, stopSession } from './cloud.ts';
import { agentDevice, startDaemon, stopDaemon } from './daemon.ts';
import { holdLock } from './lock.ts';
import { identify, shimRunning, UNRELEASED } from './teardown.ts';
import { binaryPath } from 'argent-cloud';

const CLIENT = `e2e-argent/${(createRequire(import.meta.url)('../package.json') as { version: string }).version}`;

const exec = promisify(execFile);

export interface ArgentOptions {
  /**
   * Device to lease. On iOS, a simulator name such as `'iPhone 17 Pro'`; defaults to a booted iPhone, else the first iPhone on the newest iOS.
   * On Android, a preset id from `argent-cloud configs` such as `'pixel_tablet'`; defaults to Argent Cloud's default phone.
   */
  readonly device?: string;
  /** Android API level to lease, such as `36`. Android only. Defaults to Argent Cloud's default level for the device. */
  readonly apiLevel?: number;
  /** Seconds to wait for a free machine or emulator. Defaults to 600. */
  readonly acquireTimeout?: number;
  /** Local ports the device reaches on this machine, such as a Metro dev server's `8081`. */
  readonly reversePorts?: readonly number[];
  /** Path to an `argent-cloud` executable. Defaults to `ARGENT_CLOUD_BIN` in the run environment, then the one installed with this package. */
  readonly argentCloud?: string;
}

interface Held {
  readonly dir: string;
  readonly cache: string;
  readonly stateDir: string;
  readonly session: CloudSession;
  readonly daemonEnv: NodeJS.ProcessEnv;
  keepalive?: NodeJS.Timeout;
  keepaliveCall?: Promise<void> | undefined;
  readonly keepaliveAbort: AbortController;
  adb?: Adb & { readonly serial: string };
  daemonStarted?: boolean;
  loggedIn?: boolean;
}

const SHIMS = fileURLToPath(new URL('../shims/', import.meta.url));

let lastEmulator: Promise<unknown> = Promise.resolve();

/**
 * One Argent Cloud device per worker slot, driven by a local agent-device
 * daemon. On iOS, its `xcrun simctl` and runner launch go to the cloud through
 * `argent-cloud`, the same way Argent Cloud runs Maestro. On Android, it
 * reaches the emulator through the local adb.
 */
export function argent(options: ArgentOptions = {}): DeviceProvider {
  rejectUnknownKeys('argent()', options, ['device', 'apiLevel', 'acquireTimeout', 'reversePorts', 'argentCloud']);
  if (options.device !== undefined && !(typeof options.device === 'string' && options.device.trim() !== '')) {
    throw new ConfigurationError('INVALID_CONFIG', `argent(): device must be a simulator name, such as 'iPhone 17 Pro', or an Android preset id, such as 'pixel_10', not ${JSON.stringify(options.device)}`);
  }
  if (options.apiLevel !== undefined && !(Number.isInteger(options.apiLevel) && options.apiLevel > 0)) {
    throw new ConfigurationError('INVALID_CONFIG', `argent(): apiLevel must be an Android API level, such as 36, not ${String(options.apiLevel)}`);
  }
  if (options.argentCloud !== undefined && !(typeof options.argentCloud === 'string' && options.argentCloud.trim() !== '')) {
    throw new ConfigurationError('INVALID_CONFIG', `argent(): argentCloud must be the path to an argent-cloud executable, not ${JSON.stringify(options.argentCloud)}`);
  }
  if (options.acquireTimeout !== undefined && !(Number.isInteger(options.acquireTimeout) && options.acquireTimeout > 0)) {
    throw new ConfigurationError('INVALID_CONFIG', `argent(): acquireTimeout must be a positive whole number of seconds, not ${String(options.acquireTimeout)}`);
  }
  if (options.reversePorts !== undefined && !(Array.isArray(options.reversePorts) && options.reversePorts.every((port) => Number.isInteger(port) && port > 0 && port < 65_536))) {
    throw new ConfigurationError('INVALID_CONFIG', `argent(): reversePorts must be an array of port numbers, not ${JSON.stringify(options.reversePorts)}`);
  }
  const held = new Map<string, Held>();

  async function release(id: string, resource: Held, signal: AbortSignal, log: (line: string) => void, failed = false): Promise<void> {
    clearInterval(resource.keepalive);
    resource.keepaliveAbort.abort();
    await resource.keepaliveCall;
    const errors: unknown[] = [];
    if (resource.daemonStarted) await stopDaemon(resource.stateDir, resource.daemonEnv, signal).catch((error: unknown) => errors.push(error));
    for (const deadline = Date.now() + 10_000; Date.now() < deadline && !signal.aborted && await shimRunning(resource.dir);) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (resource.adb) await disconnect(resource.adb, resource.adb.serial);
    await writeFile(path.join(resource.dir, 'released'), '').catch(() => {});
    const loggedOut = !resource.loggedIn || await logout(resource.session, AbortSignal.timeout(70_000)).then(() => true, (error: unknown) => { errors.push(error); return false; });
    await stopSession(resource.session).catch((error: unknown) => errors.push(error));
    if (failed || errors.length > 0) await keepLogs(id, resource.dir, resource.cache, log);
    if (loggedOut) await rm(resource.dir, { recursive: true, force: true });
    else await writeFile(path.join(resource.dir, UNRELEASED), '').catch(() => {});
    held.delete(id);
    if (errors.length > 0) throw new AggregateError(errors, `Could not fully release Argent Cloud session ${id}: ${errors.map(messageOf).join('; ')}`);
  }

  return {
    name: 'Argent Cloud',
    async acquire(request) {
      const android = request.platform === 'android';
      if (!android && options.apiLevel !== undefined) throw new ConfigurationError('INVALID_CONFIG', 'argent(): apiLevel is for Android targets; pick an iOS simulator by name with device');
      const apiKey = request.env['ARGENT_CLOUD_API_KEY']?.trim();
      if (!apiKey) throw new ConfigurationError('INVALID_CONFIG', 'argent() requires ARGENT_CLOUD_API_KEY in the run environment');
      const installed = agentDevice().version;
      if (installed !== request.agentDeviceVersion) throw new ConfigurationError('INVALID_CONFIG', `@e2e-dev/argent-cloud uses agent-device ${installed}, but @e2e-dev/mobile uses ${request.agentDeviceVersion}. Install matching versions.`);
      if (request.appPath !== undefined && !await stat(request.appPath).then(() => true, () => false)) {
        throw new ConfigurationError('INVALID_CONFIG', `argent(): the app at appPath ${request.appPath} does not exist; build it first`);
      }
      const adbBin = android ? await findAdb(request.env) : undefined;
      if (android && adbBin === undefined) {
        throw new ConfigurationError('INVALID_CONFIG', 'argent() reaches Android emulators through adb, which it cannot find. Install the Android SDK Platform-Tools, then put adb on PATH or set ANDROID_HOME');
      }
      const developerDir = request.env['DEVELOPER_DIR']?.trim();
      if (!android && developerDir && !await xcodeReadable(developerDir)) {
        throw new ConfigurationError('INVALID_CONFIG', `argent(): DEVELOPER_DIR is ${developerDir}, where agent-device finds no Xcode version files. Unset it: without an Xcode the provider uses a stand-in`);
      }
      const hostPath = request.env['PATH'] ?? '';
      const cache = cacheDir(request.env);
      await mkdir(cache, { recursive: true, mode: 0o700 });
      await chmod(cache, 0o700);
      const standIn = !android && (process.platform !== 'darwin' || !await xcodeReadable(developerDir));
      const exposed = standIn ? await openAncestor(path.dirname(cache)) : undefined;
      if (exposed !== undefined) {
        throw new ConfigurationError('INVALID_CONFIG', `argent() keeps a stand-in Xcode in ${cache}, but ${exposed} above it can be changed by other users, so agent-device would refuse it. Make ${exposed} writable only by you${process.platform === 'darwin' ? '' : ', or set XDG_CACHE_HOME to a directory only you can change'}`);
      }
      const configured = options.argentCloud ?? request.env['ARGENT_CLOUD_BIN']?.trim();
      const bin = configured ? path.resolve(request.projectRoot, configured) : packagedClient();
      if (!await stat(bin).then((found) => found.isFile(), () => false) || !await access(bin, constants.X_OK).then(() => true, () => false)) {
        throw new ConfigurationError('INVALID_CONFIG', `argent() cannot run argent-cloud: ${bin} is not an executable${configured?.includes('/') === false ? ' (a bare name is a file in the project root; PATH is not searched)' : ''}. Fix ARGENT_CLOUD_BIN or the argentCloud option, or unset both to use the client installed with @e2e-dev/argent-cloud`);
      }
      const runnerApp = android ? undefined : await sharedRunner(installed, cache, request.signal);
      request.signal.throwIfAborted();

      const logs = await logsDir(cache);
      const dir = await mkdtemp(path.join(tmpdir(), 'e2e-argent-'));
      const name = `e2e-${createHash('sha256').update(dir).digest('hex').slice(0, 12)}`;
      const clientLink = path.join(dir, 'argent-cloud');
      await symlink(bin, clientLink);
      const session: CloudSession = {
        bin: clientLink,
        env: {
          ...definedEnv(request.env),
          ARGENT_CLOUD_SESSION: name,
          ARGENT_CLOUD_API_KEY: apiKey,
          ARGENT_CLOUD_CLIENT: CLIENT,
        },
      };
      const binDir = path.join(dir, 'bin');
      const clientShims = path.join(dir, 'argent-cloud-shims');
      const resource: Held = {
        dir,
        cache,
        stateDir: path.join(dir, 'state'),
        session,
        keepaliveAbort: new AbortController(),
        daemonEnv: {
          ...withoutAgentDeviceSettings(session.env),
          AGENT_DEVICE_HOME: path.join(dir, 'home'),
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          ...(adbBin !== undefined ? { PATH: `${path.dirname(adbBin)}:${hostPath}` } : {
            PATH: `${binDir}:${hostPath}`,
            ARGENT_HOST_PATH: hostPath,
            ARGENT_CLOUD_SHIMS: clientShims,
            ARGENT_CLOUD_BIN: clientLink,
            ARGENT_LEASE_DIR: dir,
            ARGENT_SHIM_LOG: path.join(dir, 'shims.log'),
            AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH: path.join(dir, 'derived'),
            AGENT_DEVICE_IOS_RUNNER_LEASE_DIR: path.join(dir, 'runner-leases'),
            NODE_OPTIONS: [session.env['NODE_OPTIONS'], `--require ${JSON.stringify(path.join(SHIMS, 'agent-device-host.cjs'))}`].filter(Boolean).join(' '),
          }),
        },
      };
      held.set(name, resource);
      try {
        const ownerStart = (await identify(process.pid))?.start;
        await startWatchdog({ ...session.env, NODE_OPTIONS: undefined, ARGENT_LEASE_DIR: dir, ARGENT_LEASE_OWNER: String(process.pid), ARGENT_LEASE_OWNER_START: ownerStart, ARGENT_SHIM_LOG: path.join(logs, `${name}.watchdog.log`) });
        await argentCloud(session, ['login'], request.signal);
        resource.loggedIn = true;
        const stayAwake = (beat: (signal: AbortSignal) => Promise<unknown>) => {
          resource.keepalive = setInterval(() => {
            resource.keepaliveCall ??= beat(resource.keepaliveAbort.signal)
              .then(() => {}, (error: unknown) => { if (!resource.keepaliveAbort.signal.aborted) request.log(`${name}: keepalive failed: ${messageOf(error)}`); })
              .finally(() => { resource.keepaliveCall = undefined; });
          }, 60_000);
          resource.keepalive.unref();
        };
        if (adbBin !== undefined) {
          const tool: Adb = { bin: adbBin, env: definedEnv(request.env) };
          const emulator = lastEmulator.then(async () => {
            await startServer(tool, request.signal);
            return acquireEmulator(session, options, options.acquireTimeout ?? 600, request.signal);
          });
          lastEmulator = emulator.catch(() => {});
          const { serial, label } = await emulator;
          request.log(`${name}: acquired ${label} (${serial})`);
          resource.adb = { ...tool, serial };
          await connect(tool, serial, request.signal);
          stayAwake((signal) => touch(tool, serial, signal));
          for (const port of options.reversePorts ?? []) await reversePort(tool, serial, port, request.signal);
          resource.daemonStarted = true;
          await startDaemon({ stateDir: resource.stateDir, platform: 'android', deviceId: serial }, resource.daemonEnv, request.signal);
          const lease = await installLeasedApp(request, { id: name, client: { stateDir: resource.stateDir }, deviceId: serial });
          if (lease.installedApp !== undefined) request.log(`${name}: installed ${lease.installedApp}`);
          return lease;
        }
        const machine = await acquire(session, options.acquireTimeout ?? 600, request.signal);
        request.log(`${name}: acquired ${machine}`);
        stayAwake((signal) => argentCloud(session, ['keepalive'], signal));

        const simulator = pickSimulator(await simulators(session, request.signal), options.device);
        if (!simulator) throw new ConfigurationError('INVALID_CONFIG', options.device === undefined ? `Argent Cloud machine ${machine} has no iPhone simulator` : `Argent Cloud machine ${machine} has no simulator named "${options.device}"`);
        if (simulator.state !== 'Booted') request.log(`${name}: booting ${simulator.name}`);
        await argentCloud(session, ['simctl', 'bootstatus', simulator.udid, '-b'], request.signal, 300_000);

        await mkdir(binDir, { recursive: true });
        for (const shim of ['xcodebuild', 'xcrun', 'plutil']) {
          await copyFile(path.join(SHIMS, shim), path.join(binDir, shim));
          await chmod(path.join(binDir, shim), 0o755);
        }
        await copyFile(path.join(SHIMS, 'xctestconfiguration.plist'), path.join(binDir, 'xctestconfiguration.plist'));
        await symlink(process.execPath, path.join(binDir, 'node'));
        await argentCloud(session, ['install-shims', '--dir', clientShims, '--shell', 'posix'], request.signal);
        resource.daemonEnv['ARGENT_RUNNER_APP'] = runnerApp!;
        if (standIn) resource.daemonEnv['DEVELOPER_DIR'] = await standInXcode(cache);
        for (const port of options.reversePorts ?? []) await reverse(session, simulator.udid, port, request.signal);

        resource.daemonStarted = true;
        await startDaemon({ stateDir: resource.stateDir, platform: 'ios', deviceId: simulator.udid }, resource.daemonEnv, request.signal);
        request.log(`${name}: ${simulator.name} (${simulator.udid})`);
        const lease = { id: name, client: { stateDir: resource.stateDir }, deviceId: simulator.udid };
        if (request.appPath === undefined) return lease;
        await argentCloud(session, ['simctl', 'install', simulator.udid, request.appPath], request.signal, 600_000);
        const installedApp = await bundleId(request.appPath, resource.daemonEnv, request.signal).catch((error: unknown) => {
          if (request.app === undefined) throw error;
          return request.app;
        });
        request.log(`${name}: installed ${installedApp}`);
        return { ...lease, installedApp };
      } catch (cause) {
        try {
          await release(name, resource, AbortSignal.timeout(60_000), request.log, true);
        } catch (cleanup) {
          throw new AggregateError([cause, cleanup], `Argent Cloud lease failed: ${messageOf(cause)}; cleanup also failed: ${messageOf(cleanup)}`, { cause: cleanup });
        }
        throw cause;
      }
    },
    async release(lease, context) {
      const resource = held.get(lease.id);
      if (resource) await release(lease.id, resource, context.signal, context.log);
    },
  };
}

async function keepLogs(id: string, dir: string, cache: string, log: (line: string) => void): Promise<void> {
  const logs = await logsDir(cache);
  const kept = path.join(logs, id);
  let copied = false;
  for (const entry of ['home', 'state', 'shims.log']) {
    copied = await cp(path.join(dir, entry), path.join(kept, entry), { recursive: true }).then(() => true, () => false) || copied;
  }
  if (!copied) return;
  log(`${id}: diagnostic logs in ${kept}`);
  const entries = await Promise.all((await readdir(logs)).filter((entry) => entry.startsWith('e2e-')).map(async (entry) => ({ entry, mtime: (await stat(path.join(logs, entry)).catch(() => undefined))?.mtimeMs ?? 0 })));
  for (const { entry } of entries.toSorted((a, b) => b.mtime - a.mtime).slice(KEPT_LOGS)) {
    await rm(path.join(logs, entry), { recursive: true, force: true });
  }
}

const KEPT_LOGS = 20;

async function logsDir(cache: string): Promise<string> {
  const logs = path.join(cache, 'logs');
  await mkdir(logs, { recursive: true, mode: 0o700 });
  const found = await lstat(logs);
  if (!found.isDirectory() || found.uid !== process.getuid?.()) throw new Error(`argent(): ${logs} is not a directory of this user; remove it`);
  await chmod(logs, 0o700);
  return logs;
}

async function openAncestor(dir: string): Promise<string | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  for (let current = dir; ; current = path.dirname(current)) {
    const found = await stat(current).catch(() => undefined);
    if (found !== undefined) {
      const sticky = (found.mode & 0o1000) !== 0;
      if (found.uid !== 0 && found.uid !== uid) return current;
      if (!sticky && (found.mode & 0o002) !== 0) return current;
      if (!sticky && (found.mode & 0o020) !== 0 && (found.uid === 0 || found.uid !== uid)) return current;
    }
    if (path.dirname(current) === current) return undefined;
  }
}

async function startWatchdog(env: NodeJS.ProcessEnv): Promise<void> {
  const entry = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './lease-watchdog.ts' : './lease-watchdog.js', import.meta.url));
  const child = spawn(process.execPath, [entry], { detached: true, stdio: 'ignore', env });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (cause) => reject(new Error(`argent() cannot start the lease watchdog: ${cause.message}`, { cause })));
  });
  child.unref();
}

async function xcodeReadable(developerDir: string | undefined): Promise<boolean> {
  const selected = developerDir?.trim() || await realpath('/var/db/xcode_select_link').catch(() => undefined) || '/Applications/Xcode.app/Contents/Developer';
  const resolved = await realpath(selected).catch(() => selected);
  const bundled = path.join(resolved, 'Contents', 'Developer');
  const developer = await stat(bundled).then(() => bundled, () => resolved);
  const sdk = path.join(developer, 'Platforms', 'iPhoneSimulator.platform', 'Developer', 'SDKs', 'iPhoneSimulator.sdk');
  const files = [path.join(developer, '..', 'version.plist'), path.join(sdk, 'SDKSettings.json'), path.join(sdk, 'System', 'Library', 'CoreServices', 'SystemVersion.plist')];
  return (await Promise.all(files.map((file) => access(file, constants.R_OK).then(() => true, () => false)))).every(Boolean);
}

export const RUNNER_SHA256: Record<string, string> = {
  '0.21.45': '39336d4f824b6b49dc6ab0923bc74be780917e448ab55c89c9de5fdb1350e407',
  '0.22.19': '795fdf4da4b630ba45180d4cf309f80c5b2e199408a79ce37c554ca19fb15f58',
};

const runnerDownloads = new Map<string, Promise<string>>();

async function sharedRunner(version: string, cache: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const key = `${version}\0${cache}`;
  let pending = runnerDownloads.get(key);
  if (pending === undefined) {
    pending = releaseRunner(version, cache).finally(() => runnerDownloads.delete(key));
    runnerDownloads.set(key, pending);
  }
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function releaseRunner(version: string, cache: string): Promise<string> {
  const app = path.join(cache, `runner-${version}`, 'Runner.app');
  if (await stat(path.join(app, 'Info.plist')).then((found) => found.isFile(), () => false)) return app;
  const sha256 = RUNNER_SHA256[version];
  if (sha256 === undefined) throw new Error(`@e2e-dev/argent-cloud pins no runner sha256 for agent-device ${version}; add it to RUNNER_SHA256 in packages/argent-cloud/src/provider.ts`);
  const url = `https://github.com/callstack/agent-device/releases/download/v${version}/agent-device-ios-runner-${version}.app.tar.gz`;
  const archive = Buffer.from(await (await download(url, cache)).arrayBuffer());
  if (createHash('sha256').update(archive).digest('hex') !== sha256) throw new Error(`${url} does not match the runner sha256 pinned for agent-device ${version}`);
  await mkdir(cache, { recursive: true });
  const staging = await mkdtemp(path.join(cache, `.runner-${version}-`));
  try {
    await writeFile(path.join(staging, 'runner.tar.gz'), archive);
    await exec('tar', ['-xzf', 'runner.tar.gz'], { cwd: staging, timeout: 120_000 });
    const extracted = (await readdir(staging, { recursive: true })).find((entry) => path.basename(entry) === `agent-device-ios-runner-${version}.app`);
    if (extracted === undefined) throw new Error(`agent-device ${version} runner archive holds no agent-device-ios-runner-${version}.app`);
    await mkdir(path.dirname(app), { recursive: true });
    const unlock = await holdLock(`${path.dirname(app)}.lock`);
    try {
      if (!await stat(path.join(app, 'Info.plist')).then((found) => found.isFile(), () => false)) {
        await rm(app, { recursive: true, force: true });
        await rename(path.join(staging, extracted), app);
      }
    } finally {
      unlock();
    }
    return app;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function packagedClient(): string {
  try {
    return binaryPath();
  } catch (cause) {
    throw new ConfigurationError('INVALID_CONFIG', `argent() has no Argent Cloud client: ${messageOf(cause)}`);
  }
}

async function standInXcode(cache: string): Promise<string> {
  const developer = path.join(cache, `xcode-${STAND_IN_XCODE.version}`, 'Xcode.app', 'Contents', 'Developer');
  const sdk = path.join(developer, 'Platforms', 'iPhoneSimulator.platform', 'Developer', 'SDKs', 'iPhoneSimulator.sdk');
  const plist = (entries: Record<string, string>) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${Object.entries(entries).map(([key, value]) => `\t<key>${key}</key>\n\t<string>${value}</string>\n`).join('')}</dict>\n</plist>\n`;
  const put = async (file: string, text: string) => {
    if (await readFile(file, 'utf8').catch(() => '') === text) return;
    const temp = `${file}.${process.pid}-${Math.random().toString(36).slice(2)}`;
    await writeFile(temp, text);
    await rename(temp, file);
  };
  await mkdir(path.join(sdk, 'System', 'Library', 'CoreServices'), { recursive: true, mode: 0o755 });
  await put(path.join(developer, '..', 'version.plist'), plist({ CFBundleShortVersionString: STAND_IN_XCODE.version, ProductBuildVersion: STAND_IN_XCODE.build }));
  await put(path.join(sdk, 'SDKSettings.json'), JSON.stringify({ Version: STAND_IN_XCODE.sdkVersion }));
  await put(path.join(sdk, 'System', 'Library', 'CoreServices', 'SystemVersion.plist'), plist({ ProductBuildVersion: STAND_IN_XCODE.sdkBuild }));
  return developer;
}

const STAND_IN_XCODE = { version: '27.2', build: '27B52', sdkVersion: '27.2', sdkBuild: '24B8118' };

async function download(url: string, cache: string): Promise<Response> {
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) }).catch((cause: unknown) => {
    throw unreachable(url, cache, cause);
  });
  if (!response.ok) throw unreachable(url, cache, new Error(`it answered ${response.status}`));
  return response;
}

function unreachable(url: string, cache: string, cause: unknown): Error {
  return new Error(
    `argent() could not download ${url}: ${messageOf(cause)}. A machine's first run downloads agent-device's iOS runner, which agent-device publishes only on github.com. ` +
      `Allow github.com and release-assets.githubusercontent.com, or copy ${path.join(cache, 'runner-*')} from a machine that has run the tests: https://e2e.com/docs/integrations/argent#troubleshooting`,
    { cause },
  );
}

async function bundleId(app: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  const { stdout } = await exec('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(app, 'Info.plist')], { env, signal, timeout: 30_000 });
  const id = stdout.trim();
  if (id === '') throw new Error(`${app} has no CFBundleIdentifier`);
  return id;
}

function cacheDir(env: DeviceRequest['env']): string {
  const home = env['HOME'] || homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Caches', 'e2e-argent');
  return path.join(env['XDG_CACHE_HOME'] || path.join(home, '.cache'), 'e2e-argent');
}

function definedEnv(env: DeviceRequest['env']): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function withoutAgentDeviceSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key === 'AGENT_DEVICE_DAEMON_POLICY' || !key.startsWith('AGENT_DEVICE_')));
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
