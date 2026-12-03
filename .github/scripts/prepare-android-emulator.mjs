import { execFileSync } from 'node:child_process';

const [suite, serial] = process.argv.slice(2);
let readinessDeadline;
// The keyguard service reports secure=true until it connects, which took up to about 15 seconds
// on a loaded local emulator; a healthy CI run finishes the whole script in under five.
const SETTLE_MS = 30000;
// Counted from the first dismissal, so a slow settle never leaves the dismissal without time.
const DISMISS_MS = 10000;
const REDISMISS_MS = 1000;
// Each setup call before the keyguard checks; one took 4.6 seconds on a loaded local emulator.
const SETUP_CALL_MS = 15000;
if (!['deterministic', 'agentic'].includes(suite) || !/^emulator-\d+$/.test(serial ?? '')) {
  throw new Error('Expected deterministic or agentic and an explicit emulator-<port> serial');
}

/** Runs only against the CI emulator, never adb's default device. */
function shell(...args) {
  const remaining = readinessDeadline === undefined ? SETUP_CALL_MS : readinessDeadline - Date.now();
  if (remaining <= 0) throw new Error('Emulator readiness exceeded its budget');
  const output = execFileSync('adb', ['-s', serial, 'shell', ...args], { encoding: 'utf8', timeout: remaining });
  if (readinessDeadline !== undefined && Date.now() >= readinessDeadline) {
    throw new Error('Emulator readiness exceeded its budget');
  }
  return output;
}

/** Reads API 36's KeyguardServiceDelegate block, rejecting missing or ambiguous state. */
function keyguard() {
  const dump = shell('dumpsys', 'window', 'policy');
  const blocks = [...dump.matchAll(/^([ \t]*)KeyguardServiceDelegate\r?\n((?:\1  [^\n]*\n?)*)/gm)];
  if (blocks.length !== 1) throw new Error('Cannot verify emulator keyguard state');
  const block = blocks[0][2];
  const fields = {};
  for (const name of ['showing', 'secure', 'screenState']) {
    const values = [...block.matchAll(new RegExp(`^\\s*${name}=(\\S+)\\s*$`, 'gm'))];
    if (values.length !== 1) throw new Error(`Cannot verify emulator keyguard ${name}`);
    fields[name] = values[0][1];
  }
  if (!['true', 'false'].includes(fields.showing) || !['true', 'false'].includes(fields.secure)) {
    throw new Error('Emulator keyguard has unknown state');
  }
  return fields;
}

shell('svc', 'power', 'stayon', 'true');
if (suite === 'deterministic') shell('locksettings', 'set-disabled', 'false');
shell('input', 'keyevent', 'KEYCODE_WAKEUP');
// Android starts with secure=true until its state is known. Observe before dismissal.
readinessDeadline = Date.now() + SETTLE_MS;
let state = keyguard();
while (state.secure !== 'false') {
  if (Date.now() >= readinessDeadline) throw new Error('Emulator keyguard did not report non-secure state');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  state = keyguard();
}
readinessDeadline = Date.now() + DISMISS_MS;
let dismissedAt = Date.now();
shell('wm', 'dismiss-keyguard');

// Dismissal is asynchronous, and a loaded API 36 emulator can drop the request: the keyguard
// then stays up, non-secure, until asked again. Ask again every REDISMISS_MS while it still shows
// and is known to be non-secure; never enter credentials.
while (true) {
  state = keyguard();
  if (state.secure !== 'false') throw new Error('Emulator keyguard became secure during dismissal');
  if (state.showing === 'false' && state.screenState === 'SCREEN_STATE_ON') break;
  if (Date.now() >= readinessDeadline) throw new Error('Emulator keyguard did not dismiss with the screen on');
  if (state.showing === 'true' && Date.now() - dismissedAt >= REDISMISS_MS) {
    shell('wm', 'dismiss-keyguard');
    dismissedAt = Date.now();
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}
console.log(`Android emulator ${serial}: awake, non-secure keyguard dismissed`);
