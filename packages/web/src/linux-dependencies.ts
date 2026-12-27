import { spawn } from 'node:child_process';
import { EngineError, InfrastructureError } from '@e2e-dev/core/engine';
import type { BrowserName } from './browser-connection.ts';

const CHROMIUM_LIBRARIES = [
  'libnspr4',
  'libnss3',
  'libatk1.0-0t64|libatk1.0-0',
  'libatk-bridge2.0-0t64|libatk-bridge2.0-0',
  'libcups2t64|libcups2',
  'libdrm2',
  'libgtk-3-0t64|libgtk-3-0',
  'libx11-xcb1',
  'libxkbcommon0',
  'libxcomposite1',
  'libxdamage1',
  'libxfixes3',
  'libxrandr2',
  'libgbm1',
  'libasound2t64|libasound2',
  'libpango-1.0-0',
  'libcairo2',
  'libatspi2.0-0t64|libatspi2.0-0',
  'libxshmfence1',
];

const FIREFOX_LIBRARIES = [
  'libgtk-3-0t64|libgtk-3-0',
  'libdbus-glib-1-2',
  'libxt6t64|libxt6',
  'libx11-xcb1',
  'libasound2t64|libasound2',
  'libxcomposite1',
  'libxdamage1',
  'libxfixes3',
  'libxrandr2',
  'libcairo2',
  'libpango-1.0-0',
  'libatk1.0-0t64|libatk1.0-0',
  'libatk-bridge2.0-0t64|libatk-bridge2.0-0',
];

const FONTS = ['fonts-liberation', 'fonts-noto-color-emoji'];

const OPTIONAL_FONTS = ['fonts-ipafont-gothic', 'fonts-wqy-zenhei', 'fonts-tlwg-loma-otf', 'fonts-freefont-ttf', 'fonts-unifont'];

interface Packages {
  readonly required: readonly string[];
  readonly optional: readonly string[];
}

const PACKAGES: Readonly<Record<BrowserName, Packages>> = {
  chromium: { required: [...CHROMIUM_LIBRARIES, ...FONTS], optional: ['xvfb', ...OPTIONAL_FONTS] },
  firefox: { required: [...FIREFOX_LIBRARIES, ...FONTS], optional: OPTIONAL_FONTS },
  webkit: { required: [], optional: [] },
};

interface Finished {
  readonly code: number | null;
  readonly stdout: string;
}

interface RunOptions {
  readonly signal: AbortSignal;
  readonly capture?: boolean;
}

function run(command: string, args: readonly string[], { signal, capture = false }: RunOptions): Promise<Finished> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['inherit', capture ? 'pipe' : 'inherit', capture ? 'ignore' : 'inherit'],
      env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' },
      signal,
    });
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.once('error', (cause) => {
      if (signal.aborted) {
        reject(new EngineError('CANCELLED', 'system library install cancelled', { retryable: false }));
        return;
      }
      reject(new InfrastructureError('BROWSER_INSTALL_FAILED', `could not run ${command} to install the system libraries the browser needs: ${cause.message}`, { cause }));
    });
    child.once('close', (code) => resolve({ code, stdout }));
  });
}

async function runAsRoot(args: readonly string[], names: readonly BrowserName[], signal: AbortSignal): Promise<void> {
  const [command, ...rest] = process.getuid?.() === 0 ? args : ['sudo', 'env', 'DEBIAN_FRONTEND=noninteractive', ...args];
  const { code } = await run(command!, rest, { signal });
  if (code !== 0) {
    throw new InfrastructureError(
      'BROWSER_INSTALL_FAILED',
      `"${args.slice(0, 2).join(' ')}" exited with code ${String(code)} while installing the system libraries the browser needs; fix the package manager error and re-run "npx @e2e-dev/web install ${names.join(' ')} --with-deps"`,
    );
  }
}

export async function installLinuxDependencies(names: readonly BrowserName[], log: (line: string) => void, signal: AbortSignal): Promise<void> {
  if (process.platform !== 'linux') {
    log('--with-deps installs system libraries on Linux only; nothing to do on this system.');
    return;
  }
  const required = [...new Set(names.flatMap((name) => PACKAGES[name].required))].map((alternatives) => alternatives.split('|'));
  const optional = [...new Set(names.flatMap((name) => PACKAGES[name].optional))];
  if (required.length === 0) {
    log(`${names.join(', ')} needs no system libraries from --with-deps.`);
    return;
  }
  const apt = await run('apt-get', ['--version'], { signal, capture: true }).catch((cause: unknown) => {
    if (signal.aborted) throw cause;
    return undefined;
  });
  if (apt?.code !== 0) {
    throw new InfrastructureError('BROWSER_INSTALL_FAILED', '--with-deps needs apt-get, which this system does not have; install the system libraries the browser needs with the package manager of this system, then run "e2e doctor" to verify');
  }
  await runAsRoot(['apt-get', 'update'], names, signal);
  const { stdout } = await run('apt-cache', ['show', ...required.flat(), ...optional], { signal, capture: true });
  const available = new Set([...stdout.matchAll(/^Package: (\S+)$/gm)].map((match) => match[1]!));
  const missing = optional.filter((name) => !available.has(name));
  if (missing.length > 0) log(`Skipping optional packages this system does not have: ${missing.join(', ')}`);
  const packages = [
    ...required.map((alternatives) => alternatives.find((name) => available.has(name)) ?? alternatives.at(-1)!),
    ...optional.filter((name) => available.has(name)),
  ];
  await runAsRoot(['apt-get', 'install', '-y', '--no-install-recommends', ...packages], names, signal);
}
