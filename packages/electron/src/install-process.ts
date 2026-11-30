/**
 * Runs the `electron` package's `install.js`, named in argv[2], while it
 * holds that package's install lock. The writer holds the lock, so a run
 * that is killed leaves no unlocked writer behind. `install.js` leaves at
 * once when the binary is in place: the check a process that waited needs.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { holdInstallLock, INCOMPLETE_INSTALL, installLockPath } from './install-lock.ts';

const [script] = process.argv.slice(2) as [string];
const directory = path.dirname(script);

const release = await holdInstallLock(installLockPath(directory), () => {
  console.log('waiting for another run that is downloading the Electron binary');
});
// No signal handler: a cancelled run's signal ends this process at once, and its lock is taken over only once it is gone.
const incomplete = path.join(directory, INCOMPLETE_INSTALL);
const pathFile = path.join(directory, 'path.txt');
process.on('exit', (code) => {
  try {
    if (code === 0 && existsSync(pathFile)) rmSync(incomplete, { force: true });
  } finally {
    release();
  }
});
// `install.js` writes `path.txt` last. One left by an earlier download would call this one's binary ready while it is still being written.
const name = existsSync(pathFile) ? readFileSync(pathFile, 'utf8').trim() : '';
const dist = path.join(directory, 'dist');
if (!name || !existsSync(path.join(dist, name))) {
  // Linked overrides can resolve the destination while install.js is still fetching the archive.
  mkdirSync(dist, { recursive: true });
  writeFileSync(incomplete, '');
  rmSync(pathFile, { force: true });
}
createRequire(script)(script);
