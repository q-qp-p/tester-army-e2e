/**
 * The browsers the engine installs itself: one pinned Chrome for Testing (its
 * headless shell for a headless run) and one pinned Firefox per host, downloaded once into a per-user cache, checked
 * against a pinned SHA-256, and shared by every project and process.
 */

import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { ConfigurationError } from '@e2e-dev/core/engine';
import { buildFor, buildName, cacheRoot, downloadAndExtract, installDir, installedExecutableIn, PINNED_VERSIONS, type BrowserName, type BuildLookup } from './builds.ts';
import { holdInstallLock } from './lock.ts';

export type { BrowserName } from './builds.ts';

/** What an install reads, reports to, and is cancelled by. */
export interface InstallOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** One line of progress per call. */
  readonly log: (line: string) => void;
  readonly signal: AbortSignal;
}

/** The pinned build's version, e.g. '158.0.8127.107'. */
export function pinnedVersion(browser: BrowserName): string {
  return PINNED_VERSIONS[browser];
}

/** This host's cache root under `env`. */
function rootFor(env: Readonly<Record<string, string | undefined>>): string {
  return cacheRoot(env, { platform: process.platform, homedir: homedir(), cwd: process.cwd() });
}

/** This host's pinned build of `browser` for a headed or headless run, or a message saying it has none. */
function hostBuild(browser: BrowserName, headed: boolean): BuildLookup {
  return buildFor(buildName(browser, headed), process.platform, process.arch);
}

/** Absolute path of the pinned build's executable when installed (complete, verified), else undefined. Read-only. */
export function installedExecutable(browser: BrowserName, headed: boolean, env: Readonly<Record<string, string | undefined>>): string | undefined {
  const lookup = hostBuild(browser, headed);
  return 'build' in lookup ? installedExecutableIn(rootFor(env), lookup.build) : undefined;
}

/** Installs the pinned build when it is missing and returns its executable. Concurrent callers (processes too) share one download via a lock file. */
export async function ensureBrowser(browser: BrowserName, headed: boolean, options: InstallOptions): Promise<string> {
  const lookup = hostBuild(browser, headed);
  if (!('build' in lookup)) throw new ConfigurationError('INVALID_CONFIG', lookup.unsupported);
  const { build } = lookup;
  const root = rootFor(options.env);
  const ready = installedExecutableIn(root, build);
  if (ready !== undefined) return ready;
  mkdirSync(root, { recursive: true });
  const release = await holdInstallLock(
    path.join(root, `.${build.browser}-${build.version}.lock`),
    () => options.log(`waiting for another process to install ${build.product} ${build.version}`),
    options.signal,
  );
  try {
    // Another process may have finished it while this one waited.
    return installedExecutableIn(root, build) ?? (await downloadAndExtract(build, root, options));
  } finally {
    release();
  }
}

/** For `e2e doctor`: read-only; never downloads. pass when installed, warn when it would be downloaded on the first run, fail when this platform has no pinned build. */
export function describeBrowser(
  browser: BrowserName,
  headed: boolean,
  env: Readonly<Record<string, string | undefined>>,
): { readonly status: 'pass' | 'warn' | 'fail'; readonly message: string } {
  const lookup = hostBuild(browser, headed);
  if (!('build' in lookup)) return { status: 'fail', message: lookup.unsupported };
  const { build } = lookup;
  const root = rootFor(env);
  const executable = installedExecutableIn(root, build);
  if (executable !== undefined) return { status: 'pass', message: `${build.product} ${build.version} is installed at ${executable}` };
  return {
    status: 'warn',
    message: `${build.product} ${build.version} is not installed; the first run downloads it (${build.platform}, ${Math.round(build.size / 1_000_000)} MB) into ${installDir(root, build)}`,
  };
}
