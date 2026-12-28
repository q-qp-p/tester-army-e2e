import { execFileSync } from 'node:child_process';

const [suite, serial] = process.argv.slice(2);
let readinessDeadline;
const SETTLE_MS = 30000;
const DISMISS_MS = 30000;
const REDISMISS_MS = 1000;
const LOCK_MS = 30000;
const SETUP_CALL_MS = 15000;
if (!['deterministic', 'agentic'].includes(suite) || !/^emulator-\d+$/.test(serial ?? '')) {
  throw new Error('Expected deterministic or agentic and an explicit emulator-<port> serial');
}

function shell(...args) {
  const remaining = readinessDeadline === undefined ? SETUP_CALL_MS : readinessDeadline - Date.now();
  if (remaining <= 0) throw new Error('Emulator readiness exceeded its budget');
  const output = execFileSync('adb', ['-s', serial, 'shell', ...args], { encoding: 'utf8', timeout: remaining });
  if (readinessDeadline !== undefined && Date.now() >= readinessDeadline) {
    throw new Error('Emulator readiness exceeded its budget');
  }
  return output;
}

function wait() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}

class UnverifiedKeyguard extends Error {}

function excerpt(text) {
  const lines = text.replace(/[^\n\t\x20-\x7e]/g, '?').split('\n').map((line) => line.trimEnd()).filter(Boolean);
  return lines.slice(0, 8).map((line) => `  | ${line.slice(0, 200)}`).join('\n') || '  | (empty)';
}

function keyguard() {
  const dump = shell('dumpsys', 'window', 'policy');
  const blocks = [...dump.matchAll(/^([ \t]*)KeyguardServiceDelegate\r?\n((?:\1  [^\n]*\n?)*)/gm)];
  if (blocks.length === 0) {
    throw new UnverifiedKeyguard(`Cannot verify emulator keyguard state: no KeyguardServiceDelegate block in:\n${excerpt(dump)}`);
  }
  if (blocks.length > 1) throw new Error(`Emulator keyguard has ${blocks.length} KeyguardServiceDelegate blocks in:\n${excerpt(dump)}`);
  const block = blocks[0][2];
  const fields = {};
  for (const name of ['showing', 'secure', 'screenState']) {
    const values = [...block.matchAll(new RegExp(`^\\s*${name}=(\\S+)\\s*$`, 'gm'))];
    if (values.length !== 1) throw new Error(`Cannot read emulator keyguard ${name} from:\n${excerpt(block)}`);
    fields[name] = values[0][1];
  }
  if (!['true', 'false'].includes(fields.showing) || !['true', 'false'].includes(fields.secure)) {
    throw new Error(`Emulator keyguard has unknown state:\n${excerpt(block)}`);
  }
  return fields;
}

shell('svc', 'power', 'stayon', 'true');
shell('input', 'keyevent', 'KEYCODE_WAKEUP');
readinessDeadline = Date.now() + SETTLE_MS;
let state;
let unverified;
while (true) {
  try {
    state = keyguard();
    unverified = undefined;
  } catch (error) {
    if (!(error instanceof UnverifiedKeyguard)) {
      if (unverified) console.error(`Last keyguard read: ${unverified.message}`);
      throw error;
    }
    unverified = error;
  }
  if (!unverified && state.secure === 'false') break;
  if (Date.now() >= readinessDeadline) {
    if (unverified !== undefined) throw unverified;
    throw new Error('Emulator keyguard did not report non-secure state');
  }
  wait();
}
if (suite === 'deterministic') {
  readinessDeadline = undefined;
  shell('locksettings', 'set-disabled', 'false');
  shell('input', 'keyevent', 'KEYCODE_SLEEP');
  readinessDeadline = Date.now() + LOCK_MS;
  while (true) {
    state = keyguard();
    if (state.secure !== 'false') throw new Error('Emulator keyguard became secure while locking');
    if (state.showing === 'true' && state.screenState === 'SCREEN_STATE_OFF') break;
    if (Date.now() >= readinessDeadline) throw new Error('Emulator did not lock with Swipe enabled');
    wait();
  }
  readinessDeadline = undefined;
  shell('input', 'keyevent', 'KEYCODE_WAKEUP');
}
readinessDeadline = Date.now() + DISMISS_MS;
let dismissedAt = Date.now();
shell('wm', 'dismiss-keyguard');

while (true) {
  state = keyguard();
  if (state.secure !== 'false') throw new Error('Emulator keyguard became secure during dismissal');
  if (state.showing === 'false' && state.screenState === 'SCREEN_STATE_ON') break;
  if (Date.now() >= readinessDeadline) throw new Error('Emulator keyguard did not dismiss with the screen on');
  if (state.showing === 'true' && Date.now() - dismissedAt >= REDISMISS_MS) {
    dismissedAt = Date.now();
    shell('wm', 'dismiss-keyguard');
  }
  wait();
}
console.log(`Android emulator ${serial}: awake, non-secure keyguard dismissed`);
