import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RELEASED = 'released';
const EXITED = 'exited';
const TERMINATE_GRACE_MS = 5_000;
const TERMINATE_POLL_MS = 100;

const ENTRY = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './watchdog.ts' : './watchdog.js', import.meta.url));

export interface Watchdog {
  exited(): void;
  release(): void;
}

export function startWatchdog(pid: number | undefined, directory: string | undefined): Watchdog {
  const child: ChildProcess = spawn(process.execPath, [ENTRY, String(pid ?? 0), ...(directory === undefined ? [] : [directory])], { stdio: ['pipe', 'ignore', 'ignore'], detached: process.platform !== 'win32', windowsHide: true });
  child.on('error', () => undefined);
  child.stdin?.on('error', () => undefined);
  const say = (word: string): void => {
    if (child.stdin?.writable === true) child.stdin.write(`${word}\n`);
  };
  return {
    exited: () => say(EXITED),
    release: () => {
      say(RELEASED);
      child.stdin?.end();
    },
  };
}

type ProcessStart = { readonly state: 'running'; readonly started: string } | { readonly state: 'gone' } | { readonly state: 'unknown' };

function startedAt(pid: number): ProcessStart {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      return started ? { state: 'running', started } : { state: 'unknown' };
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? { state: 'gone' } : { state: 'unknown' };
    }
  }
  const options = { encoding: 'utf8', timeout: 5_000, windowsHide: true } as const;
  const answer = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`], options)
    : spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], options);
  if (answer.error !== undefined || answer.status === null) return { state: 'unknown' };
  const started = answer.status === 0 ? answer.stdout.trim() : '';
  if (started !== '') return { state: 'running', started };
  if (process.platform !== 'win32' && (answer.status === 0 || answer.status === 1)) return { state: 'gone' };
  return { state: 'unknown' };
}

export function killGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL' = 'SIGKILL'): boolean {
  if (process.platform === 'win32') {
    return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5_000 }).status === 0;
  }
  try {
    return process.kill(-pid, signal);
  } catch {
    return false;
  }
}

async function stop(pid: number, started: string): Promise<void> {
  const owned = (now: ProcessStart): boolean => now.state === 'running' && now.started === started;
  let now = startedAt(pid);
  if (owned(now) && process.platform !== 'win32' && killGroup(pid, 'SIGTERM')) {
    const deadline = Date.now() + TERMINATE_GRACE_MS;
    while (owned(now) && Date.now() < deadline) {
      await delay(TERMINATE_POLL_MS);
      const next = startedAt(pid);
      if (next.state !== 'unknown') now = next;
    }
  }
  if (owned(now) || (process.platform !== 'win32' && now.state === 'gone')) killGroup(pid);
}

function watch(pid: number, directory: string | undefined): void {
  const initial = pid === 0 ? undefined : startedAt(pid);
  const browserStarted = initial?.state === 'running' ? initial.started : undefined;
  let released = false;
  let exited = false;
  let heard = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    heard += chunk;
    const lines = heard.split('\n');
    heard = lines.pop() ?? '';
    for (const line of lines) {
      if (line === RELEASED) released = true;
      if (line === EXITED) exited = true;
    }
  });
  let done = false;
  const finish = async (): Promise<void> => {
    if (done) return;
    done = true;
    if (!released) {
      if (!exited && browserStarted !== undefined) await stop(pid, browserStarted);
      if (directory !== undefined) rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    process.exit(0);
  };
  process.stdin.once('end', () => void finish());
  process.stdin.once('error', () => void finish());
  process.stdin.resume();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pid = Number(process.argv[2]);
  const directory = process.argv[3];
  if (!Number.isInteger(pid) || pid < 0 || directory === '') process.exit(2);
  watch(pid, directory);
}
