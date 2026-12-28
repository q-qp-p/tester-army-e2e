import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import type { DesktopDriver, DriverError, Envelope, Launched, PointerTarget, Pressed, RawMenuItem, RawMenuLevelItem, RawWindow, Reopened, RunningCopy } from '../../src/driver.ts';
import type { RawSnapshot } from '../../src/nodes.ts';

export interface Answer {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: DriverError;
  readonly sleepMs?: number;
  readonly until?: Promise<unknown>;
  readonly interactive?: Answer;
  readonly writePng?: { readonly width: number; readonly height: number };
}

export type Scripted = Answer | ((fake: FakeDriver, args: readonly unknown[]) => Answer);

type AsyncMethod = 'launch' | 'runningCopies' | 'reopen' | 'listWindows' | 'snapshot' | 'statusItems' | 'act' | 'typeText' | 'press' | 'releaseClipboard' | 'releasePointer' | 'focusWindow' | 'closeWindow' | 'pointer' | 'mouseMove' | 'mouseDown' | 'mouseUp' | 'screenshot';

export type Scenario = Partial<Record<AsyncMethod, readonly Scripted[]>>;

export interface FakeCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

const children: ChildProcess[] = [];

export function killSpawned(): void {
  for (const child of children.splice(0)) child.kill('SIGKILL');
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function standIn({ exits = false }: { exits?: boolean } = {}): number {
  const child = spawn(process.execPath, ['-e', exits ? '' : 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
  children.push(child);
  return child.pid!;
}

const ok = (data: unknown): Answer => ({ ok: true, data });

export class FakeDriver implements DesktopDriver {
  readonly version = '0.0.0-test';
  readonly calls: FakeCall[] = [];
  locked: boolean | null = false;
  lookupFails = false;
  startsUnreadable = false;
  readonly startTimes = new Map<number, number>();
  readonly carriers = new Map<number, string>();
  readonly spawned: number[] = [];
  accessibility = true;
  screenRecording = true;

  constructor(private scenario: Scenario) {}

  rescript(scenario: Scenario): void {
    this.scenario = scenario;
  }

  get pid(): number {
    const pid = this.spawned.at(-1);
    if (pid === undefined) throw new Error('nothing was launched');
    return pid;
  }

  spawn({ token, exits = false }: { token?: string | undefined; exits?: boolean } = {}): number {
    const pid = standIn({ exits });
    this.spawned.push(pid);
    if (token !== undefined) this.carriers.set(pid, token);
    return pid;
  }

  of(method: string): FakeCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  acted(): string[] {
    return this.of('act').map((call) => (call.args[0] as { action: string }).action);
  }

  status() {
    this.calls.push({ method: 'status', args: [] });
    return { accessibility: this.accessibility, screenRecording: this.screenRecording };
  }

  screenLocked(): boolean | null {
    this.calls.push({ method: 'screenLocked', args: [] });
    return this.locked;
  }

  dock: boolean | null = true;

  inDock(_pid: number): boolean | null {
    return this.dock;
  }

  processStarted(pid: number): number | null {
    if (this.startsUnreadable || !alive(pid)) return null;
    return this.startTimes.get(pid) ?? 1_000_000 + pid;
  }

  processesCarrying(token: string): Promise<number[] | null> {
    this.calls.push({ method: 'processesCarrying', args: [token] });
    if (this.lookupFails) return Promise.resolve(null);
    return Promise.resolve([...this.carriers].filter(([pid, carried]) => carried === token && alive(pid)).map(([pid]) => pid));
  }

  forgetProcess(pid: number): void {
    this.calls.push({ method: 'forgetProcess', args: [pid] });
  }

  launch(options: Parameters<DesktopDriver['launch']>[0]): Promise<Envelope<Launched>> {
    return this.answer('launch', [options], spawnApp());
  }

  runningCopies(options: Parameters<DesktopDriver['runningCopies']>[0]): Promise<Envelope<readonly RunningCopy[]>> {
    return this.answer('runningCopies', [options], ok([]));
  }

  reopen(pid: number, started: number | null | undefined, inputId: number | null | undefined, timeoutMs: number): Promise<Envelope<Reopened>> {
    return this.answer('reopen', [pid, started, inputId, timeoutMs], ok({ sent: false, window: true }));
  }

  listWindows(pid: number): Promise<Envelope<readonly RawWindow[]>> {
    return this.answer('listWindows', [pid], (fake) => ok([{ id: 'w-mine', title: 'Spike Form', pid: fake.pid, is_focused: true }]));
  }

  snapshot(options: Parameters<DesktopDriver['snapshot']>[0]): Promise<Envelope<RawSnapshot>> {
    return this.answer('snapshot', [options], snapshotAnswer('macos/appkit-form'));
  }

  statusItems(options: Parameters<DesktopDriver['statusItems']>[0]): Promise<Envelope<RawSnapshot | null>> {
    return this.answer('statusItems', [options], ok(null));
  }

  act(options: Parameters<DesktopDriver['act']>[0]): Promise<Envelope<unknown>> {
    return this.answer('act', [options], ok({}));
  }

  typeText(options: Parameters<DesktopDriver['typeText']>[0]): Promise<Envelope<unknown>> {
    return this.answer('typeText', [options], ok({}));
  }

  private lastInputId = 0;

  inputId(): number {
    return (this.lastInputId += 1);
  }

  cancelInput(inputId: number): void {
    this.calls.push({ method: 'cancelInput', args: [inputId] });
  }

  readonly untypable = new Set<string>();

  checkCombo(combo: string): Promise<Envelope<unknown>> {
    if (this.untypable.has(combo)) return Promise.resolve({ ok: false, error: { code: 'ACTION_NOT_SUPPORTED', message: `${combo}: no key on this layout types it`, disposition: { delivery: 'not_delivered' }, details: {} } } as Envelope<unknown>);
    return Promise.resolve({ ok: true, data: {} });
  }

  press(options: Parameters<DesktopDriver['press']>[0]): Promise<Envelope<Pressed>> {
    return this.answer('press', [options], ok({}));
  }

  releaseClipboard(holder: number): Promise<Envelope<{ readonly restored: boolean }>> {
    return this.answer('releaseClipboard', [holder], ok({ restored: false }));
  }

  readonly focusOptions: { readonly inputId: number | undefined; readonly timeoutMs: number | undefined }[] = [];

  focusWindow(pid: number, windowId: string, inputId?: number | null, timeoutMs?: number | null): Promise<Envelope<unknown>> {
    this.focusOptions.push({ inputId: inputId ?? undefined, timeoutMs: timeoutMs ?? undefined });
    return this.answer('focusWindow', [pid, windowId], ok({}));
  }

  closeWindow(pid: number, windowId: string, _inputId?: number | null, _timeoutMs?: number | null): Promise<Envelope<unknown>> {
    return this.answer('closeWindow', [pid, windowId], ok({}));
  }

  readonly pointerOptions: { readonly inputId: number | undefined; readonly timeoutMs: number | undefined; readonly target: PointerTarget | undefined }[] = [];

  pointer(x: number, y: number, kind: string, inputId?: number | null, timeoutMs?: number | null, target?: PointerTarget | null): Promise<Envelope<unknown>> {
    this.pointerOptions.push({ inputId: inputId ?? undefined, timeoutMs: timeoutMs ?? undefined, target: target ?? undefined });
    return this.answer('pointer', [x, y, kind], ok({}));
  }

  mouseMove(options: Parameters<DesktopDriver['mouseMove']>[0]): Promise<Envelope<unknown>> {
    return this.answer('mouseMove', [options], ok({}));
  }

  mouseDown(options: Parameters<DesktopDriver['mouseDown']>[0]): Promise<Envelope<unknown>> {
    return this.answer('mouseDown', [options], ok({}));
  }

  mouseUp(options: Parameters<DesktopDriver['mouseUp']>[0]): Promise<Envelope<unknown>> {
    return this.answer('mouseUp', [options], ok({}));
  }

  releasePointer(holder: number): Promise<Envelope<{ readonly released: number }>> {
    return this.answer('releasePointer', [holder], ok({ released: 0 }));
  }

  menuBar(): Promise<Envelope<readonly RawMenuItem[]>> {
    return Promise.reject(new Error('the desktop engine read the menu bar'));
  }

  menuLevel(): Promise<Envelope<readonly RawMenuLevelItem[]>> {
    return Promise.reject(new Error('the desktop engine read a menu'));
  }

  menuClick(): Promise<Envelope<unknown>> {
    return Promise.reject(new Error('the desktop engine pressed a menu item'));
  }

  screenshot(options: Parameters<DesktopDriver['screenshot']>[0]): Promise<Envelope<{ readonly scale_factor: number }>> {
    return this.answer('screenshot', [options], ok({ scale_factor: 1 }));
  }

  private async answer<T>(method: AsyncMethod, args: readonly unknown[], fallback: Scripted): Promise<Envelope<T>> {
    const index = this.of(method).length;
    this.calls.push({ method, args });
    const list = this.scenario[method] ?? [fallback];
    const scripted = list[Math.min(index, list.length - 1)]!;
    let answer = typeof scripted === 'function' ? scripted(this, args) : scripted;
    if (method === 'snapshot' && (args[0] as { interactive: boolean }).interactive && answer.interactive !== undefined) answer = answer.interactive;
    if (answer.writePng !== undefined) writeFileSync((args[0] as { path: string }).path, blackPng(answer.writePng.width, answer.writePng.height));
    if (answer.sleepMs !== undefined) await new Promise((resolve) => setTimeout(resolve, answer.sleepMs));
    if (answer.until !== undefined) await answer.until;
    return (answer.ok ? { ok: true, data: answer.data } : { ok: false, error: answer.error ?? { code: 'INTERNAL', message: 'failed' } }) as Envelope<T>;
  }
}

export function fakeDriver(scenario: Scenario = {}): FakeDriver {
  return new FakeDriver(scenario);
}

export function spawnApp({ token = true, exits = false, sleepMs, answer, runningBefore = [] }: { token?: boolean; exits?: boolean; sleepMs?: number; answer?: Answer; runningBefore?: readonly number[] } = {}): Scripted {
  return (fake, args) => {
    const pid = fake.spawn({ token: token ? (args[0] as { token: string }).token : undefined, exits });
    const reported = answer ?? { ok: true, data: { app: 'SpikeForm', pid, bundle_id: 'dev.e2e.spike.form', started: fake.processStarted(pid) ?? undefined, running_before: runningBefore } };
    return sleepMs === undefined ? reported : { ...reported, sleepMs };
  };
}

export function runningCopy(...active: readonly boolean[]): Scripted {
  let copies: RunningCopy[] | undefined;
  return (fake) => {
    copies ??= (active.length === 0 ? [true] : active).map((front) => {
      const pid = fake.spawn();
      const started = fake.processStarted(pid);
      return { pid, app: 'SpikeForm', bundle_id: 'dev.e2e.spike.form', ...(started === null ? {} : { started }), active: front };
    });
    return ok(copies);
  };
}

export function slowly(scripted: Scripted, sleepMs: number): Scripted {
  return (fake, args) => ({ ...(typeof scripted === 'function' ? scripted(fake, args) : scripted), sleepMs });
}

export function snapshotAnswer(name: string): Answer {
  return { ok: true, data: JSON.parse(readFileSync(new URL(`../fixtures/snapshots/${name}.json`, import.meta.url), 'utf8')) as unknown };
}

export function failure(code: string, delivery: 'not_delivered' | 'delivered_unverified', message = `${code} from the fake`, details?: Record<string, unknown>): Answer {
  return { ok: false, error: { code, message, disposition: { delivery }, ...(details === undefined ? {} : { details }) } };
}

function blackPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x += 1) row[1 + x * 4 + 3] = 255;
  const rows = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
