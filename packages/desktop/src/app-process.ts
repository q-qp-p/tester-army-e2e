import { randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EngineError, OperationQueue, type EngineCall } from '@e2e-dev/core/engine';
import { abortError, call, DriverFailure, translate, type DesktopDriver, type Envelope, type Launched, type LaunchOptions, type RunningCopy } from './driver.ts';
import { abandon, alive, APP_FILE, killed, OWNER_FILE, STATE_PREFIX } from './launch-ownership.ts';
import { handOffClause, secondCopyClause } from './launch-report.ts';
import { LAUNCH_READY_MS } from './launch-wait.ts';

const PENDING_SETTLE_MS = 3_000;

const EXIT_WAIT_MS = 500;

const LATE_APP_MS = 2_000;

const LATE_APP_POLL_MS = 100;

const FRESH_STATE_ARGUMENTS = ['-ApplePersistenceIgnoreState', 'YES'];

export const NOT_SENT = new Error('the operation ran out of budget before anything was sent');

export type LaunchTarget = { readonly path: string; readonly label: string } | { readonly bundleId: string; readonly label: string };

interface PendingLaunch {
  readonly target: string;
  readonly token: string;
  readonly settled: Promise<Launched | 'not_started' | undefined>;
}

interface LaunchRecord {
  readonly token: string;
  readonly pid?: number;
  readonly started?: number;
}

interface LaunchSpec {
  readonly arguments: readonly string[];
  readonly macos: boolean;
  readonly environment: Readonly<Record<string, string>>;
  readonly activate: boolean;
}

interface AppProcessHost {
  driver(): DesktopDriver | undefined;
  requireDriver(): DesktopDriver;
  onGone(): void;
}

export class AppProcess {
  appName: string | undefined;
  pid: number | undefined;
  home: string | undefined;
  private started: number | undefined;
  attached = false;
  private token: string | undefined;
  private pending: PendingLaunch | undefined;
  readonly lifecycle = new OperationQueue();

  constructor(private readonly host: AppProcessHost) {}

  clearLaunch(): void {
    this.appName = undefined;
    this.pid = undefined;
    this.started = undefined;
    this.token = undefined;
    this.pending = undefined;
    this.attached = false;
  }

  async open(driver: DesktopDriver): Promise<void> {
    this.home = await mkdtemp(path.join(tmpdir(), STATE_PREFIX));
    const started = driver.processStarted(process.pid);
    await writeFile(path.join(this.home, OWNER_FILE), started === null ? String(process.pid) : `${process.pid}\n${started}`);
  }

  async close(quit: boolean): Promise<void> {
    const leftRunning = !quit && (this.pid !== undefined || this.token !== undefined || this.pending !== undefined);
    if (this.home !== undefined) await (leftRunning ? abandon(this.home) : rm(this.home, { recursive: true, force: true })).catch(() => undefined);
    this.home = undefined;
  }

  async launch(target: LaunchTarget, spec: LaunchSpec, operation: EngineCall): Promise<Launched> {
    const driver = this.host.requireDriver();
    await this.quitNow(operation.signal, operation.timeoutMs, false);
    if (operation.timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', `launch ${target.label}: the operation's budget ran out before it was sent`, { retryable: false, cause: NOT_SENT });
    const token = randomUUID();
    await this.writeRecord({ token });
    if (operation.timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', `launch ${target.label}: the operation's budget ran out before it was sent`, { retryable: false, cause: NOT_SENT });
    let started: Promise<Envelope<Launched>> | undefined;
    const inputId = this.host.requireDriver().inputId();
    const start = (): Promise<Envelope<Launched>> =>
      (started = driver.launch({
        ...(('path' in target ? { path: target.path } : { bundleId: target.bundleId }) satisfies Partial<LaunchOptions>),
        arguments: [...(spec.macos ? FRESH_STATE_ARGUMENTS : []), ...spec.arguments],
        environment: spec.environment,
        token,
        activate: spec.activate,
        timeoutMs: operation.timeoutMs,
        claimMs: LAUNCH_READY_MS,
        inputId,
      }));
    let launched: Launched;
    try {
      launched = await call(start, { label: `launch ${target.label}`, input: true, signal: operation.signal, timeoutMs: operation.timeoutMs, onCutOff: () => driver.cancelInput(inputId) });
    } catch (cause) {
      if (started !== undefined && !(cause instanceof DriverFailure && cause.notDelivered)) {
        const settled = started.then((answer: Envelope<Launched>) => {
          if (answer.ok) return answer.data;
          return answer.error.disposition?.delivery === 'not_delivered' ? 'not_started' : undefined;
        }, () => undefined);
        this.pending = { target: target.label, token, settled };
      }
      throw this.launchFailure(cause, target, spec.arguments.length > 0);
    }
    this.appName = launched.app === '' ? target.label : launched.app;
    this.pid = launched.pid;
    this.token = token;
    this.started = launched.started ?? driver.processStarted(launched.pid) ?? undefined;
    await this.writeRecord({ token, pid: launched.pid, ...(this.started === undefined ? {} : { started: this.started }) });
    return launched;
  }

  async attach(target: LaunchTarget, operation: EngineCall): Promise<RunningCopy | undefined> {
    const driver = this.host.requireDriver();
    await this.quitNow(operation.signal, operation.timeoutMs, false);
    if (operation.timeoutMs <= 0) throw new EngineError('OPERATION_TIMEOUT', `look for a running copy of ${target.label}: the operation's budget ran out before it was sent`, { retryable: false, cause: NOT_SENT });
    const copies = await call(() => driver.runningCopies('path' in target ? { path: target.path } : { bundleId: target.bundleId }), {
      label: `look for a running copy of ${target.label}`,
      input: false,
      signal: operation.signal,
      timeoutMs: operation.timeoutMs,
    }).catch((cause: unknown) => {
      if (cause instanceof DriverFailure && cause.code === 'APP_NOT_FOUND') throw this.launchFailure(cause, target, false);
      throw translate(cause, `look for a running copy of ${target.label}`, false);
    });
    if (copies.length === 0) return undefined;
    const candidates = copies.length === 1 ? copies : copies.filter((copy) => copy.active);
    const copy = candidates.length === 1 ? candidates[0] : undefined;
    if (copy === undefined) {
      throw new EngineError(
        'INVALID_STATE',
        `${copies.length} copies of ${target.label} are running (processes ${copies.map((running) => running.pid).join(', ')}), and none is in front, so the session cannot tell which one to attach to; bring one forward or quit the others, then open the app again`,
        { retryable: false },
      );
    }
    this.appName = copy.app === '' ? target.label : copy.app;
    this.pid = copy.pid;
    this.started = copy.started ?? driver.processStarted(copy.pid) ?? undefined;
    this.token = undefined;
    this.attached = true;
    return copy;
  }

  private launchFailure(cause: unknown, target: LaunchTarget, launchArguments: boolean): Error {
    if (cause instanceof DriverFailure && cause.notDelivered) {
      if (cause.code === 'APP_NOT_FOUND') return new EngineError('ENGINE_FAILURE', `${cause.message}; check the engine's app.bundleId or app.appPath`, { retryable: false, cause });
      if (cause.details.kind === 'not_started') return new EngineError('ENGINE_FAILURE', `launch ${target.label}: ${cause.message}${secondCopyClause('; ', cause.runningBefore, launchArguments)}`, { retryable: false, cause });
    }
    if (cause instanceof DriverFailure && cause.details.kind === 'unclaimed') {
      return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${cause.message}, so none can be shown to be its own; the end of the attempt looks for it again${handOffClause('; ', cause.runningBefore)}`, { retryable: false, cause });
    }
    return translate(cause, `launch ${target.label}`, true);
  }

  private async writeRecord(record: LaunchRecord): Promise<void> {
    if (this.home === undefined) return;
    const file = path.join(this.home, APP_FILE);
    await writeFile(`${file}.partial`, JSON.stringify(record));
    await rename(`${file}.partial`, file);
  }

  quit(signal: AbortSignal, timeoutMs: number): Promise<void> {
    return this.lifecycle.run(() => this.quitNow(signal, timeoutMs), signal);
  }

  quitLaunched(signal: AbortSignal, timeoutMs: number, refusal: () => Error, beforeQuit?: () => Promise<(() => void) | void>): Promise<void> {
    return this.lifecycle.run(async () => {
      if (this.attached) throw refusal();
      const finish = await beforeQuit?.();
      try {
        await this.quitNow(signal, timeoutMs);
      } finally {
        finish?.();
      }
    }, signal);
  }

  private async quitNow(signal: AbortSignal, timeoutMs: number, reportMissing = true): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const pending = this.pending;
    if (this.pid === undefined && pending !== undefined) {
      const wait = Math.min(Math.max(timeoutMs - EXIT_WAIT_MS, 0), PENDING_SETTLE_MS);
      const settled = await settleWithin(pending.settled, wait, signal);
      if (signal.aborted) throw abortError(signal, `looking for the process a launch of ${pending.target} started`);
      if (settled === 'not_started') {
        this.pending = undefined;
        if (this.home !== undefined) await rm(path.join(this.home, APP_FILE), { force: true }).catch(() => undefined);
        return;
      }
      const carriers = await this.host.requireDriver().processesCarrying(pending.token);
      if (carriers === null) {
        throw new EngineError('ENGINE_FAILURE', `could not tell whether a launch of ${pending.target} started the app: looking for its token among the processes failed; quitting tries again`, { retryable: false });
      }
      const owned = new Set(carriers);
      if (settled !== 'timeout' && settled !== undefined && !owned.has(settled.pid) && settled.started !== undefined) {
        if (this.host.requireDriver().processStarted(settled.pid) === settled.started) owned.add(settled.pid);
      }
      if (owned.size === 0 && settled !== 'timeout') {
        const whole = Date.now() + LATE_APP_MS;
        for (const pid of await this.lateCarriers(pending.token, Math.min(deadline - EXIT_WAIT_MS, whole), whole, signal, pending.target)) owned.add(pid);
      }
      if (!(await killed([...owned], deadline, signal))) {
        throw new EngineError('ENGINE_FAILURE', `the process a launch of ${pending.target} started did not exit; quitting tries again`, { retryable: false });
      }
      if (owned.size === 0 && settled === 'timeout') {
        throw new EngineError('ENGINE_FAILURE', `could not tell whether a launch of ${pending.target} started the app: it had not finished; quitting tries again`, { retryable: false });
      }
      this.pending = undefined;
      for (const pid of owned) this.host.requireDriver().forgetProcess(pid);
      if (this.home !== undefined) await rm(path.join(this.home, APP_FILE), { force: true }).catch(() => undefined);
      if (owned.size > 0 || !reportMissing) return;
      throw new EngineError('ENGINE_FAILURE', `a launch of ${pending.target} failed, and no process it started was found; if the app is running, quit it by hand`, { retryable: false });
    }
    const { pid, token } = this;
    this.host.onGone();
    if (pid === undefined && token === undefined) return;
    if (this.attached && pid !== undefined) {
      this.host.driver()?.forgetProcess(pid);
      this.drop();
      return;
    }
    const app = pid === undefined ? 'the app' : `the app (process ${pid})`;
    const owned = pid !== undefined && (await this.running(pid)) ? [pid] : [];
    const carriers = token === undefined ? [] : await this.host.requireDriver().processesCarrying(token);
    if (carriers === null) throw new EngineError('ENGINE_FAILURE', `could not tell which processes ${app} started: looking for its launch token failed; quitting tries again`, { retryable: false });
    for (const carrier of carriers) if (!owned.includes(carrier)) owned.push(carrier);
    if (!(await killed(owned, deadline, signal))) throw new EngineError('ENGINE_FAILURE', `${app} or a process it started did not exit`, { retryable: false });
    if (pid !== undefined) this.host.driver()?.forgetProcess(pid);
    this.drop();
    if (this.home !== undefined) await rm(path.join(this.home, APP_FILE), { force: true }).catch(() => undefined);
  }

  private async lateCarriers(token: string, until: number, whole: number, signal: AbortSignal, target: string): Promise<readonly number[]> {
    let failed = false;
    while (Date.now() < until && !signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, LATE_APP_POLL_MS));
      const carriers = await this.host.requireDriver().processesCarrying(token);
      if (carriers === null) failed = true;
      else if (carriers.length > 0) return carriers;
    }
    if (signal.aborted) throw abortError(signal, `looking for the process a launch of ${target} started`);
    if (failed) throw new EngineError('ENGINE_FAILURE', `could not tell whether a launch of ${target} started the app: looking for its token among the processes failed; quitting tries again`, { retryable: false });
    if (until < whole) throw new EngineError('ENGINE_FAILURE', `could not tell whether a launch of ${target} started the app: the quit ran out of time to look for it; quitting tries again`, { retryable: false });
    return [];
  }

  async running(pid: number): Promise<boolean> {
    if (!alive(pid)) return false;
    const driver = this.host.requireDriver();
    if (this.started !== undefined) {
      const now = driver.processStarted(pid);
      if (now !== null) return now === this.started;
      if (!alive(pid)) return false;
    }
    const carriers = this.token === undefined ? null : await driver.processesCarrying(this.token);
    if (carriers === null) throw new EngineError('ENGINE_FAILURE', `could not tell whether process ${pid} is still the app the engine launched; quitting tries again`, { retryable: false });
    return carriers.includes(pid);
  }

  exited(): void {
    const { token } = this;
    this.drop();
    this.token = token;
  }

  drop(): void {
    this.pid = undefined;
    this.started = undefined;
    this.token = undefined;
    this.attached = false;
  }
}

async function settleWithin<T>(promise: Promise<T>, ms: number, signal: AbortSignal): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const limit = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(ms, 0));
    onAbort = () => resolve('timeout');
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}
