import { execFileSync } from 'node:child_process';

const [suite, serial] = process.argv.slice(2);
let readinessDeadline;
// The keyguard service reports secure=true until it connects, which took up to about 15 seconds
// on a loaded local emulator; a healthy CI run finishes the whole script in under five.
const SETTLE_MS = 30000;
// Counted from the first dismissal, so a slow settle never leaves the dismissal without time.
const DISMISS_MS = 10000;
const REDISMISS_MS = 1000;
// The lock the deterministic suite takes on purpose; it took under two seconds on a loaded local emulator.
const LOCK_MS = 10000;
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

function wait() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}

/** A read with no keyguard block, which a system still starting can return: wait it out. */
class UnverifiedKeyguard extends Error {}

/** The first lines of a dump, so an error names what Android printed instead of a block. */
function excerpt(text) {
  const lines = text.replace(/[^\n\t\x20-\x7e]/g, '?').split('\n').map((line) => line.trimEnd()).filter(Boolean);
  return lines.slice(0, 8).map((line) => `  | ${line.slice(0, 200)}`).join('\n') || '  | (empty)';
}

/**
 * Reads API 36's KeyguardServiceDelegate block. Only a missing block is waited out; a duplicated
 * block, field, or an unknown value is a format Android will not fix during boot, so it fails now.
 */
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
// Android starts with secure=true until its state is known, and on a slow boot a read can come
// back without a keyguard block. Neither is a state to act on. Observe until one read is verified
// non-secure. A wait that ends on another error also prints what the last unverified read held.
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
  if (Date.now() >= readinessDeadline) throw unverified ?? new Error('Emulator keyguard did not report non-secure state');
  wait();
}
if (suite === 'deterministic') {
  // SystemUI decides whether to show the keyguard some seconds after sys.boot_completed, from the
  // lock setting it finds then. Swipe enabled before that decision raises the keyguard after it,
  // which on a slow emulator is after this script has seen it hidden; enabled after, it never
  // shows. Locking here takes that decision: the keyguard is up before it is dismissed.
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

// Dismissal is asynchronous. On a loaded API 36 emulator Android can handle the request while the
// lock screen is still coming up and never finish it: the keyguard then stays up, non-secure,
// until asked again. Ask again every REDISMISS_MS while it still shows and is known to be
// non-secure; never enter credentials.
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
