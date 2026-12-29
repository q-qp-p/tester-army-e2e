import { existsSync } from 'node:fs';
import path from 'node:path';
import type { LaunchArguments } from '@e2e-dev/core';
import { ConfigurationError, Deadline, EngineError, OperationQueue, TestError, waitDeadline } from '@e2e-dev/core/engine';
import type { MobileAppDeclaration } from './app.ts';
import { answered, appNotInstalled, cancelled, DriverCallError, driverFailure, isAppCrashed, isAppNotInstalled, isAppNotOpen, isUnreadableScreen, message, runCommand, translateError } from './errors.ts';
import { launchArgumentList, launchArgumentsForOpen } from './launch-arguments.ts';
import { assertAppId, linkLabel } from './links.ts';
import type { DevicePermission, LaunchPermissions, MobileOptions } from './options.ts';
import { assertPermission, assertPermissions } from './permissions.ts';
import { boundedCall, invalidState, sleep, unsupported, type InputBudget, type Operation } from './support.ts';
import type { Capture } from './screen.ts';
import type { DriverLink, Run } from './surface-link.ts';
import type { ScreenRest } from './surface-rest.ts';
import type { AppOpenParams, Envelope, ForegroundAppInfo, Permission, PermissionState, RawSnapshot } from './wire.ts';

/** How `app.install()` puts a build on the device. */
export interface InstallAppOptions {
  /**
   * Bundle id or package of the build. `reinstall` removes that app before
   * installing. Defaults to the pinned app.
   */
  readonly app?: string;
  /** Remove the installed app first so the build starts with no data. */
  readonly reinstall?: boolean;
}

/** What an install put on the device. */
export interface InstalledApp {
  /** The bundle id or package to open the app by. */
  readonly app: string;
  readonly bundleId?: string;
}

const UNINSTALLED_BUILD = "the build the engine's `app.appPath` names installed first with `app.install()`";

export interface AppLaunchOptions {
  readonly app?: string;
  readonly restart?: boolean | undefined;
  readonly launchArguments?: LaunchArguments | undefined;
  readonly permissions?: LaunchPermissions | undefined;
}

type Suspicion = 'no' | 'ended' | 'unknown';

type Running = 'yes' | Suspicion;

type StartAppOptions = Pick<AppLaunchOptions, 'launchArguments' | 'permissions'>;

interface AppStart {
  readonly relaunch: boolean;
  readonly arguments: string[];
  readonly presetPermissions: boolean;
}

const LAUNCH_READ_RETRY_MS = 200;

const LAUNCH_READ_RETRY_CAP_MS = 10_000;

const LAUNCH_FRONT_CAP_MS = 2_000;

interface OpenApps {
  readonly launched: Map<string, string>;
  readonly suspects: Map<string, Suspicion>;
  pinnedId: string | undefined;
  session: { readonly id: string | undefined } | undefined;
}

interface AppsHost {
  readonly options: MobileOptions;
  readonly link: DriverLink;
  readonly rest: ScreenRest;
  readonly readInteractive: (operation: Operation, input: InputBudget) => Promise<Capture>;
  readonly screenReplaced: () => void;
}

export class SurfaceApps {
  declared: MobileAppDeclaration = {};
  projectRoot = process.cwd();
  installedApp: string | undefined;
  private open: OpenApps | undefined;
  private identity: string | undefined;
  private launching = false;
  private readonly operations = new OperationQueue();
  private readonly platform: MobileOptions['platform'];
  private readonly link: DriverLink;

  constructor(private readonly host: AppsHost) {
    this.platform = host.options.platform;
    this.link = host.link;
  }

  get pinnedApp(): string | undefined {
    return this.declared.bundleId ?? this.installedApp;
  }

  get isLaunching(): boolean {
    return this.launching;
  }

  openHandle(): void {
    this.open = { launched: new Map(), suspects: new Map(), pinnedId: undefined, session: undefined };
  }

  closeHandle(): void {
    this.open = undefined;
  }

  forgetDevice(): void {
    this.identity = undefined;
    this.installedApp = undefined;
  }

  requireApp(): void {
    if (this.open?.session === undefined) throw invalidState('the app is not open; call app.open() or screen.navigate() first');
  }

  private requireOpen(what: string): OpenApps {
    if (this.open === undefined) throw invalidState(`${what} outside an open handle`);
    return this.open;
  }

  sameHandle(): () => void {
    const { open } = this;
    return () => {
      if (this.open !== open) throw invalidState('the handle has closed');
    };
  }

  noteForeground(raw: RawSnapshot): void {
    this.launching = false;
    this.identity = raw.appBundleId ?? raw.appName ?? this.identity;
  }

  noteStopped(app: string | undefined): void {
    if (app !== undefined) return this.forget(app, true);
    this.launching = false;
    this.host.screenReplaced();
  }

  openApp(app: string, { relaunch }: { readonly relaunch?: boolean }, operation: Operation): Promise<void> {
    return this.lifecycle(operation.signal, async () => {
      const brought = async (): Promise<Running> => {
        const running = await this.isRunning(app, operation);
        return running === 'no' ? 'yes' : running;
      };
      await this.startApp(app, relaunch === true ? 'no' : await brought(), {}, operation);
      await this.ensureReadable(app, { signal: operation.signal, timeoutMs: LAUNCH_READ_RETRY_CAP_MS });
    });
  }

  async lifecycle<T>(signal: AbortSignal, work: () => Promise<T>, beforeOpen = false): Promise<T> {
    if (!beforeOpen) this.requireOpen('app operation');
    const sameHandle = this.sameHandle();
    return this.operations.run(async () => {
      sameHandle();
      return work();
    }, signal);
  }

  private async appCommand<T>(label: string, run: Run<T>, operation: Operation): Promise<T> {
    operation.signal.throwIfAborted();
    const sameHandle = this.sameHandle();
    const driver = this.link.requireDriver();
    const result = await runCommand(label, () => this.link.track(run(driver, boundedCall(operation)).then(answered)), new AbortController().signal, this.link.where);
    sameHandle();
    return result;
  }

  private async findApp(app: string, operation: Operation): Promise<string | undefined> {
    if (app.includes('.')) return app;
    const known = this.open?.launched.get(app);
    if (known !== undefined) return known;
    const apps = await this.link.command('list apps', (driver, call) => driver.listApps(call), operation);
    const name = app.toLowerCase();
    return (apps.find((entry) => entry.bundleId === app || entry.name === app) ?? apps.find((entry) => entry.name?.toLowerCase() === name))?.bundleId;
  }

  private async bundleIdOf(app: string, operation: Operation, action: string): Promise<string> {
    const bundleId = await this.findApp(app, operation);
    if (bundleId !== undefined) return bundleId;
    throw appNotInstalled(new DriverCallError({ code: 'APP_NOT_INSTALLED', message: `${app} is not installed`, delivered: false, retryable: false }), app, this.link.where, action);
  }

  private async isRunning(app: string, operation: Operation): Promise<Running> {
    const id = this.open?.launched.get(app);
    if (id === undefined) return 'no';
    const suspicion = this.open?.suspects.get(id);
    if (suspicion === undefined) return 'yes';
    return (await this.isInFront(id, operation)) === true ? 'yes' : suspicion;
  }

  private async isInFront(id: string, operation: Operation): Promise<boolean | undefined> {
    const front = await this.link.command('foreground app', (driver, call) => driver.foregroundApp(call), operation).catch(() => undefined);
    return front === undefined ? undefined : front?.bundleId === id;
  }

  private async startApp(app: string, running: Running, options: StartAppOptions, operation: Operation): Promise<void> {
    const start = await this.prepareStart(app, running, options, operation);
    await this.link.timed('launch', this.launchApp(app, start, operation)).catch((cause: unknown) => {
      if (!start.relaunch && isAppCrashed(cause)) return this.startApp(app, 'no', options, operation);
      throw cause instanceof EngineError ? this.startFailure(cause, start) : cause;
    });
  }

  private async prepareStart(app: string, running: Running, options: StartAppOptions, operation: Operation): Promise<AppStart> {
    assertAppId(app);
    if (options.permissions !== undefined) assertPermissions('app.open({ permissions })', options.permissions, 'INVALID_ARGUMENT');
    const declared = app === this.pinnedApp ? this.declared : {};
    const launchArguments = launchArgumentsForOpen(this.platform, options.launchArguments) ?? (running === 'yes' ? undefined : declared.launchArguments);
    const permissions = options.permissions ?? (running === 'no' ? declared.permissions : undefined);
    return {
      relaunch: running === 'no',
      arguments: [...launchArgumentList(this.platform, launchArguments)],
      presetPermissions: permissions !== undefined && await this.presetPermissions(app, permissions, operation),
    };
  }

  private startFailure(cause: EngineError, start: AppStart): EngineError {
    if (!start.presetPermissions || this.platform !== 'android') return cause;
    return new EngineError(cause.code, `${cause.message}\nAndroid permission presets ran before launch and may have changed app permissions.`, {
      retryable: cause.retryable,
      cause: cause.cause ?? cause,
    });
  }

  private async launchApp(app: string, { relaunch, arguments: launchArguments }: AppStart, operation: Operation): Promise<void> {
    const bundleId = await this.bundleIdOf(app, operation, 'open');
    const params: AppOpenParams = { bundleId, relaunch, arguments: launchArguments, environment: {} };
    const opened = await this.appCommand(`open ${app}`, (driver, call) => driver.openApp(params, call), operation).catch((error: unknown) => {
      throw appNotInstalled(error, app, this.link.where);
    });
    this.launched(app, opened);
    if (relaunch) this.host.rest.noteRelaunch();
  }

  private async ensureReadable(app: string, operation: Operation): Promise<void> {
    const label = `open ${app}`;
    const sameHandle = this.sameHandle();
    const { signal } = operation;
    let until = waitDeadline(operation.timeoutMs);
    let last: Error | undefined;
    let instead: string | undefined;
    let away: Deadline | undefined;
    while (!until.expired() && away?.expired() !== true) {
      sameHandle();
      if (signal.aborted) throw cancelled(`${label} cancelled`);
      try {
        const read = boundedCall({ signal, timeoutMs: until.remaining() });
        const { raw } = await this.host.readInteractive(read, this.host.rest.inputBudget(label, read));
        instead = await this.inFrontInstead(app, raw, read);
        sameHandle();
        if (instead === undefined) return;
        away ??= new Deadline(LAUNCH_FRONT_CAP_MS);
      } catch (cause) {
        if (signal.aborted) throw cause;
        if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') break;
        if (!isUnreadableScreen(cause) && !isAppNotOpen(cause)) throw cause;
        last = cause as Error;
        instead = away = undefined;
        if (isAppNotOpen(cause)) until = Deadline.min(until, new Deadline(LAUNCH_READ_RETRY_CAP_MS));
      }
      if (Math.min(until.remaining(), away?.remaining() ?? Infinity) <= LAUNCH_READ_RETRY_MS) break;
      await sleep(LAUNCH_READ_RETRY_MS, signal);
    }
    sameHandle();
    if (signal.aborted) throw cancelled(`${label} cancelled`);
    if (instead !== undefined) {
      this.open?.suspects.set(this.launchedId(app), 'unknown');
      throw invalidState(`${label} launched the app, but ${instead} is in front now; the app may have crashed as it started`);
    }
    const detail = last === undefined ? 'could not be read before the timeout' : `stayed unreadable: ${last.message}`;
    throw new EngineError('ENGINE_FAILURE', `${label} launched the app, but its screen ${detail}`, {
      retryable: false,
      ...(last === undefined ? {} : { cause: last }),
    });
  }

  private launchedId(app: string): string {
    return this.open?.launched.get(app) ?? app;
  }

  private async inFrontInstead(app: string, { appBundleId }: RawSnapshot, operation: Operation): Promise<string | undefined> {
    const id = this.launchedId(app);
    if (this.platform !== 'ios' || appBundleId === id) return undefined;
    const front = await this.link.command('foreground app', (driver, call) => driver.foregroundApp(call), operation);
    return front?.bundleId === id ? undefined : (front?.name ?? front?.bundleId ?? 'the home screen');
  }

  private async presetPermissions(app: string, permissions: LaunchPermissions, operation: Operation): Promise<boolean> {
    if (permissions === 'all') {
      await this.permission('all', 'grant', app, operation);
      return true;
    }
    const entries = Object.entries(permissions).filter(
      (entry): entry is [DevicePermission, PermissionState] => entry[1] !== undefined,
    );
    for (const [permission, state] of entries) await this.permission(permission, state, app, operation);
    return entries.length > 0;
  }

  async setPermission(permission: DevicePermission, state: PermissionState, operation: Operation): Promise<void> {
    assertPermission('context.setPermission', permission, state, 'INVALID_ARGUMENT');
    const app = this.appArgument('context.setPermission', undefined);
    const { open } = this;
    const id = open?.launched.get(app);
    const wasInFront = id !== undefined && (await this.isInFront(id, operation)) === true;
    await this.permission(permission, state, app, operation);
    if (wasInFront) open?.suspects.set(id, (await this.isInFront(id, operation)) === false ? 'ended' : 'unknown');
  }

  private async permission(permission: Permission, state: PermissionState, app: string, operation: Operation): Promise<void> {
    const label = `permission ${permission} ${state}`;
    const bundleId = await this.bundleIdOf(app, operation, `${label} for`);
    if (this.open?.suspects.has(bundleId) === false) this.open.suspects.set(bundleId, 'unknown');
    await this.link.command(label, (driver, call) => driver.setPermission({ bundleId, permission, state }, call), operation).catch((error: unknown) => {
      throw appNotInstalled(error, app, this.link.where, `${label} for`);
    });
  }

  private launched(target: string | undefined, { bundleId, name }: ForegroundAppInfo): void {
    const open = this.requireOpen('launch');
    const { launched } = open;
    const known = target === undefined ? undefined : launched.get(target) ?? target;
    const id = bundleId === '' ? known : bundleId;
    open.session = { id };
    if (id !== undefined && target !== undefined) {
      if (target === this.pinnedApp) open.pinnedId = id;
      launched.set(id, id);
      launched.set(target, id);
      if (name !== undefined) launched.set(name, id);
    }
    if (id !== undefined) {
      open.suspects.delete(id);
      this.identity = id;
    }
    this.launching = true;
    this.host.screenReplaced();
    this.host.rest.noteOpened();
  }

  private async mayRun(target: string | undefined, id: string | undefined, operation: Operation): Promise<void> {
    const { open } = this;
    if (open === undefined || target === undefined || id === undefined) return;
    const shows = await this.isInFront(id, operation);
    if (this.open !== open) return;
    if (shows === true) open.session = { id };
    else if (open.session?.id === id) open.session = undefined;
    open.launched.set(id, id);
    open.launched.set(target, id);
    open.suspects.set(id, shows === true ? 'unknown' : 'no');
    this.host.screenReplaced();
  }

  closeApp(operation: Operation): Promise<void> {
    return this.lifecycle(operation.signal, async () => {
      const { pinnedApp: pinned, open } = this;
      const running = pinned !== undefined && open?.launched.has(pinned) === true ? await this.findApp(pinned, operation) : undefined;
      if (running === undefined && open?.session === undefined) return;
      if (running !== undefined) await this.appCommand('app.close', (driver, call) => driver.closeApp(running, call), operation);
      this.forget(running, true);
    });
  }

  openRequestedApp(options: AppLaunchOptions, call: Operation): Promise<void> {
    const operation = boundedCall(call);
    return this.lifecycle(operation.signal, async () => {
      const app = options.app ?? this.pinnedApp;
      if (app === undefined) throw unsupported(`app.open() needs the target's \`app.bundleId\`, or ${UNINSTALLED_BUILD}`);
      const running = options.restart === true ? 'no' : await this.isRunning(app, operation);
      if ((running === 'yes' || running === 'unknown') && hasLaunchOptions(options)) {
        const hint = app === this.pinnedApp ? ' or call app.close() first' : '';
        const problem = running === 'yes' ? 'the app is already running' : 'the app may still be running';
        throw new TestError('INVALID_ARGUMENT', `${problem}; pass { restart: true }${hint}`);
      }
      await this.startApp(app, running, options, operation);
      await this.ensureReadable(app, operation);
    });
  }

  navigate(url: URL, app: string | undefined, call: Operation, input: InputBudget): Promise<void> {
    const operation = boundedCall(call);
    const timeout = new AbortController();
    return this.lifecycle(AbortSignal.any([operation.signal, timeout.signal]), async () => {
      const { open, pinnedApp: pinned } = this;
      const sameHandle = this.sameHandle();
      const target = app ?? pinned;
      if (target === undefined && this.platform === 'ios') {
        throw new TestError(
          'INVALID_ARGUMENT',
          "screen.navigate() needs an app on iOS: pass { app }, or pin one with the engine's app.bundleId or app.appPath; the session observes the app a link is opened into",
        );
      }
      const running = target !== undefined && target === pinned ? await this.isRunning(target, operation) : 'yes';
      let start = target === undefined || running === 'yes' ? undefined : await this.prepareStart(target, running, {}, operation);
      const bundleId = target === undefined ? undefined : await this.bundleIdOf(target, operation, 'open');
      const driver = this.link.requireDriver();
      let pending: Promise<Envelope<ForegroundAppInfo>> | undefined;
      const openLink = (): Promise<ForegroundAppInfo> => {
        const params: AppOpenParams = {
          ...(bundleId === undefined ? {} : { bundleId }),
          url: url.href,
          relaunch: start?.relaunch ?? false,
          arguments: start?.arguments ?? [],
          environment: {},
        };
        return input.send((bounded) => (pending = driver.openApp(params, bounded)));
      };
      const linked = (opened: ForegroundAppInfo): void => {
        this.launched(target, opened);
        if (start?.relaunch === true) this.host.rest.noteRelaunch();
      };
      try {
        const opened = await openLink().catch(async (cause: unknown) => {
          if (target === undefined || start?.relaunch === true || !isAppCrashed(cause)) throw cause;
          start = await this.prepareStart(target, 'no', {}, operation);
          return openLink();
        });
        sameHandle();
        linked(opened);
      } catch (cause) {
        const refused = linkFailure(translateError(cause, 'screen.navigate', this.link.where), url, target, this.link.where);
        const failure = start !== undefined && refused instanceof EngineError ? this.startFailure(refused, start) : refused;
        let delivered = driverFailure(cause)?.delivered;
        if (delivered === undefined && pending !== undefined && failure.code === 'ACTION_MAY_HAVE_COMMITTED') {
          timeout.abort(failure);
          const late = await pending;
          if (late.ok && this.open === open) linked(late.value);
          delivered = late.ok ? undefined : late.error.delivered;
        }
        if (delivered === true && start !== undefined && this.open === open) await this.mayRun(target, bundleId, operation);
        throw failure;
      }
    });
  }

  installApp(appPath: string | undefined, options: InstallAppOptions, operation: Operation): Promise<InstalledApp> {
    return this.lifecycle(operation.signal, () => this.install(appPath, options, operation), true);
  }

  private async install(appPath: string | undefined, options: InstallAppOptions, operation: Operation): Promise<InstalledApp> {
    const build = appPath ?? this.declared.appPath;
    if (build === undefined) throw invalidState("app.install() needs a build: pass a path, or name one with the engine's app.appPath");
    const resolved = path.resolve(this.projectRoot, build);
    if (appPath !== undefined && (appPath.trim() === '' || !existsSync(resolved))) {
      throw new TestError('INVALID_ARGUMENT', `app.install(${JSON.stringify(appPath)}): no build at ${resolved}; the path resolves against the project root`);
    }
    const reinstall = options.reinstall === true;
    const engineBuild = appPath === undefined || (this.declared.appPath !== undefined && resolved === path.resolve(this.projectRoot, this.declared.appPath));
    const app = options.app ?? (engineBuild ? this.declared.bundleId : undefined) ?? (reinstall ? this.pinnedApp : undefined);
    if (reinstall && app === undefined) {
      throw invalidState("reinstall needs an app: pass `app`, or pin one with the engine's app.bundleId or app.appPath");
    }
    const bundleId = app === undefined || app.includes('.') || !reinstall ? app : await this.findApp(app, operation);
    const named = bundleId?.includes('.') === true ? { bundleId } : {};
    const installed = await this.appCommand(`install ${resolved}`, (driver, call) => driver.installApp({ path: resolved, reinstall, ...named }, call), operation);
    if (reinstall) this.forget(app);
    if (reinstall || this.open?.launched.has(installed.bundleId) === true) this.forget(installed.bundleId);
    if (engineBuild) {
      const pinned = this.pinnedApp;
      this.installedApp = installed.bundleId;
      if (this.open !== undefined && this.pinnedApp !== pinned) this.open.pinnedId = undefined;
    }
    return { app: installed.bundleId, bundleId: installed.bundleId };
  }

  forget(app: string | undefined, closed = false): void {
    const { open } = this;
    if (open === undefined) return;
    const { launched } = open;
    const id = app === undefined ? undefined : launched.get(app) ?? app;
    if (closed || id === open.session?.id) open.session = undefined;
    if (id === open.pinnedId) open.pinnedId = undefined;
    this.identity = undefined;
    this.launching = false;
    this.host.screenReplaced();
    for (const [alias, known] of launched) if (known === id) launched.delete(alias);
  }

  uninstallApp(app: string | undefined, operation: Operation): Promise<boolean> {
    return this.lifecycle(operation.signal, async () => {
      const target = this.appArgument('app.uninstall()', app);
      const bundleId = await this.findApp(target, operation);
      const removed = bundleId !== undefined && (await this.appCommand(`uninstall ${target}`, (driver, call) => driver.uninstallApp(bundleId, call), operation));
      this.forget(target);
      if (bundleId !== undefined) this.forget(bundleId);
      if (target === this.installedApp || bundleId === this.installedApp) this.installedApp = undefined;
      return removed;
    });
  }

  async isAppInstalled(app: string | undefined, operation: Operation): Promise<boolean> {
    const target = this.appArgument('app.isInstalled()', app);
    const apps = await this.link.command('list apps', (driver, call) => driver.listApps(call), operation);
    return apps.some(({ bundleId, name }) => bundleId === target || name === target);
  }

  private appArgument(method: string, app: string | undefined): string {
    const target = app ?? this.pinnedApp;
    if (target === undefined) {
      throw invalidState(`${method} needs an app: pass a bundle id or package, pin one with the engine's app.bundleId, or ${UNINSTALLED_BUILD}`);
    }
    return target;
  }

  reset(operation: Operation): Promise<void> {
    return this.lifecycle(operation.signal, async () => {
      const app = this.pinnedApp;
      if (app === undefined) throw unsupported(`context.storage.clear() needs the target's \`app.bundleId\`, or ${UNINSTALLED_BUILD}`);
      const bundleId = await this.bundleIdOf(app, operation, 'clear app state of');
      await this.appCommand('clear app state', (driver, call) => driver.clearAppData(bundleId, call), operation).catch((error: unknown) => {
        throw appNotInstalled(error, app, this.link.where, 'clear app state of');
      });
      this.forget(app, true);
      if (this.platform !== 'ios') return;
      try {
        await this.permission('all', 'reset', bundleId, operation);
      } catch (cause) {
        if (!(cause instanceof EngineError && cause.code === 'UNSUPPORTED_CAPABILITY')) throw cause;
      }
    });
  }

  location(raw: RawSnapshot): string | undefined {
    const foreground = raw.appBundleId ?? raw.appName ?? this.identity;
    const pinned = this.pinnedApp;
    if (foreground === undefined || pinned === undefined) return foreground;
    const canonical = (app: string): string => this.open?.launched.get(app) ?? app;
    const pinnedId = this.open?.pinnedId ?? canonical(pinned);
    const isPinned = raw.appBundleId === undefined ? canonical(foreground) === pinnedId : raw.appBundleId === pinnedId;
    return isPinned ? 'app' : foreground;
  }
}

function hasLaunchOptions({ launchArguments, permissions }: StartAppOptions): boolean {
  return launchArguments !== undefined || permissions !== undefined;
}

function linkFailure(cause: Error, url: URL, target: string | undefined, where: string | undefined): EngineError | ConfigurationError {
  if (target !== undefined && isAppNotInstalled(cause)) {
    return new ConfigurationError('TEST_SETUP_FAILED', message(appNotInstalled(cause, target, where)));
  }
  if (cause instanceof ConfigurationError) return cause;
  if (!(cause instanceof EngineError)) return new EngineError('ENGINE_FAILURE', 'screen.navigate failed to open the link', { retryable: false });
  const label = linkLabel(url.href);
  let text = cause.message.replaceAll(url.href, () => label);
  if (url.username || url.password) text = text.replaceAll(url.href.slice(url.protocol.length + 1), () => label);
  if (url.search) text = text.replaceAll(url.search, '');
  if (url.hash) text = text.replaceAll(url.hash, '');
  return new EngineError(cause.code, text, { retryable: cause.retryable });
}
