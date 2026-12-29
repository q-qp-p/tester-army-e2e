import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, existsSync, fstatSync, linkSync, openSync, renameSync, rmSync, statSync, type Stats } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ConfigurationError, EngineError, InfrastructureError, raceAbort, sleep, type EngineDoctorCheck } from '@e2e-dev/core/engine';
import { browserCacheDirectory } from '@e2e-dev/dom';
import { BROWSER_TITLES, CHROMIUM_SANDBOX_FAILURE, CHROMIUM_SANDBOX_PROBLEM, type BrowserName } from './browser-connection.ts';
import { hostLibraryGaps, libraryGapsMessage, type HostLibraryGaps, type HostLibraryProbe } from './host-libraries.ts';
import { message } from './support.ts';
import { extractZip } from './zip.ts';

type Env = Readonly<Record<string, string | undefined>>;

interface PinnedArchive {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly executable: string;
}

interface PinnedBrowsers extends Readonly<Record<Exclude<BrowserName, 'chromium'>, Readonly<Record<string, PinnedArchive>>>> {
  readonly chromium: { readonly version: string };
}

const PINNED = createRequire(import.meta.url)('../browsers.json') as PinnedBrowsers;
const HOST = `${process.platform}-${process.arch}`;
const DOWNLOAD_ROOT = 'https://storage.googleapis.com/chrome-for-testing-public';
const COMPLETE_MARKER = 'INSTALLATION_COMPLETE';
const DOWNLOAD_ATTEMPTS = 3;
const PUBLISH_ATTEMPTS = 5;
const LOCK_POLL_MS = 50;
const STALE_LOCK_MS = 30_000;
const STALE_STAGING_MS = 24 * 60 * 60 * 1_000;
const BYTES_PER_MIB = 1024 * 1024;

const DOWNLOAD_PLATFORMS: Readonly<Record<string, string>> = {
  'linux-x64': 'linux64',
  'linux-arm64': 'linux-arm64',
  'darwin-arm64': 'mac-arm64',
  'darwin-x64': 'mac-x64',
  'win32-x64': 'win64',
  'win32-arm64': 'win64',
  'win32-ia32': 'win32',
};

interface BrowserBuild {
  readonly title: string;
  readonly directory: string;
  readonly executable: string;
  readonly url: string;
  readonly format: 'zip' | 'tar.gz';
  readonly sha256?: string;
}

export function launchSupportProblem(name: BrowserName, headed: boolean, platform: NodeJS.Platform = process.platform, uid: number | undefined = process.getuid?.()): string | undefined {
  if (headed && name !== 'chromium') return `headed mode is not supported on local ${name}; run headless or use browser: "chromium"`;
  if (name === 'webkit' && platform === 'linux' && uid === 0) return 'Linux WebKit cannot run as root; run as an unprivileged user';
  return undefined;
}

function fullExecutable(): string {
  if (process.platform === 'darwin') return path.join('Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
  return process.platform === 'win32' ? 'chrome.exe' : 'chrome';
}

function browserBuild(name: BrowserName, env: Env, headed: boolean): BrowserBuild | undefined {
  if (name !== 'chromium') return pinnedBuild(name, env);
  const platform = DOWNLOAD_PLATFORMS[HOST];
  if (platform === undefined) return undefined;
  const { version } = PINNED.chromium;
  const archive = `${headed ? 'chrome' : 'chrome-headless-shell'}-${platform}`;
  const shell = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
  const directory = path.join(browserCacheDirectory(env), `${name}${headed ? '' : '-headless-shell'}-${version}`);
  return {
    title: `Chromium${headed ? '' : ' headless shell'} ${version}`,
    directory,
    executable: path.join(directory, archive, headed ? fullExecutable() : shell),
    url: `${DOWNLOAD_ROOT}/${version}/${platform}/${archive}.zip`,
    format: 'zip',
  };
}

function pinnedBuild(name: Exclude<BrowserName, 'chromium'>, env: Env): BrowserBuild | undefined {
  const pinned = PINNED[name][HOST];
  if (pinned === undefined) return undefined;
  const directory = path.join(browserCacheDirectory(env), `${name}-${pinned.version}`);
  return {
    title: `${BROWSER_TITLES[name]} (e2e-browser ${pinned.version})`,
    directory,
    executable: path.join(directory, pinned.executable),
    url: pinned.url,
    format: pinned.url.endsWith('.zip') ? 'zip' : 'tar.gz',
    sha256: pinned.sha256,
  };
}

function unsupportedPlatform(name: BrowserName): string {
  if (name === 'chromium') return `Chrome for Testing has no chromium build for ${HOST}; connect to a browser with web({ connect }) or a browser provider instead`;
  return `${name} has no build for ${HOST}; supported platforms are ${Object.keys(PINNED[name]).join(', ')}. Use browser: 'chromium', or connect to a browser with web({ connect }) or a browser provider`;
}

function isComplete({ directory, executable }: BrowserBuild): boolean {
  return existsSync(path.join(directory, COMPLETE_MARKER)) && existsSync(executable);
}

export function projectEnv(projectRoot: string): NodeJS.ProcessEnv {
  const configured = process.env['E2E_BROWSERS_PATH'];
  return configured ? { ...process.env, E2E_BROWSERS_PATH: path.resolve(projectRoot, configured) } : process.env;
}

export async function installedExecutable(name: BrowserName, env: Env, headed: boolean): Promise<string | false> {
  const build = browserBuild(name, env, headed);
  return build !== undefined && isComplete(build) && build.executable;
}

export async function runnableExecutable(name: BrowserName, env: Env, headed: boolean): Promise<{ readonly executable: string; readonly fullBuild: boolean } | undefined> {
  for (const fullBuild of headed ? [true] : [false, true]) {
    const executable = await installedExecutable(name, env, fullBuild);
    if (executable !== false) return { executable, fullBuild };
  }
  return undefined;
}

export async function browserLibraryGaps(name: BrowserName, env: NodeJS.ProcessEnv, headed: boolean, probe?: HostLibraryProbe): Promise<HostLibraryGaps> {
  const runnable = name === 'webkit' ? undefined : await runnableExecutable(name, env, headed);
  if (runnable === undefined) return { missing: [], outdated: [] };
  const { executable } = runnable;
  const directory = path.dirname(executable);
  return hostLibraryGaps(name === 'firefox' ? [path.join(directory, 'e2e-cdp'), path.join(directory, 'build', 'engines', 'gecko', 'firefox')] : [executable], env, probe);
}

async function webkitSandboxProblem(executable: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const root = path.join(path.dirname(executable), 'rootfs');
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const lib = path.join(root, 'usr', 'lib', `${arch}-linux-gnu`);
  const loader = path.join(lib, arch === 'aarch64' ? 'ld-linux-aarch64.so.1' : 'ld-linux-x86-64.so.2');
  const args = [
    '--library-path', lib, path.join(root, 'usr', 'bin', 'bwrap'),
    '--unshare-user', '--unshare-pid', '--die-with-parent', '--ro-bind', root, '/', '--proc', '/proc', '--', '/usr/bin/true',
  ];
  return new Promise((resolve) => {
    execFile(loader, args, { env, timeout: 5_000 }, (error, _stdout, stderr) => {
      if (error === null) return resolve(undefined);
      resolve(`Linux WebKit cannot start its bwrap sandbox. Use a host or container that allows unprivileged user namespaces and mounting /proc. ${stderr.trim() || message(error)}`);
    });
  });
}

async function chromiumSandboxProblem(env: NodeJS.ProcessEnv, headed: boolean, signal: AbortSignal | undefined): Promise<string | undefined> {
  const runnable = await runnableExecutable('chromium', env, headed);
  if (runnable === undefined) return undefined;
  const profile = await mkdtemp(path.join(os.tmpdir(), 'e2e-chromium-'));
  const args = [runnable.fullBuild ? '--headless=new' : '--headless', `--user-data-dir=${profile}`, '--dump-dom', 'about:blank'];
  try {
    const stderr = await new Promise<string>((resolve) => {
      execFile(runnable.executable, args, { env, timeout: 10_000, signal }, (_error, _stdout, output) => resolve(output));
    });
    return CHROMIUM_SANDBOX_FAILURE.test(stderr) ? CHROMIUM_SANDBOX_PROBLEM : undefined;
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}

function hasDisplayServer(env: Env): boolean {
  if (env['DISPLAY'] || env['WAYLAND_DISPLAY']) return true;
  const runtime = env['XDG_RUNTIME_DIR'];
  return env['WAYLAND_DISPLAY'] === undefined && !!runtime && statSync(path.join(runtime, 'wayland-0'), { throwIfNoEntry: false })?.isSocket() === true;
}

export async function browserCheck(
  name: BrowserName,
  env: NodeJS.ProcessEnv,
  headed: boolean,
  chromium: { readonly sandbox: boolean; readonly signal?: AbortSignal },
  isInstalled: (name: BrowserName) => boolean | Promise<boolean> = async (browser) => await runnableExecutable(browser, env, headed) !== undefined,
  libraryGaps: (name: BrowserName) => HostLibraryGaps | Promise<HostLibraryGaps> = (browser) => browserLibraryGaps(browser, env, headed),
): Promise<EngineDoctorCheck[]> {
  const problem = launchSupportProblem(name, headed);
  if (problem !== undefined) return [{ id: 'browser', status: 'fail', message: problem }];
  if (headed && process.platform === 'linux' && !hasDisplayServer(env)) {
    return [{ id: 'browser', status: 'fail', message: `headed ${name} needs a display server on Linux, but DISPLAY and WAYLAND_DISPLAY are unset; run headless or under xvfb-run` }];
  }
  const build = browserBuild(name, env, headed);
  if (build === undefined) return [{ id: 'browser', status: 'fail', message: unsupportedPlatform(name) }];
  if (!await isInstalled(name)) {
    try {
      downloadUrl(build.url, env);
    } catch (error) {
      return [{ id: 'browser', status: 'fail', message: message(error) }];
    }
    return [
      {
        id: 'browser',
        status: 'warn',
        message: `${name} is not installed; the first run downloads it, or run "npx @e2e-dev/web install ${name}" now`,
      },
    ];
  }
  if (name === 'webkit' && process.platform === 'linux') {
    const sandbox = await webkitSandboxProblem(build.executable, env);
    if (sandbox !== undefined) return [{ id: 'browser', status: 'fail', message: sandbox }];
  }
  if (name === 'chromium' && chromium.sandbox && process.platform === 'linux') {
    const sandbox = await chromiumSandboxProblem(env, headed, chromium.signal);
    if (sandbox !== undefined) return [{ id: 'browser', status: 'fail', message: sandbox }];
  }
  const gaps = libraryGapsMessage(name, await libraryGaps(name));
  if (gaps !== undefined) return [{ id: 'browser', status: 'fail', message: gaps }];
  return [{ id: 'browser', status: 'pass', message: `${name} is installed` }];
}

export interface InstallContext {
  readonly log: (line: string) => void;
  readonly signal?: AbortSignal | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly headed: boolean;
}

export interface EnsureBrowsersOptions {
  readonly log?: (line: string) => void;
  readonly isInstalled?: (name: BrowserName) => boolean | Promise<boolean>;
  readonly install?: (names: readonly BrowserName[], context: InstallContext) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly headed?: boolean;
}

export async function ensureBrowsersInstalled(
  names: readonly BrowserName[],
  options: EnsureBrowsersOptions = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const headed = options.headed ?? false;
  const isInstalled = options.isInstalled ?? (async (name: BrowserName) => await runnableExecutable(name, env, headed) !== undefined);
  const verdicts = await Promise.all([...new Set(names)].map(async (name) => ({ name, installed: await isInstalled(name) })));
  const missing = verdicts.filter(({ installed }) => !installed).map(({ name }) => name);
  if (missing.length === 0) return;
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  log(`Downloading missing ${missing.map((name) => BROWSER_TITLES[name]).join(', ')} (first run)...`);
  await (options.install ?? installBrowsers)(missing, { log, signal: options.signal, env, headed });
  log('Browser download complete.');
}

const installing = new Map<string, Promise<void>>();

export function requireHostSupport(names: readonly BrowserName[], env: Env = process.env): void {
  for (const name of names) {
    const build = browserBuild(name, env, false);
    if (build === undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', unsupportedPlatform(name));
    downloadUrl(build.url, env);
  }
}

function downloadUrl(url: string, env: Env): string {
  const configured = env['E2E_DOWNLOAD_HOST'];
  if (!configured) return url;
  const host = URL.parse(configured);
  if (host === null || !/^https?:$/.test(host.protocol) || host.href !== host.origin + host.pathname) {
    throw new ConfigurationError('INVALID_CONFIG', 'E2E_DOWNLOAD_HOST must be an http:// or https:// URL without credentials, a query, or a fragment, such as "https://mirror.corp.example/e2e"');
  }
  return `${host.origin}${host.pathname.replace(/\/+$/, '')}${new URL(url).pathname}`;
}

export async function installBrowsers(names: readonly BrowserName[], { log, signal = new AbortController().signal, env, headed }: InstallContext): Promise<void> {
  for (const name of names) {
    const pinned = browserBuild(name, env, headed);
    if (pinned === undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', unsupportedPlatform(name));
    const build = { ...pinned, url: downloadUrl(pinned.url, env) };
    try {
      await installOnce(build, log, signal);
    } catch (cause) {
      if (signal.aborted) throw new EngineError('CANCELLED', 'browser install cancelled', { retryable: false, cause });
      throw new InfrastructureError('BROWSER_INSTALL_FAILED', installFailure(name, build, env, cause), { cause });
    }
  }
}

function errorCode(value: unknown): string {
  const code = (value as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : '';
}

function installCauseHint(build: BrowserBuild, env: Env, cause: unknown, proxied: boolean): string {
  const details = [
    message(cause),
    cause instanceof Error && cause.cause instanceof Error ? cause.cause.message : '',
    errorCode(cause),
    cause instanceof Error ? errorCode(cause.cause) : '',
  ].join(' ');
  const cacheDir = path.dirname(build.directory);
  if (/(?:UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|unable to verify the first certificate|self-signed certificate)/i.test(details)) {
    return '; if behind a corporate proxy or TLS inspection, set NODE_USE_SYSTEM_CA=1 (or NODE_EXTRA_CA_CERTS=<ca.pem>) or set E2E_DOWNLOAD_HOST to an internal mirror';
  }
  if (/(?:CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID)/i.test(details)) {
    return '; check your system clock, the server TLS certificate, or the E2E_DOWNLOAD_HOST hostname';
  }
  if (/\bENOSPC\b/.test(details)) {
    return `; free disk space in ${cacheDir} or set E2E_BROWSERS_PATH to another directory`;
  }
  if (/\b(?:EACCES|EPERM|EBUSY)\b/.test(details)) {
    return `; check write permissions on ${cacheDir} (close running browsers or exclude it from antivirus if locked), or set E2E_BROWSERS_PATH to a writable directory`;
  }
  if (/\bspawn tar ENOENT\b/i.test(details)) {
    return '; install tar or ensure it is on PATH';
  }
  if (/(?:SHA-256|truncated|ended after \d+ of \d+ bytes)/i.test(details)) {
    return '; the download may have been cut short or altered by a proxy: retry or check E2E_DOWNLOAD_HOST';
  }
  if (
    !proxied &&
    !env['E2E_DOWNLOAD_HOST'] &&
    /(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|HTTP 403|HTTP 407)/i.test(details)
  ) {
    return '; check network access or set E2E_DOWNLOAD_HOST to an internal mirror';
  }
  return '';
}

function installFailure(name: BrowserName, build: BrowserBuild, env: Env, cause: unknown): string {
  const nested = cause instanceof Error && cause.cause instanceof Error ? ` (${cause.cause.message})` : '';
  const proxied = Boolean((env['HTTPS_PROXY'] || env['https_proxy']) && !env['NODE_USE_ENV_PROXY']);
  const proxyHint = proxied ? '; set NODE_USE_ENV_PROXY=1 to download through HTTPS_PROXY' : '';
  const causeHint = installCauseHint(build, env, cause, proxied);
  return `installing ${build.title} from ${build.url} failed: ${message(cause)}${nested}${proxyHint}${causeHint}; run "npx @e2e-dev/web install ${name}" (pnpm: "pnpm exec e2e-web install ${name}") manually, then verify with "e2e doctor"`;
}

async function installOnce(build: BrowserBuild, log: (line: string) => void, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  for (let running = installing.get(build.directory); running !== undefined; running = installing.get(build.directory)) {
    await raceAbort(running.catch(() => undefined), signal, 'waiting for the browser install');
  }
  if (isComplete(build)) return;
  const install = installBuild(build, log, signal).finally(() => installing.delete(build.directory));
  installing.set(build.directory, install);
  await install;
}

async function installBuild(build: BrowserBuild, log: (line: string) => void, signal: AbortSignal): Promise<void> {
  const cache = path.dirname(build.directory);
  const stagingPrefix = `.${path.basename(build.directory)}-`;
  await mkdir(cache, { recursive: true });
  await removeStaleStaging(cache, stagingPrefix);
  const staging = await mkdtemp(path.join(cache, `${stagingPrefix}${String(process.pid)}-`));
  try {
    const archive = path.join(staging, 'archive');
    const staged = path.join(staging, 'browser');
    await download(build, archive, log, signal);
    if (build.sha256 !== undefined) await verifySha256(archive, build.sha256, signal);
    await (build.format === 'zip' ? extractZip : extractTar)(archive, staged, signal);
    if (!existsSync(path.join(staged, path.relative(build.directory, build.executable)))) throw new Error('the archive does not hold the browser executable');
    await writeFile(path.join(staged, COMPLETE_MARKER), '');
    await publish(build, staged, staging, signal);
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}

async function verifySha256(archive: string, expected: string, signal: AbortSignal): Promise<void> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(archive), hash, { signal });
  const actual = hash.digest('hex');
  if (actual !== expected) throw new Error(`the archive's SHA-256 is ${actual}, expected ${expected}`);
}

async function extractTar(archive: string, target: string, signal: AbortSignal): Promise<void> {
  await mkdir(target);
  await new Promise<void>((resolve, reject) => {
    const child = spawn('tar', ['--no-same-owner', '-xzf', archive, '-C', target], { stdio: ['ignore', 'ignore', 'pipe'], signal });
    let stderr = '';
    let failure: Error | undefined;
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-2_000);
    });
    child.once('error', (cause) => {
      failure = cause;
    });
    child.once('close', (code, termSignal) => {
      if (code === 0) resolve();
      else reject(failure ?? new Error(`tar exited (${termSignal ?? String(code)}): ${stderr.trim()}`));
    });
  });
}

async function removeStaleStaging(cache: string, prefix: string): Promise<void> {
  for (const name of await readdir(cache)) {
    if (!name.startsWith(prefix)) continue;
    const directory = path.join(cache, name);
    const modified = await stat(directory).then(({ mtimeMs }) => mtimeMs, () => Infinity);
    if (Date.now() - modified > STALE_STAGING_MS) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function publish(build: BrowserBuild, staged: string, staging: string, signal: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      await publishLocked(build, staged, path.join(staging, `replaced-${String(attempt)}`), signal);
      break;
    } catch (cause) {
      signal.throwIfAborted();
      if (isComplete(build)) return;
      if (attempt === PUBLISH_ATTEMPTS) throw cause;
      await sleep(100 * 2 ** attempt, signal);
    }
  }
  signal.throwIfAborted();
}

async function publishLocked(build: BrowserBuild, staged: string, replaced: string, signal: AbortSignal): Promise<void> {
  const lock = path.join(path.dirname(build.directory), `.${path.basename(build.directory)}.lock`);
  let held = claimLock(lock);
  while (held === undefined) {
    if (isComplete(build)) return;
    breakStaleLock(lock, `${replaced}.lock`);
    await sleep(LOCK_POLL_MS, signal);
    held = claimLock(lock);
  }
  try {
    if (isComplete(build)) return;
    if (existsSync(build.directory)) renameSync(build.directory, replaced);
    renameSync(staged, build.directory);
  } finally {
    if (isSameFile(statSync(lock, { throwIfNoEntry: false }), held)) rmSync(lock, { force: true });
  }
}

function claimLock(lock: string): Stats | undefined {
  let file: number;
  try {
    file = openSync(lock, 'wx');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw cause;
  }
  try {
    return fstatSync(file);
  } finally {
    closeSync(file);
  }
}

function breakStaleLock(lock: string, aside: string): void {
  const stale = statSync(lock, { throwIfNoEntry: false });
  if (stale === undefined || Date.now() - stale.mtimeMs <= STALE_LOCK_MS) return;
  try {
    renameSync(lock, aside);
    if (!isSameFile(statSync(aside), stale)) linkSync(aside, lock);
  } catch (cause) {
    const { code } = cause as NodeJS.ErrnoException;
    if (code !== 'ENOENT' && code !== 'EEXIST') throw cause;
  }
}

function isSameFile(found: Stats | undefined, expected: Stats): boolean {
  return found?.ino === expected.ino && found.mtimeMs === expected.mtimeMs;
}

class HttpError extends Error {
  readonly retryable: boolean;

  constructor(status: number) {
    super(`HTTP ${String(status)}`);
    this.retryable = status === 408 || status === 429 || status >= 500;
  }
}

async function download(build: BrowserBuild, target: string, log: (line: string) => void, signal: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fetchArchive(build, target, log, signal);
      return;
    } catch (cause) {
      signal.throwIfAborted();
      if (attempt === DOWNLOAD_ATTEMPTS || (cause instanceof HttpError && !cause.retryable)) throw cause;
      log(`Downloading ${build.title} failed (${message(cause)}); trying again...`);
      await sleep(1_000 * attempt, signal);
    }
  }
}

async function fetchArchive(build: BrowserBuild, target: string, log: (line: string) => void, signal: AbortSignal): Promise<void> {
  const response = await fetch(build.url, { signal });
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new HttpError(response.status);
  }
  const encoded = (response.headers.get('content-encoding') ?? 'identity').trim().toLowerCase() !== 'identity';
  const total = encoded ? 0 : Number(response.headers.get('content-length') ?? 0);
  let received = 0;
  let nextTenth = 1;
  const report = async function* (chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    for await (const chunk of chunks) {
      received += chunk.length;
      const tenth = total > 0 ? Math.floor((received / total) * 10) : 0;
      if (tenth >= nextTenth) {
        log(`${build.title}: ${String(tenth * 10)}% of ${String(Math.round(total / BYTES_PER_MIB))} MiB`);
        nextTenth = tenth + 1;
      }
      yield chunk;
    }
    if (total > 0 && received !== total) throw new Error(`the download ended after ${String(received)} of ${String(total)} bytes`);
  };
  await pipeline(response.body, report, createWriteStream(target), { signal });
}
