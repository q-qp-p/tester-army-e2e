/**
 * The pinned browser builds, where each one is cached, and how one is
 * downloaded, checked, and unpacked. Module-private to the installer:
 * `index.ts` is the surface, and tests reach this module directly to drive a
 * download from a local server with a build record of their own.
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { InfrastructureError, isE2EError } from '@e2e-dev/core/engine';

/** A browser the engine installs a pinned build of. */
export type BrowserName = 'chromium' | 'firefox';

/**
 * A pinned build: a browser, and for Chromium which program. A headless run
 * takes `chrome-headless-shell`, as Playwright's does: full Chrome runs
 * AppKit even with `--headless`, and on macOS its main thread is killed
 * (`EXC_GUARD`) while it posts native accessibility notifications, a few
 * seconds into some launches.
 */
export type BuildName = 'chromium' | 'chromium-headless-shell' | 'firefox';

/** How a build's archive is unpacked. */
type ArchiveKind = 'zip' | 'tar.xz' | 'dmg';

/** One pinned build for one host: where it comes from, its checksum, and where its executable lands. */
export interface BuildRecord {
  /** Names its install directory, lock, and leftovers in the cache. */
  readonly browser: BuildName;
  /** The product's name as messages print it. */
  readonly product: string;
  readonly version: string;
  /** The upstream platform label, for messages. */
  readonly platform: string;
  readonly url: string;
  /** Lowercase hex SHA-256 of the archive at `url`. */
  readonly sha256: string;
  /** The archive's size in bytes, for messages. */
  readonly size: number;
  readonly archive: ArchiveKind;
  /** The executable's path inside the install directory, `/`-separated. */
  readonly executable: string;
  /** For a disk image: the app bundle at the image's root that is copied out. */
  readonly bundle?: string;
}

/** A host's build of a browser, or why this host has none. */
export type BuildLookup = { readonly build: BuildRecord } | { readonly unsupported: string };

/** Pinned versions. A bump re-pins every URL, size, and hash below, the headless shell's too. */
export const PINNED_VERSIONS: Readonly<Record<BrowserName, string>> = {
  chromium: '158.0.8127.107',
  firefox: '161.0.1',
};

const CHROME = 'Chrome for Testing';
const HEADLESS_SHELL = 'Chrome for Testing headless shell';
const FIREFOX = 'Firefox';

/** A Chrome for Testing `chrome` build, which a headed run takes, for one upstream platform. */
function chromeBuild(platform: string, sha256: string, size: number, executable: string): BuildRecord {
  const version = PINNED_VERSIONS.chromium;
  return {
    browser: 'chromium',
    product: CHROME,
    version,
    platform,
    url: `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-${platform}.zip`,
    sha256,
    size,
    archive: 'zip',
    executable: `chrome-${platform}/${executable}`,
  };
}

/** The Linux Firefox release tarball for one upstream platform. */
function firefoxLinux(platform: string, sha256: string, size: number): BuildRecord {
  const version = PINNED_VERSIONS.firefox;
  return {
    browser: 'firefox',
    product: FIREFOX,
    version,
    platform,
    url: `https://archive.mozilla.org/pub/firefox/releases/${version}/${platform}/en-US/firefox-${version}.tar.xz`,
    sha256,
    size,
    archive: 'tar.xz',
    executable: 'firefox/firefox',
  };
}

const MAC_CHROME = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

/** A Chrome for Testing `chrome-headless-shell` build, the same version as `chrome`, for one upstream platform. */
function headlessShellBuild(platform: string, sha256: string, size: number, executable = 'chrome-headless-shell'): BuildRecord {
  const version = PINNED_VERSIONS.chromium;
  return {
    browser: 'chromium-headless-shell',
    product: HEADLESS_SHELL,
    version,
    platform,
    url: `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-headless-shell-${platform}.zip`,
    sha256,
    size,
    archive: 'zip',
    executable: `chrome-headless-shell-${platform}/${executable}`,
  };
}

/** The universal macOS Firefox disk image, one build for both architectures. */
const FIREFOX_MAC: BuildRecord = {
  browser: 'firefox',
  product: FIREFOX,
  version: PINNED_VERSIONS.firefox,
  platform: 'mac',
  url: `https://archive.mozilla.org/pub/firefox/releases/${PINNED_VERSIONS.firefox}/mac/en-US/Firefox%20${PINNED_VERSIONS.firefox}.dmg`,
  sha256: 'ca0d765e5c4bbf95015aafedafcbfb3a5dfd610cbf3287d84f84e82812e48956',
  size: 166_986_443,
  archive: 'dmg',
  executable: 'Firefox.app/Contents/MacOS/firefox',
  bundle: 'Firefox.app',
};

/** Every pinned build, by name and `<process.platform>-<process.arch>`. */
const BUILDS: Readonly<Record<BuildName, Readonly<Partial<Record<string, BuildRecord>>>>> = {
  chromium: {
    'darwin-arm64': chromeBuild('mac-arm64', 'e4d6b2ed13ff288fc7500bb6e7398a20c173e74457f8514c0fb930811952f300', 200_359_156, MAC_CHROME),
    'darwin-x64': chromeBuild('mac-x64', '49db2fdd120d18f9ca856ddffd1c99e4308ae839e52898c44e1652b0b65a686e', 213_038_890, MAC_CHROME),
    'linux-x64': chromeBuild('linux64', '6cd5523dce2a8fe69e1578f36602afcee2ddda3d89ca8030abe25d60929353f7', 208_053_173, 'chrome'),
    'linux-arm64': chromeBuild('linux-arm64', '18368baabebfa6cef247752a0c2778f431ed03c3940f64befea8b8fe2cee6d10', 205_800_827, 'chrome'),
    'win32-x64': chromeBuild('win64', 'd0a7815ae8a34213d3ebf1a212f012b19465d85d2d1518158e3fe27126214337', 215_816_316, 'chrome.exe'),
  },
  'chromium-headless-shell': {
    'darwin-arm64': headlessShellBuild('mac-arm64', '9ab7c86e4bee7ad5d0d6ae4eb7f23ebf82392cb404ed1e92664095bd152265e7', 105_065_585),
    'darwin-x64': headlessShellBuild('mac-x64', '342b6f94805bc36cfd19118e34991d8416956d79189cf027c6c1fd74d75b91b7', 111_826_542),
    'linux-x64': headlessShellBuild('linux64', 'a471489f6d63a8bf235009d2a74f4465e9adff3c79eb8620602775a284b999af', 132_004_236),
    'linux-arm64': headlessShellBuild('linux-arm64', 'efa5fb5763113b9ef27ca815ec53550e20626c033681a59a7f00bbbde7a59bcd', 129_988_285),
    'win32-x64': headlessShellBuild('win64', '8d16d67cab7cd6a45a90af8cb56446c02afad7e5d6f2e3741f026054607b7de8', 129_064_493, 'chrome-headless-shell.exe'),
  },
  firefox: {
    'darwin-arm64': FIREFOX_MAC,
    'darwin-x64': FIREFOX_MAC,
    'linux-x64': firefoxLinux('linux-x86_64', '9ea2b36e5d7e5d2b73893d632dee3a74a6d3f35216a2f609b938cb1a8f5f91e9', 91_149_568),
    'linux-arm64': firefoxLinux('linux-aarch64', '8823be72d0b519f73061d3010728d6eaf2be49ab5c28b310c59cd9efbd391a6d', 81_525_144),
  },
};

/** The build a run of `browser` takes: Chromium's headless shell unless the run is headed. */
export function buildName(browser: BrowserName, headed: boolean): BuildName {
  return browser === 'chromium' && !headed ? 'chromium-headless-shell' : browser;
}

/** The pinned build `name` for a host, or a message saying it has none and what to do instead. */
export function buildFor(name: BuildName, platform: NodeJS.Platform, arch: string): BuildLookup {
  const build = BUILDS[name][`${platform}-${arch}`];
  if (build !== undefined) return { build };
  const browser: BrowserName = name === 'firefox' ? 'firefox' : 'chromium';
  const product = name === 'chromium' ? CHROME : name === 'chromium-headless-shell' ? HEADLESS_SHELL : FIREFOX;
  const version = PINNED_VERSIONS[browser];
  if (browser === 'firefox' && platform === 'win32') {
    return {
      unsupported: `${product} ${version} has no build for Windows the engine can install (Mozilla ships Windows Firefox as an installer only); install Firefox and set executablePath to its firefox.exe`,
    };
  }
  return {
    unsupported: `${product} ${version} has no pinned build for ${platform}-${arch}; install ${browser === 'chromium' ? 'Chromium or Chrome' : 'Firefox'} and set executablePath to it`,
  };
}

/**
 * Where pinned builds are cached: `E2E_BIDI_BROWSERS_PATH` (absolute, or
 * relative to `cwd`), else the platform's per-user cache directory. `host`
 * is what it reads of the machine, passed in so tests can name any platform.
 */
export function cacheRoot(
  env: Readonly<Record<string, string | undefined>>,
  host: { readonly platform: NodeJS.Platform; readonly homedir: string; readonly cwd: string },
): string {
  const pathApi = host.platform === 'win32' ? path.win32 : path.posix;
  const override = env.E2E_BIDI_BROWSERS_PATH;
  if (override !== undefined && override !== '') return pathApi.resolve(host.cwd, override);
  if (host.platform === 'darwin') return pathApi.join(host.homedir, 'Library', 'Caches', 'e2e-bidi');
  if (host.platform === 'win32') {
    const local = env.LOCALAPPDATA;
    return pathApi.join(local !== undefined && local !== '' ? local : pathApi.join(host.homedir, 'AppData', 'Local'), 'e2e-bidi');
  }
  const xdg = env.XDG_CACHE_HOME;
  // The XDG spec ignores a relative value.
  return pathApi.join(xdg !== undefined && pathApi.isAbsolute(xdg) ? xdg : pathApi.join(host.homedir, '.cache'), 'e2e-bidi');
}

/** The directory one build installs into under `root`. */
export function installDir(root: string, build: BuildRecord): string {
  return path.join(root, `${build.browser}-${build.version}`);
}

/** Written into the install directory last, holding the archive's hash: without it the directory is not an install. */
const MARKER = '.complete';

/** The build's executable under `root` when its install is complete, else undefined. */
export function installedExecutableIn(root: string, build: BuildRecord): string | undefined {
  const dir = installDir(root, build);
  let marker: string;
  try {
    marker = readFileSync(path.join(dir, MARKER), 'utf8').trim();
  } catch {
    return undefined;
  }
  const executable = executableIn(dir, build);
  return marker === build.sha256 && existsSync(executable) ? executable : undefined;
}

/** The build's executable inside `dir`. */
function executableIn(dir: string, build: BuildRecord): string {
  return path.join(dir, ...build.executable.split('/'));
}

/**
 * Downloads `build` into `root`, checks its SHA-256, unpacks it into a
 * staging directory, moves that into place, and writes the marker last.
 * Returns the executable. The caller holds the build's install lock: this
 * removes what an earlier, killed install of the same build left behind.
 */
export async function downloadAndExtract(
  build: BuildRecord,
  root: string,
  { log, signal }: { readonly log: (line: string) => void; readonly signal: AbortSignal },
): Promise<string> {
  mkdirSync(root, { recursive: true });
  const prefix = `${build.browser}-${build.version}-`;
  await removeLeftovers(root, prefix, build);
  const id = randomUUID().slice(0, 8);
  const archive = path.join(root, `.download-${prefix}${id}.${build.archive}`);
  const staging = path.join(root, `.staging-${prefix}${id}`);
  const target = installDir(root, build);
  try {
    log(`downloading ${build.product} ${build.version} (${build.platform})`);
    await download(build, archive, signal);
    mkdirSync(staging);
    await unpack(build, archive, staging, path.join(root, `.mount-${prefix}${id}`), signal);
    if (!existsSync(executableIn(staging, build))) {
      throw new InfrastructureError('BROWSER_INSTALL_FAILED', `the archive from ${build.url} has no ${build.executable}`);
    }
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    writeFileSync(path.join(target, MARKER), build.sha256);
    const executable = executableIn(target, build);
    log(`installed ${build.product} ${build.version} at ${executable}`);
    return executable;
  } finally {
    rmSync(archive, { force: true });
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Removes the downloads and staging directories a killed install of one build left in `root`, and detaches the disk images it left attached. */
async function removeLeftovers(root: string, prefix: string, build: BuildRecord): Promise<void> {
  for (const name of readdirSync(root)) {
    if (name.startsWith(`.download-${prefix}`) || name.startsWith(`.staging-${prefix}`)) {
      rmSync(path.join(root, name), { recursive: true, force: true });
    } else if (name.startsWith(`.mount-${prefix}`)) {
      await detach(path.join(root, name), build);
    }
  }
}

/**
 * Detaches the disk image attached at `mountPoint`, if one is, and removes
 * the mount point. Never cut short: an image left attached holds the mount
 * point. One that will not detach is left for the next install to try again,
 * never removed recursively, which would reach into the image.
 */
async function detach(mountPoint: string, build: BuildRecord): Promise<void> {
  await run('hdiutil', ['detach', mountPoint, '-force'], `unpack ${build.product} ${build.version}`, build).catch(() => undefined);
  try {
    rmdirSync(mountPoint);
  } catch {
    // Still attached, or gone already.
  }
}

/** The error an aborted install throws: the classified reason its owner aborted with, else `CANCELLED`. */
function cancelled(build: BuildRecord, signal: AbortSignal): Error {
  if (isE2EError(signal.reason)) return signal.reason;
  return new InfrastructureError('CANCELLED', `installing ${build.product} ${build.version} was cancelled`, { cause: signal.reason });
}

/** A failed install's error. */
function installFailed(message: string, cause?: unknown): InfrastructureError {
  return new InfrastructureError('BROWSER_INSTALL_FAILED', message, cause === undefined ? {} : { cause });
}

/** Streams `build.url` to `file`, hashing as it goes, and rejects when the hash is not the pinned one. */
async function download(build: BuildRecord, file: string, signal: AbortSignal): Promise<void> {
  const failed = (cause: unknown) =>
    signal.aborted ? cancelled(build, signal) : installFailed(`downloading ${build.product} ${build.version} from ${build.url} failed: ${errorText(cause)}`, cause);
  let response: Response;
  try {
    response = await fetch(build.url, { signal });
  } catch (cause) {
    throw failed(cause);
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    throw installFailed(`downloading ${build.product} ${build.version} from ${build.url} failed: HTTP ${response.status} ${response.statusText}`.trimEnd());
  }
  const hash = createHash('sha256');
  const reader = response.body.getReader();
  const out = await open(file, 'w');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      // One `write` can write less than the chunk; `writeFile` writes all of it, from where the last one ended.
      await out.writeFile(value);
    }
  } catch (cause) {
    await reader.cancel().catch(() => undefined);
    throw failed(cause);
  } finally {
    await out.close();
  }
  const actual = hash.digest('hex');
  if (actual !== build.sha256) {
    throw installFailed(
      `${build.product} ${build.version} from ${build.url} has SHA-256 ${actual}, expected ${build.sha256}; the download was corrupted or the file changed upstream`,
    );
  }
}

/** Unpacks the checked archive into `staging`; a disk image is attached at `mountPoint` while its bundle is copied out. */
async function unpack(build: BuildRecord, archive: string, staging: string, mountPoint: string, signal: AbortSignal): Promise<void> {
  const what = `unpack ${build.product} ${build.version}`;
  if (build.archive === 'zip') {
    if (process.platform === 'darwin') await run('ditto', ['-x', '-k', archive, staging], what, build, signal);
    else if (process.platform === 'win32') await run('tar', ['-xf', archive, '-C', staging], what, build, signal);
    else await run('unzip', ['-q', archive, '-d', staging], what, build, signal);
    return;
  }
  if (build.archive === 'tar.xz') {
    await run('tar', ['-xJf', archive, '-C', staging], what, build, signal);
    return;
  }
  const bundle = build.bundle ?? '';
  mkdirSync(mountPoint, { recursive: true });
  try {
    // The archive's SHA-256 is checked already; hdiutil's own checksum pass would read the image a second time.
    await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-noverify', '-mountpoint', mountPoint, archive], what, build, signal);
    await run('ditto', [path.join(mountPoint, bundle), path.join(staging, bundle)], what, build, signal);
  } finally {
    // After a failed or cancelled attach too, which can have attached the image before it ended.
    await detach(mountPoint, build);
  }
}

/** How long a cancelled unpacking tool may take to stop on SIGTERM before it is killed. */
const KILL_GRACE_MS = 5000;

/**
 * Runs one system tool to completion, rejecting with its stderr when it fails
 * and naming it when it is not on PATH. Settles only once the tool has exited,
 * cancelled too, so the caller never removes files the tool is still writing.
 */
function run(command: string, args: readonly string[], what: string, build: BuildRecord, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, ...(signal === undefined ? {} : { signal }) });
    let stderr = '';
    let failure: Error | undefined;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    // Node emits this for a tool that could not start, and as soon as it signals a cancelled one, before that one exits; `close` follows both.
    child.once('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') failure = installFailed(`${command} is not on PATH; it is needed to ${what}. Install ${command}, or set executablePath to a browser on this machine`, cause);
      else failure = installFailed(`${command} could not start to ${what}: ${cause.message}`, cause);
    });
    // A tool that ignores the cancel's SIGTERM is killed after a grace period; `close` still settles the promise, after it exited.
    let forceKill: NodeJS.Timeout | undefined;
    const escalate = (): void => {
      forceKill = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      forceKill.unref();
    };
    if (signal?.aborted === true) escalate();
    else signal?.addEventListener('abort', escalate, { once: true });
    child.once('close', (code, signalName) => {
      clearTimeout(forceKill);
      signal?.removeEventListener('abort', escalate);
      if (signal?.aborted === true) reject(cancelled(build, signal));
      else if (failure !== undefined) reject(failure);
      else if (code === 0) resolve();
      else reject(installFailed(`${command} failed to ${what} (exit ${code ?? signalName ?? 'unknown'})${stderr.trim() === '' ? '' : `: ${stderr.trim()}`}`));
    });
  });
}

/** A thrown value's message, with its cause's when it has one (fetch hides the network error there). */
function errorText(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);
  return cause.cause instanceof Error ? `${cause.message} (${cause.cause.message})` : cause.message;
}
