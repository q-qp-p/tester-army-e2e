/**
 * One run's prepare step as its own process: makes sure the project at
 * argv[2] has its Electron binary, the way `e2e run` does before its first
 * test. Exits 0 once the binary is there.
 */

import { ensureElectronBinary } from '../../../src/executable.ts';

const [project] = process.argv.slice(2) as [string];
await ensureElectronBinary(project, undefined, process.env, (line) => console.log(line), new AbortController().signal);
