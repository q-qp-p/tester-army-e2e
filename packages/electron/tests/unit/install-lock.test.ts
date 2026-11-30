import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdInstallLock } from '../../src/install-lock.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, statSync: vi.fn(fs.statSync) };
});
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');

const dirs: string[] = [];
/** A lock path in a fresh directory. */
function tempLock(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-lock-'));
  dirs.push(dir);
  return path.join(dir, '.e2e-install.lock');
}
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(statSync).mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const nsPath = '/proc/self/ns/pid';
/** This host and pid namespace, as a lock names them. */
const host = existsSync(nsPath) ? `${hostname()}/${readlinkSync(nsPath)}` : hostname();
/** What a lock held by `pid` on this host holds. */
const heldBy = (pid: number): string => `${host} ${pid} other`;
/** The pid of a process that has exited. */
const exitedPid = (): number => spawnSync(process.execPath, ['-e', '']).pid;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Sets the file's times `seconds` from now. */
const age = (file: string, seconds: number): void => utimesSync(file, Date.now() / 1000 + seconds, Date.now() / 1000 + seconds);

/** Whether the lock is taken within 300 ms, and how often the wait was announced; `released` settles once it was taken and released. */
async function takesAtOnce(lockPath: string): Promise<{ taken: boolean; waits: number; released: Promise<void> }> {
  const state = { taken: false, waits: 0 };
  const released = holdInstallLock(lockPath, () => state.waits++).then((release) => {
    state.taken = true;
    release();
  });
  await sleep(300);
  return { ...state, released };
}

/** A waiter for the lock on a clock the test moves: `taken()` says whether it holds the lock, `leave()` ends it once it does. */
function waiterOnFakeClock(lockPath: string): { readonly taken: () => boolean; readonly leave: () => Promise<void> } {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let taken = false;
  const held = holdInstallLock(lockPath, () => undefined).then((release) => {
    taken = true;
    return release;
  });
  return { taken: () => taken, leave: async () => (await held)() };
}

describe('holdInstallLock', () => {
  it('names its holder in the lock, and removes it on release', async () => {
    const lock = tempLock();
    let waits = 0;
    const release = await holdInstallLock(lock, () => waits++);
    expect(readFileSync(lock, 'utf8').split(' ').slice(0, 2)).toEqual([host, String(process.pid)]);
    release();
    expect(existsSync(lock)).toBe(false);
    expect(waits).toBe(0);
  });

  const holders: [string, () => string][] = [
    ['a running process', () => heldBy(process.pid)],
    ['another host', () => `elsewhere.example ${exitedPid()} other`],
  ];
  // Windows has no pid 1. Run as root, pid 1 can be signalled, so this checks a running process instead.
  if (process.platform !== 'win32') holders.push(['a process of another user', () => heldBy(1)]);

  it.each(holders)('waits for a fresh lock held by %s, and says so once', async (_holder, content) => {
    const lock = tempLock();
    writeFileSync(lock, content());
    const { taken, waits, released } = await takesAtOnce(lock);
    expect({ taken, waits }).toEqual({ taken: false, waits: 1 });
    rmSync(lock);
    await released;
    expect(existsSync(lock)).toBe(false);
  });

  it('takes over at once a lock whose holder exited', async () => {
    const lock = tempLock();
    writeFileSync(lock, heldBy(exitedPid()));
    expect(await takesAtOnce(lock)).toMatchObject({ taken: true, waits: 0 });
  });

  it('takes over a lock it has watched go untouched for ten seconds, whoever it names', async () => {
    const lock = tempLock();
    // Another host's holder that died, or a pid another program now has.
    writeFileSync(lock, heldBy(process.pid));
    const waiter = waiterOnFakeClock(lock);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(waiter.taken()).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(waiter.taken()).toBe(true);
    await waiter.leave();
  });

  it('waits for a holder that keeps touching its lock, however old the clock says the lock is', async () => {
    const lock = tempLock();
    writeFileSync(lock, heldBy(process.pid));
    // What a waiter reads after the machine slept, or from a host whose clock is behind.
    age(lock, -60);
    const waiter = waiterOnFakeClock(lock);
    for (const seconds of [-50, -40, -30]) {
      await vi.advanceTimersByTimeAsync(9_000);
      age(lock, seconds);
    }
    expect(waiter.taken()).toBe(false);
    rmSync(lock);
    await vi.advanceTimersByTimeAsync(100);
    await waiter.leave();
  });

  it('leaves a lock another process created after the waiter looked', async () => {
    const lock = tempLock();
    writeFileSync(lock, heldBy(exitedPid()));
    // Between this waiter's look at the lock and its takeover turn, another waiter takes the lock over and holds a fresh one.
    vi.mocked(statSync).mockImplementationOnce(((target: string) => {
      const stats = realFs.statSync(target);
      realFs.rmSync(lock);
      realFs.writeFileSync(lock, heldBy(process.pid));
      return stats;
    }) as typeof statSync);
    const { taken, released } = await takesAtOnce(lock);
    expect(taken).toBe(false);
    expect(readFileSync(lock, 'utf8')).toBe(heldBy(process.pid));
    rmSync(lock);
    await released;
  });

  it('takes over the takeover turn of a waiter that exited during it', async () => {
    const lock = tempLock();
    writeFileSync(lock, heldBy(exitedPid()));
    writeFileSync(`${lock}.break`, heldBy(exitedPid()));
    expect((await takesAtOnce(lock)).taken).toBe(true);
    expect(existsSync(`${lock}.break`)).toBe(false);
  });

  it('takes over a takeover turn it has watched for ten seconds, whoever it names and whatever the clock says', async () => {
    const lock = tempLock();
    writeFileSync(lock, heldBy(exitedPid()));
    // Left by a waiter on another host, whose clock is an hour ahead.
    writeFileSync(`${lock}.break`, 'elsewhere.example 1 other');
    age(`${lock}.break`, 3_600);
    const waiter = waiterOnFakeClock(lock);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(waiter.taken()).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(waiter.taken()).toBe(true);
    expect(existsSync(`${lock}.break`)).toBe(false);
    await waiter.leave();
  });

  it('leaves a takeover turn another waiter began after this one looked', async () => {
    const lock = tempLock();
    writeFileSync(lock, heldBy(exitedPid()));
    writeFileSync(`${lock}.break`, heldBy(exitedPid()));
    // Between this waiter's look at the turn a dead waiter left and its removal, another waiter removes it and begins its own.
    vi.mocked(statSync)
      .mockImplementationOnce(realFs.statSync as typeof statSync)
      .mockImplementationOnce(((target: string) => {
        const stats = realFs.statSync(target);
        realFs.rmSync(`${lock}.break`);
        realFs.writeFileSync(`${lock}.break`, heldBy(process.pid));
        return stats;
      }) as typeof statSync);
    const { taken, released } = await takesAtOnce(lock);
    expect(taken).toBe(false);
    expect(readFileSync(`${lock}.break`, 'utf8')).toBe(heldBy(process.pid));
    rmSync(`${lock}.break`);
    await released;
  });

  it('leaves the takeover turn of a waiter that is in it', async () => {
    const lock = tempLock();
    writeFileSync(lock, heldBy(exitedPid()));
    writeFileSync(`${lock}.break`, heldBy(process.pid));
    const { taken, released } = await takesAtOnce(lock);
    expect(taken).toBe(false);
    expect(readFileSync(`${lock}.break`, 'utf8')).toBe(heldBy(process.pid));
    rmSync(`${lock}.break`);
    await released;
  });

  it('neither touches nor removes a lock a waiter took over from it', async () => {
    const lock = tempLock();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const release = await holdInstallLock(lock, () => undefined);
    // What a holder stopped past the stale bound finds when it runs again: the lock names the waiter that took it over.
    writeFileSync(lock, heldBy(exitedPid()));
    age(lock, -60);
    vi.advanceTimersByTime(3_000);
    expect(realFs.statSync(lock).mtimeMs).toBeLessThan(Date.now() - 50_000);
    release();
    expect(existsSync(lock)).toBe(true);
  });

  it('keeps a held lock fresh, so waiters never see it go untouched', async () => {
    const lock = tempLock();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const release = await holdInstallLock(lock, () => undefined);
    age(lock, -60);
    // A holder touches its lock several times within the stale bound.
    vi.advanceTimersByTime(3_000);
    expect(realFs.statSync(lock).mtimeMs).toBeGreaterThan(Date.now() - 5_000);
    release();
    expect(vi.getTimerCount()).toBe(0);
  });
});
