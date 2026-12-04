import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-watchdog-'));
const spawned: number[] = [];
afterAll(() => {
  for (const pid of spawned) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
  rmSync(root, { recursive: true, force: true });
});

const WATCHDOG = pathToFileURL(path.resolve(import.meta.dirname, '../../src/launch/watchdog.ts')).href;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A stand-in worker: it starts a stand-in browser leading a process group of
 * its own with a helper in it, and that browser's watchdog, prints the two
 * process ids, then waits, or releases the watchdog and exits when `release`.
 */
function worker(profile: string, release: boolean, browserCommand = 'sleep 300 & echo $!; wait'): Promise<{ readonly worker: number; readonly browser: number; readonly helper: number }> {
  const script = `
    import { spawn } from 'node:child_process';
    const { startWatchdog } = await import(${JSON.stringify(WATCHDOG)});
    const browser = spawn('/bin/sh', ['-c', ${JSON.stringify(browserCommand)}], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    browser.stdout.once('data', (helper) => {
      const watchdog = startWatchdog(browser.pid, ${JSON.stringify(profile)});
      console.log(JSON.stringify({ worker: process.pid, browser: browser.pid, helper: Number(String(helper).trim()) }));
      if (${String(release)}) { watchdog.release(); browser.unref(); browser.stdout.destroy(); setTimeout(() => process.exit(0), 200); }
      else setInterval(() => undefined, 1000);
    });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    child.stdout.once('data', (line: Buffer) => resolve(JSON.parse(String(line)) as { worker: number; browser: number; helper: number }));
    child.once('error', reject);
  });
}

function profileDir(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'Local State'), '{}');
  return dir;
}

describe.skipIf(process.platform === 'win32')('the browser watchdog', () => {
  it('kills the browser and its helpers and removes the profile once the worker is killed outright', async () => {
    const profile = profileDir('killed');
    const pids = await worker(profile, false);
    spawned.push(pids.browser);
    expect(alive(pids.browser)).toBe(true);
    spawnSync('kill', ['-9', String(pids.worker)]);
    await vi.waitFor(
      () => {
        expect(alive(pids.browser)).toBe(false);
        expect(alive(pids.helper)).toBe(false);
        expect(existsSync(profile)).toBe(false);
      },
      { timeout: 10_000, interval: 100 },
    );
  });

  it("kills the helpers an exited browser left in its group, and removes the profile", async () => {
    const profile = profileDir('exited');
    // The stand-in browser starts a helper in its group and exits at once, before the worker can say so.
    const pids = await worker(profile, false, 'sleep 300 & echo $!; exit 0');
    spawned.push(pids.browser);
    await vi.waitFor(() => expect(alive(pids.browser)).toBe(false), { timeout: 10_000, interval: 50 });
    expect(alive(pids.helper)).toBe(true);
    spawnSync('kill', ['-9', String(pids.worker)]);
    await vi.waitFor(
      () => {
        expect(alive(pids.helper)).toBe(false);
        expect(existsSync(profile)).toBe(false);
      },
      { timeout: 10_000, interval: 100 },
    );
  });

  it('leaves everything alone once the worker released it', async () => {
    const profile = profileDir('released');
    const pids = await worker(profile, true);
    spawned.push(pids.browser);
    await vi.waitFor(() => expect(alive(pids.worker)).toBe(false), { timeout: 10_000, interval: 100 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(alive(pids.browser)).toBe(true);
    expect(existsSync(profile)).toBe(true);
  });
});
