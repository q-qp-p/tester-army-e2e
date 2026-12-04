import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const workflow = readFileSync(new URL('../.github/workflows/mobile.yml', import.meta.url), 'utf8');
const prep = workflow.slice(workflow.indexOf('profile: pixel_7')).match(/script: \|\n\s+([^\n]+)/)?.[1];
assert.ok(prep);

/** Runs the workflow's real preparation command against an isolated stateful adb. */
function run(t: TestContext, mode = 'normal', suite = 'deterministic', costs: Record<string, number[]> = {}) {
  // The space is deliberate: the fake clock's path reaches node through NODE_OPTIONS, which splits
  // an unquoted path on it.
  const dir = mkdtempSync(join(tmpdir(), 'android readiness '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state.json');
  const calls = join(dir, 'calls.txt');
  const times = join(dir, 'times.txt');
  writeFileSync(calls, '');
  writeFileSync(times, '');
  writeFileSync(state, JSON.stringify({ showing: false, swipe: false, asleep: false, reads: 0, dismissals: 0, readsAfterDismissal: 0 }));
  const adb = join(dir, 'adb');
  writeFileSync(adb, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const command = args[0] === '-s' ? args.slice(2).join(' ') : args.join(' ');
fs.appendFileSync(process.env.CALLS, args.join(' ') + '\\n');
const state = JSON.parse(fs.readFileSync(process.env.STATE));
if (command === 'shell locksettings set-disabled false') state.swipe = true;
// Swipe alone raises no keyguard here, as on an emulator whose SystemUI already made its boot
// decision; the lock is what shows it. 'unlockable' is an emulator that sleeps without locking.
if (command === 'shell input keyevent KEYCODE_SLEEP') { state.asleep = true; if (state.swipe && process.env.MODE !== 'unlockable') state.showing = true; }
if (command === 'shell input keyevent KEYCODE_WAKEUP') state.asleep = false;
if (command === 'shell wm dismiss-keyguard') {
  state.dismissals++;
  // 'dropped' is the API 36 emulator under load: the first request is lost and only a second one dismisses.
  // 'slow-dropped' also settles late and loses the first two requests.
  const dropped = process.env.MODE === 'dropped' ? 1 : process.env.MODE === 'slow-dropped' ? 2 : 0;
  if (!['locked', 'secured'].includes(process.env.MODE) && state.dismissals > dropped) state.showing = false;
}
if (command === 'shell dumpsys window policy') {
  if (process.env.MODE === 'adb-failure') process.exit(1);
  state.reads++;
  // 'unverified-then-adb-failure' is an emulator that dies after one read without a keyguard block.
  if (process.env.MODE === 'unverified-then-adb-failure' && state.reads === 2) process.exit(1);
  if (state.dismissals > 0) state.readsAfterDismissal++;
  const secure = process.env.MODE === 'secure' || (process.env.MODE === 'settling' && state.reads < 3)
    || (['slow-settling', 'slow-dropped'].includes(process.env.MODE) && state.reads < 4)
    || (process.env.MODE === 'secured' && state.dismissals > 0)
    || (process.env.MODE === 'secured-on-lock' && state.swipe)
    || (process.env.MODE === 'restarting' && state.reads < 5);
  // 'waking' hides the keyguard at once but keeps the screen off for the next 15 reads.
  const screen = state.asleep || (process.env.MODE === 'waking' && state.readsAfterDismissal <= 15) ? 'SCREEN_STATE_OFF' : 'SCREEN_STATE_ON';
  // 'unknown-value' reports a secure value that is neither true nor false; 'missing-field' leaves out screenState.
  const secureLine = '\\n    secure=' + (process.env.MODE === 'unknown-value' ? 'maybe' : secure);
  const screenLine = process.env.MODE === 'missing-field' ? '' : '\\n    screenState=' + screen;
  const block = '\\n  KeyguardServiceDelegate\\n    showing=' + state.showing + secureLine + screenLine + '\\n';
  // 'restarting' is a system still starting: one read in the settle wait comes back without a keyguard block.
  const unreadable = ['unknown', 'unverified-then-adb-failure'].includes(process.env.MODE) || (process.env.MODE === 'restarting' && state.reads === 3)
    || (process.env.MODE === 'unverified-after-request' && state.dismissals > 0);
  console.log(unreadable ? 'no keyguard state' : process.env.MODE === 'ambiguous' ? block + block : block);
}
fs.writeFileSync(process.env.STATE, JSON.stringify(state));
`);
  chmodSync(adb, 0o755);
  // A fake clock that moves only when the script waits or calls adb: each call takes 50 ms, or what
  // `costs` gives for that command's nth call, so budgets run in milliseconds and the elapsed time
  // does not depend on how often the script reads the clock. TIMES records when each call started.
  const clock = join(dir, 'clock.cjs');
  writeFileSync(clock, `
const fs = require('node:fs');
const child = require('node:child_process');
let now = 0;
const seen = {};
const costs = JSON.parse(process.env.COSTS);
Date.now = () => now;
Atomics.wait = (array, index, value, ms) => { now += ms; return 'timed-out'; };
const execFileSync = child.execFileSync;
child.execFileSync = (file, args, options) => {
  const command = args.slice(3).join(' ');
  const nth = seen[command] = (seen[command] ?? 0) + 1;
  fs.appendFileSync(process.env.TIMES, now + ' ' + options.timeout + ' ' + command + '\\n');
  try { return execFileSync(file, args, { ...options, timeout: undefined }); }
  finally { const list = costs[command] ?? [50]; now += list[Math.min(nth, list.length) - 1]; }
};
require('node:module').syncBuiltinESMExports();
`);
  const command = prep!.replaceAll('${{ matrix.suite }}', suite).replace('emulator-5554', mode === 'physical' ? 'physical-device' : 'emulator-5554');
  const result = spawnSync('sh', ['-c', `${command} && printf suite-started`], {
    cwd: join(root, 'apps/mobile-benchmark'), encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STATE: state, CALLS: calls, TIMES: times, MODE: mode, COSTS: JSON.stringify(costs), NODE_OPTIONS: `--require ${JSON.stringify(clock)}` },
  });
  const timed = readFileSync(times, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
    const [at, timeout, ...words] = line.split(' ');
    return { at: Number(at), timeout: Number(timeout), command: words.join(' ') };
  });
  const dismissedAt = timed.filter((call) => call.command === 'wm dismiss-keyguard').map((call) => call.at);
  return { result, state: JSON.parse(readFileSync(state, 'utf8')), calls: readFileSync(calls, 'utf8'), dismissedAt, timed };
}

test('workflow locks with Swipe enabled, then dismisses that keyguard before starting the suite', (t) => {
  const { result, state, calls } = run(t);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state.swipe, true, 'the lock test still needs Swipe');
  assert.equal(state.showing, false, 'the suite must not start behind keyguard');
  assert.match(result.stdout, /suite-started/);
  const order = ['set-disabled false', 'KEYCODE_SLEEP', 'wm dismiss-keyguard'].map((call) => calls.indexOf(call));
  assert.ok(order[0]! >= 0 && order[0]! < order[1]! && order[1]! < order[2]!, calls);
  assert.ok(calls.lastIndexOf('KEYCODE_WAKEUP') > order[1]! && calls.lastIndexOf('KEYCODE_WAKEUP') < order[2]!, calls);
  assert.equal(state.asleep, false);
  assert.ok(calls.trim().split('\n').every((line) => line.startsWith('-s emulator-5554 ')));
});

const refusals: Record<string, { error: RegExp; dismissals: number | 'repeated'; costs?: Record<string, number[]>; settles?: boolean; fast?: boolean }> = {
  // Every repeat takes 500 ms: the second between requests counts from the start of a request, so a
  // slow request does not push the next one back.
  locked: { error: /did not dismiss with the screen on|readiness exceeded its budget/, dismissals: 'repeated', costs: { 'dumpsys window policy': [200], 'wm dismiss-keyguard': [50, 500] } },
  // Reads of a second each keep the 30-second settle budget to about 30 adb runs.
  secure: { error: /did not report non-secure state|readiness exceeded its budget/, dismissals: 0, costs: { 'dumpsys window policy': [1000] } },
  // The secure read returns more than a second after the request, when a repeat would be due: the
  // script must stop on it, not ask again first.
  // A keyguard that turns secure once Swipe is enabled is never asked to dismiss.
  'secured-on-lock': { error: /became secure while locking/, dismissals: 0 },
  secured: { error: /became secure during dismissal/, dismissals: 1, costs: { 'dumpsys window policy': [50, 1200] } },
  // A read without a keyguard block is waited out like a secure one, so it ends at the settle limit,
  // and the error shows what Android printed instead.
  unknown: { error: /no KeyguardServiceDelegate block in:\n {2}\| no keyguard state/, dismissals: 0, costs: { 'dumpsys window policy': [1000] }, settles: true },
  // A format Android will not fix during boot fails on the first read, with the block it read.
  ambiguous: { error: /has 2 KeyguardServiceDelegate blocks in:\n[\s\S]*KeyguardServiceDelegate/, dismissals: 0, costs: { 'dumpsys window policy': [1000] }, fast: true },
  'unknown-value': { error: /unknown state:\n[\s\S]*secure=maybe/, dismissals: 0, costs: { 'dumpsys window policy': [1000] }, fast: true },
  'missing-field': { error: /Cannot read emulator keyguard screenState from:\n[\s\S]*showing=/, dismissals: 0, costs: { 'dumpsys window policy': [1000] }, fast: true },
  // After the request a read without a keyguard block stops the script at once, when a repeat is due too.
  'unverified-after-request': { error: /Cannot verify emulator keyguard state/, dismissals: 1, costs: { 'dumpsys window policy': [50, 1200] } },
  // Another failure during the wait keeps its own error as the headline.
  'unverified-then-adb-failure': { error: /^Error: Command failed/m, dismissals: 0 },
  unlockable: { error: /did not lock with Swipe enabled|readiness exceeded its budget/, dismissals: 0, costs: { 'dumpsys window policy': [500] } },
  'adb-failure': { error: /Command failed/, dismissals: 0 },
};

for (const [mode, expected] of Object.entries(refusals)) {
  test(`workflow refuses to start the suite when keyguard is ${mode}`, (t) => {
    const { result, dismissedAt, timed } = run(t, mode, 'deterministic', expected.costs);
    assert.equal(result.status, 1, 'the script itself must refuse, not the test timeout');
    assert.doesNotMatch(result.stdout, /suite-started/);
    assert.match(result.stderr, expected.error);
    // A state that never verifies is observed until the 30-second settle limit, not given up on.
    if (expected.settles) assert.ok(timed.at(-1)!.at >= 28000, `last call at ${timed.at(-1)!.at} ms`);
    if (expected.fast) assert.equal(timed.filter((call) => call.command === 'dumpsys window policy').length, 1);
    if (expected.dismissals !== 'repeated') {
      assert.equal(dismissedAt.length, expected.dismissals);
      return;
    }
    // A keyguard that stays up and non-secure is asked about once a second until ten seconds
    // after the first request, and never after.
    const first = dismissedAt[0]!;
    const last = dismissedAt.at(-1)!;
    assert.ok(last < first + 10000 && last >= first + 8500, `requests at ${dismissedAt.join(', ')}`);
    for (const [index, at] of dismissedAt.slice(1).entries()) {
      const gap = at - dismissedAt[index]!;
      assert.ok(gap >= 1000 && gap <= 1400, `requests at ${dismissedAt.join(', ')}`);
    }
  });
}

test('preparation asks again when the emulator drops its first dismissal', (t) => {
  const { result, state, dismissedAt } = run(t, 'dropped');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state.showing, false, 'the suite must not start behind keyguard');
  assert.equal(dismissedAt.length, 2);
  assert.ok(dismissedAt[1]! - dismissedAt[0]! >= 1000, `requests at ${dismissedAt.join(', ')}`);
  assert.match(result.stdout, /suite-started/);
});

// Every fake adb call starts a real process, so a slow settle is three long secure reads, not many
// short ones: the first non-secure read comes about 7.8 seconds in.
const lateSettle = [2500, 2500, 2500];

test('preparation asks as often as needed after a late settle', (t) => {
  // Reads of 400 ms after the settle keep three requests to about seven polls.
  const { result, state, dismissedAt } = run(t, 'slow-dropped', 'deterministic', { 'dumpsys window policy': [...lateSettle, 400] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state.showing, false, 'the suite must not start behind keyguard');
  assert.ok(dismissedAt[0]! > 5000, `requests at ${dismissedAt.join(', ')}`);
  assert.equal(dismissedAt.length, 3);
  assert.match(result.stdout, /suite-started/);
});

test('preparation gives each setup call fifteen seconds', (t) => {
  const { result, timed } = run(t);
  assert.equal(result.status, 0, result.stderr);
  const setup = timed.filter((call) => !['dumpsys window policy', 'wm dismiss-keyguard'].includes(call.command));
  assert.deepEqual(setup.map((call) => call.command), ['svc power stayon true', 'input keyevent KEYCODE_WAKEUP', 'locksettings set-disabled false', 'input keyevent KEYCODE_SLEEP', 'input keyevent KEYCODE_WAKEUP']);
  assert.ok(setup.every((call) => call.timeout === 15000), JSON.stringify(setup));
});

test('preparation waits for the screen without asking again once the keyguard is hidden', (t) => {
  const { result, state, dismissedAt } = run(t, 'waking');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(state.readsAfterDismissal > 15, 'the suite must not start before the screen is on');
  assert.equal(dismissedAt.length, 1);
  assert.match(result.stdout, /suite-started/);
});

test('preparation gives the dismissal its own budget when non-secure state arrives late', (t) => {
  // Non-secure state arrives 100 ms before the settle budget ends, and the request takes 300 ms.
  const { result, dismissedAt, timed } = run(t, 'normal', 'deterministic', { 'dumpsys window policy': [29900, 50], 'wm dismiss-keyguard': [300] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(dismissedAt.length, 1);
  // Each readiness call is bounded by what is left of its budget, so a hung adb cannot outlive it.
  assert.equal(timed.find((call) => call.command === 'dumpsys window policy')!.timeout, 30000);
  const dismissal = timed.findIndex((call) => call.command === 'wm dismiss-keyguard');
  assert.equal(timed[dismissal]!.timeout, 10000);
  assert.equal(timed.slice(dismissal).find((call) => call.command === 'dumpsys window policy')!.timeout, 9700);
  assert.match(result.stdout, /suite-started/);
});

test('preparation does not start the suite on a ready read that returns after the dismissal budget', (t) => {
  const { result } = run(t, 'normal', 'deterministic', { 'dumpsys window policy': [50, 50, 10001] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /readiness exceeded its budget/);
  assert.doesNotMatch(result.stdout, /suite-started/);
});

test('agentic preparation does not enable Swipe', (t) => {
  const { result, state } = run(t, 'normal', 'agentic');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state.swipe, false);
});

test('preparation observes non-secure state before the lock and its single dismissal', (t) => {
  const { result, calls } = run(t, 'settling');
  assert.equal(result.status, 0, result.stderr);
  const beforeLock = calls.slice(0, calls.indexOf('set-disabled false'));
  assert.equal(beforeLock.split('dumpsys window policy').length - 1, 3);
  assert.equal(calls.split('wm dismiss-keyguard').length - 1, 1);
});

test('preparation keeps waiting when one keyguard read cannot be verified', (t) => {
  const { result, calls, dismissedAt } = run(t, 'restarting');
  assert.equal(result.status, 0, result.stderr);
  const beforeLock = calls.slice(0, calls.indexOf('set-disabled false'));
  assert.equal(beforeLock.split('dumpsys window policy').length - 1, 5, 'the lock waits for a verified non-secure read');
  assert.equal(dismissedAt.length, 1);
  assert.match(result.stdout, /suite-started/);
});

test('preparation waits past five seconds for a keyguard service that connects late', (t) => {
  const { result, dismissedAt } = run(t, 'slow-settling', 'deterministic', { 'dumpsys window policy': [...lateSettle, 50] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(dismissedAt[0]! > 5000, `requests at ${dismissedAt.join(', ')}`);
  assert.equal(dismissedAt.length, 1);
  assert.match(result.stdout, /suite-started/);
});

test('preparation rejects a physical serial before any adb side effect', (t) => {
  const { result, calls } = run(t, 'physical');
  assert.equal(result.status, 1);
  assert.equal(calls, '');
  assert.doesNotMatch(result.stdout, /suite-started/);
});

test('preparation does not dismiss when a non-secure read returns after the budget', (t) => {
  const { result, calls } = run(t, 'budget-expired', 'deterministic', { 'dumpsys window policy': [30001] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /readiness exceeded its budget/);
  assert.doesNotMatch(calls, /wm dismiss-keyguard/);
  assert.doesNotMatch(result.stdout, /suite-started/);
});
