import os from 'node:os';
import { BROWSER_NAMES, BROWSER_TITLES, isBrowserName, type BrowserName } from './browser-connection.ts';
import { libraryGapsMessage } from './host-libraries.ts';
import { browserLibraryGaps, installBrowsers, installedExecutable, requireHostSupport } from './install.ts';
import { installLinuxDependencies } from './linux-dependencies.ts';
import { message } from './support.ts';

const INSTALL_ARGS = `[${BROWSER_NAMES.join('|')} ...] [--with-deps] [--only-shell]`;

const USAGE = `Usage: npx @e2e-dev/web install ${INSTALL_ARGS}
       bunx @e2e-dev/web install ${INSTALL_ARGS}
       pnpm exec e2e-web install ${INSTALL_ARGS}

Downloads the browser versions @e2e-dev/web runs; chromium when no browser is
named. For chromium that is the headless shell for headless runs and the full
browser for headed runs. firefox and webkit are one headless build each, for
macOS arm64, Linux x64, Linux arm64, and Windows x64.

Options:
  --with-deps   also install the system libraries the browsers need on Linux
  --only-shell  skip the full Chromium; firefox and webkit install as usual
  -h, --help    show this help

Environment:
  E2E_DOWNLOAD_HOST  download from a mirror at this http(s) URL, which serves
                     the same paths
`;

export interface InstallRequest {
  readonly browsers: readonly BrowserName[];
  readonly withDeps: boolean;
  readonly onlyShell: boolean;
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly run: (request: InstallRequest) => Promise<number>;
}

const PROCESS_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  run: runInstall,
};

async function runInstall({ browsers, withDeps, onlyShell }: InstallRequest): Promise<number> {
  const cancel = new AbortController();
  let received: NodeJS.Signals | undefined;
  const stop = (signal: NodeJS.Signals): void => {
    received ??= signal;
    cancel.abort();
  };
  const log = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    requireHostSupport(browsers, process.env);
    if (withDeps) await installLinuxDependencies(browsers, log, cancel.signal);
    let code = 0;
    for (const name of browsers) {
      for (const headed of name !== 'chromium' || onlyShell ? [false] : [false, true]) {
        const present = await installedExecutable(name, process.env, headed);
        if (present === false) await installBrowsers([name], { log, signal: cancel.signal, env: process.env, headed });
        const executable = present || await installedExecutable(name, process.env, headed);
        const gaps = await browserLibraryGaps(name, process.env, headed, { signal: cancel.signal });
        cancel.signal.throwIfAborted();
        const problem = libraryGapsMessage(name, gaps);
        if (gaps.outdated.length > 0) {
          process.stderr.write(`${problem}\n`);
          code = 1;
          continue;
        }
        log(`${BROWSER_TITLES[name]}${name === 'chromium' && !headed ? ' headless shell' : ''} is ${present === false ? '' : 'already '}installed at ${String(executable)}${problem === undefined ? '' : `, but ${problem}`}`);
      }
    }
    return code;
  } catch (cause) {
    if (received !== undefined) return 128 + os.constants.signals[received];
    process.stderr.write(`${message(cause)}\n`);
    return 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

export async function main(args: readonly string[], io: CliIo = PROCESS_IO): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'help' || args.some((arg) => arg === '--help' || arg === '-h')) {
    io.stdout(USAGE);
    return 0;
  }
  if (command !== 'install') {
    io.stderr(`${command === undefined ? 'missing command' : `unknown command "${command}"`}\n\n${USAGE}`);
    return 2;
  }
  const options = rest.filter((arg) => arg.startsWith('-'));
  const names = rest.filter((arg) => !arg.startsWith('-'));
  const unknownOption = options.find((option) => option !== '--with-deps' && option !== '--only-shell');
  if (unknownOption !== undefined) {
    io.stderr(`unknown option "${unknownOption}"\n\n${USAGE}`);
    return 2;
  }
  const unknownBrowser = names.find((name) => !isBrowserName(name));
  if (unknownBrowser !== undefined) {
    io.stderr(`unknown browser "${unknownBrowser}"; expected ${BROWSER_NAMES.join(', ')}\n`);
    return 2;
  }
  const browsers = new Set(names.filter(isBrowserName));
  return io.run({ browsers: browsers.size === 0 ? ['chromium'] : [...browsers], withDeps: options.includes('--with-deps'), onlyShell: options.includes('--only-shell') });
}
