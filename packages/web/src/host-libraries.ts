import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

const LDD_TIMEOUT_MS = 5_000;
const LISTED_LIBRARIES = 5;

export interface OutdatedLibrary {
  readonly library: string;
  readonly needed: string;
  readonly present?: string | undefined;
}

export interface HostLibraryGaps {
  readonly missing: readonly string[];
  readonly outdated: readonly OutdatedLibrary[];
}

export interface HostLibraryProbe {
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly ldd?: (file: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
}

function runLdd(file: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal | undefined): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn('ldd', [file], { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let listing = '';
    const kill = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
      }
    };
    const timer = setTimeout(kill, timeoutMs);
    const settle = (output: string | undefined): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      resolve(output);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      listing += chunk;
    });
    child.once('error', () => settle(undefined));
    child.once('close', (code) => settle(code === null ? undefined : listing));
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted === true) kill();
  });
}

function unresolvedLibraries(lddOutput: string): string[] {
  return lddOutput
    .split('\n')
    .map((line) => /^\s*(\S+) => not found\s*$/.exec(line)?.[1])
    .filter((name) => name !== undefined);
}

function outdatedLibraries(lddOutput: string): OutdatedLibrary[] {
  const highest = new Map<string, string>();
  for (const [, file, version] of lddOutput.matchAll(/: ([^:\n]+): version `([^'\n]+)' not found/g)) {
    const glibc = /^GLIBC_(\d[\d.]*)$/.exec(version!)?.[1];
    const library = glibc === undefined ? path.posix.basename(file!) : 'glibc';
    const needed = glibc ?? version!;
    const known = highest.get(library);
    if (known === undefined || needed.localeCompare(known, 'en', { numeric: true }) > 0) highest.set(library, needed);
  }
  return [...highest].map(([library, needed]) => ({ library, needed }));
}

export async function hostLibraryGaps(executables: readonly string[], env: NodeJS.ProcessEnv, probe: HostLibraryProbe = {}): Promise<HostLibraryGaps> {
  if ((probe.platform ?? process.platform) !== 'linux') return { missing: [], outdated: [] };
  const files = await Promise.all(executables.map(async (executable) => {
    const directory = path.dirname(executable);
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    return [executable, ...entries.filter((entry) => entry.isFile() && /\.so(\.|$)/.test(entry.name)).map((entry) => path.join(directory, entry.name))];
  }));
  const searchPath = [env['LD_LIBRARY_PATH'], '$ORIGIN'].filter((part) => part !== undefined && part !== '').join(':');
  const ldd = probe.ldd ?? ((file: string, lddEnv: NodeJS.ProcessEnv) => runLdd(file, lddEnv, probe.timeoutMs ?? LDD_TIMEOUT_MS, probe.signal));
  const listings = await Promise.all([...new Set(files.flat())].map((file) => ldd(file, { ...env, LD_LIBRARY_PATH: searchPath })));
  const listing = listings.filter((output) => output !== undefined).join('\n');
  const outdated = outdatedLibraries(listing);
  const present = outdated.some(({ library }) => library === 'glibc') ? /^ldd .*?(\d+\.\d+)\s*$/m.exec(await ldd('--version', env) ?? '')?.[1] : undefined;
  return {
    missing: [...new Set(unresolvedLibraries(listing))],
    outdated: outdated.map((entry) => (entry.library === 'glibc' ? { ...entry, present } : entry)),
  };
}

function outdatedRequirement({ library, needed, present }: OutdatedLibrary): string {
  if (library !== 'glibc') return `a ${library} that provides ${needed}`;
  return `glibc ${needed} or newer (this system has ${present === undefined ? 'an older version' : `glibc ${present}`})`;
}

export function libraryGapsMessage(name: string, { missing, outdated }: HostLibraryGaps): string | undefined {
  if (outdated.length > 0) {
    const fix = outdated.some(({ library }) => library === 'glibc')
      ? 'installing packages does not fix this, so use a newer Linux release or container image'
      : 'update it, or fix the LD_LIBRARY_PATH that selects an older copy';
    return `${name} cannot launch: it needs ${outdated.map(outdatedRequirement).join(' and ')}; ${fix}`;
  }
  if (missing.length === 0) return undefined;
  const listed = missing.slice(0, LISTED_LIBRARIES).join(', ');
  const rest = missing.length > LISTED_LIBRARIES ? ` and ${String(missing.length - LISTED_LIBRARIES)} more` : '';
  const count = missing.length === 1 ? 'a system library is' : `${String(missing.length)} system libraries are`;
  return `${name} cannot launch: ${count} missing (${listed}${rest}); run "npx @e2e-dev/web install ${name} --with-deps" (pnpm: "pnpm exec e2e-web install ${name} --with-deps")`;
}
