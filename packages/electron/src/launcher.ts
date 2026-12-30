import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { Connection, pipeTransport } from '@e2e-dev/dom/cdp';

const STDERR_LINES = 50;

const TASKKILL_MS = 5_000;

const STDERR_DRAIN_MS = 500;

const PS_MS = 5_000;

const PS_BYTES = 64 * 1024 * 1024;

const USER_DATA_DIR = '--user-data-dir=';

const INSPECTOR_LISTENING = /^Debugger listening on (ws:\/\/\S+)/;
const INSPECTOR_NOISE = /^(Debugger listening on |For help, see: https:\/\/nodejs\.org\/|Debugger attached\.|Waiting for the debugger to disconnect)/;
const INSPECTOR_WAITING = /Waiting for the debugger to disconnect/;

export interface LaunchCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export function processArguments(args: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const separator = args.indexOf('--');
  return [
    ...engineArguments(separator === -1 ? args : args.slice(0, separator), platform),
    ...args,
    ...(platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : []),
  ];
}

function engineArguments(args: readonly string[], platform: NodeJS.Platform): string[] {
  return [
    '--inspect=0',
    '--remote-debugging-pipe',
    ...(args.some((argument) => argument.startsWith('--force-color-profile')) ? [] : ['--force-color-profile=srgb']),
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    ...(args.some((argument) => argument.startsWith('--disable-features')) ? [] : ['--disable-features=CalculateNativeWinOcclusion']),
    ...(platform === 'linux' && !args.includes('--no-sandbox') ? ['--no-sandbox'] : []),
  ];
}

const running = new Set<ElectronProcess>();
let exitHookInstalled = false;

function killAtExit(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const launched of running) launched.killNow();
  });
}

export class ElectronProcess {
  readonly browser: Connection;
  readonly exited: Promise<ProcessExit>;
  readonly inspector: Promise<string>;
  spawnError: Error | undefined;
  inspectorSeen = false;
  private exit: ProcessExit | undefined;
  private readonly stderr: { readonly lines: string[]; unfinished: string } = { lines: [], unfinished: '' };
  private readonly child: ChildProcess;
  private readonly userDataSwitch: string | undefined;
  private readonly waitingHandlers: (() => void)[] = [];

  get pid(): number | undefined {
    return this.child.pid;
  }

  constructor(command: LaunchCommand) {
    killAtExit();
    this.userDataSwitch = command.args.find((argument) => argument.startsWith(USER_DATA_DIR));
    this.child = spawn(command.executable, processArguments(command.args), {
      cwd: command.cwd,
      env: command.env,
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    running.add(this);
    this.browser = new Connection(pipeTransport(this.child.stdio[4] as Readable, this.child.stdio[3] as Writable, 'json'));
    this.exited = new Promise((resolve) => {
      const done = (exit: ProcessExit): void => {
        if (this.exit !== undefined) return;
        if (process.platform !== 'win32') this.killGroup();
        this.exit = exit;
        running.delete(this);
        if (process.platform !== 'win32' && this.userDataSwitch !== undefined) killRelaunched(this.userDataSwitch);
        this.browser.close();
        const { stderr } = this.child;
        const finish = (): void => {
          stderr?.destroy();
          resolve(exit);
        };
        if (stderr === null || stderr.readableEnded || stderr.destroyed) return finish();
        stderr.once('close', finish);
        setTimeout(finish, STDERR_DRAIN_MS).unref();
      };
      this.child.once('exit', (code, signal) => done({ code, signal }));
      this.child.once('error', (error) => {
        this.spawnError = error;
        done({ code: null, signal: null });
      });
    });
    this.inspector = new Promise((resolve) => {
      this.child.stderr?.setEncoding('utf8');
      const read = (chunk: string, last: boolean): void => {
        const lines = (this.stderr.unfinished + chunk).split('\n');
        this.stderr.unfinished = last ? '' : (lines.pop() ?? '');
        for (const line of lines) {
          const address = INSPECTOR_LISTENING.exec(line)?.[1];
          if (address !== undefined) {
            this.inspectorSeen = true;
            resolve(address);
          }
          if (INSPECTOR_WAITING.test(line)) for (const handler of this.waitingHandlers) handler();
          if (line.trim() === '' || INSPECTOR_NOISE.test(line)) continue;
          this.stderr.lines.push(line.trim());
          if (this.stderr.lines.length > STDERR_LINES) this.stderr.lines.shift();
        }
      };
      this.child.stderr?.on('data', (chunk: string) => read(chunk, false));
      this.child.stderr?.once('end', () => read('', true));
    });
  }

  get ended(): ProcessExit | undefined {
    return this.exit;
  }

  stderrTail(count: number): string[] {
    const { lines, unfinished } = this.stderr;
    const tail = lines.filter((line, index) => line !== lines[index - 1]).slice(-count);
    return unfinished.trim() === '' ? tail : [...tail, `(unfinished last line of ${unfinished.length} characters not shown)`];
  }

  onWaitingForInspector(handler: () => void): void {
    this.waitingHandlers.push(handler);
  }

  killNow(): void {
    if (this.exit === undefined) this.killGroup();
  }

  private killGroup(): void {
    const { pid } = this.child;
    if (pid === undefined) return;
    try {
      if (process.platform === 'win32') {
        const { status, error } = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: TASKKILL_MS });
        if (error !== undefined || status !== 0) throw error ?? new Error(`taskkill exited with ${status}`);
      } else {
        process.kill(-pid, 'SIGKILL');
      }
    } catch {
      if (this.exit === undefined) this.child.kill('SIGKILL');
    }
  }
}

function killRelaunched(userDataSwitch: string): void {
  const tracked = new Set([...running].map((launched) => launched.pid));
  const { stdout } = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,pgid=,command='], { encoding: 'utf8', timeout: PS_MS, maxBuffer: PS_BYTES });
  for (const line of (stdout ?? '').split('\n')) {
    const [, pid, group, command] = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line) ?? [];
    if (pid === undefined || tracked.has(Number(group)) || !` ${command} `.includes(` ${userDataSwitch} `)) continue;
    try {
      process.kill(Number(pid), 'SIGKILL');
    } catch {}
  }
}
