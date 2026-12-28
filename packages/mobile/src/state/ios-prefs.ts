import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import { invalidState } from '../support.ts';
import {
  isEnoent,
  isValidPlistName,
  MAX_STATE_UNCOMPRESSED_BYTES,
} from './codec.ts';
import { commandFailure, type CommandExecOptions, type StateCommandRunner } from './runner.ts';

const EMPTY_PLIST = /<dict\s*\/>\s*<\/plist>/;

interface IosPrefsDir {
  readonly prefsDir: string;
  readonly exists: boolean;
}

function resolveSafeIosPrefsDir(containerDir: string): IosPrefsDir | undefined {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync.native(containerDir);
  } catch {
    return undefined;
  }
  const prefsDir = path.join(canonicalRoot, 'Library', 'Preferences');
  for (const dir of [path.dirname(prefsDir), prefsDir]) {
    try {
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    } catch (cause) {
      return isEnoent(cause) ? { prefsDir, exists: false } : undefined;
    }
  }
  let canonicalPrefs: string;
  try {
    canonicalPrefs = realpathSync.native(prefsDir);
  } catch {
    return undefined;
  }
  if (!canonicalPrefs.startsWith(`${canonicalRoot}${path.sep}`)) return undefined;
  return { prefsDir: canonicalPrefs, exists: true };
}

function isSafeIosPlistFile(plistPath: string): boolean {
  try {
    const stat = lstatSync(plistPath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch (cause) {
    return isEnoent(cause);
  }
}

function listContainerPlists(resolved: IosPrefsDir, primaryPlistName: string): Set<string> {
  const names = new Set<string>();
  const primaryPath = path.join(resolved.prefsDir, primaryPlistName);
  if (isSafeIosPlistFile(primaryPath)) names.add(primaryPlistName);
  if (!resolved.exists) return names;
  for (const name of readdirSync(resolved.prefsDir)) {
    if (!isValidPlistName(name)) continue;
    if (isSafeIosPlistFile(path.join(resolved.prefsDir, name))) names.add(name);
  }
  return names;
}

export async function validatePlistMap(
  plists: ReadonlyMap<string, Buffer>,
  label: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  for (const [name, plist] of plists) {
    if (plist.length === 0) {
      throw invalidState(`${label} (${name}) is empty`);
    }
    const lint = await runner.execWithStdin('plutil', ['-lint', '-s', '-'], plist, options);
    if (lint.exitCode !== 0) {
      throw invalidState(`${label} (${name}) is not a valid plist`);
    }
  }
}

export async function exportIosContainerPreferences(
  udid: string,
  containerDir: string,
  primaryPlistName: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
  limits?: {
    readonly maxUncompressedBytes?: number;
    readonly onUncompressedBytes?: (bytes: number) => void;
  },
): Promise<Map<string, Buffer>> {
  const exported = new Map<string, Buffer>();
  const resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) return exported;
  const names = listContainerPlists(resolved, primaryPlistName);
  let remaining = limits?.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
  let exportedBytes = 0;
  for (const name of names) {
    const plistPath = path.join(resolved.prefsDir, name);
    if (!isSafeIosPlistFile(plistPath)) continue;
    const result = await runner.execBuffer(
      'xcrun',
      ['simctl', 'spawn', udid, 'defaults', 'export', plistPath, '-'],
      { ...options, maxBytes: Math.max(1024, remaining) },
    );
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim();
      if (/does not exist|not found/i.test(detail)) continue;
      throw commandFailure(`could not export iOS preferences "${name}" on simulator ${udid}`, result.stderr);
    }
    if (result.stdout.length === 0 || EMPTY_PLIST.test(result.stdout.toString('utf8'))) continue;
    if (result.stdout.length > remaining) {
      throw new EngineError('ENGINE_FAILURE', `iOS preferences (${name}) exceeds the session state limit`, {
        retryable: false,
      });
    }
    exported.set(name, result.stdout);
    remaining -= result.stdout.length;
    exportedBytes += result.stdout.length;
  }
  limits?.onUncompressedBytes?.(exportedBytes);
  return exported;
}

export async function importIosContainerPreferences(
  udid: string,
  containerDir: string,
  capturedPlists: ReadonlyMap<string, Buffer>,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  if (capturedPlists.size === 0) return;
  let resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) {
    throw invalidState('iOS container Library/Preferences is not a safe directory');
  }
  if (!resolved.exists) {
    const canonicalRoot = realpathSync.native(containerDir);
    let current = canonicalRoot;
    let restoredLibMode: { readonly dir: string; readonly mode: number } | undefined;
    try {
      for (const segment of ['Library', 'Preferences']) {
        const next = path.join(current, segment);
        let stat;
        try {
          stat = lstatSync(next);
        } catch (cause) {
          if (isEnoent(cause)) {
            mkdirSync(next, { mode: 0o755 });
            current = next;
            continue;
          }
          throw cause;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw invalidState('iOS container Library/Preferences is not a safe directory');
        }
        if (segment === 'Library' && (stat.mode & 0o700) !== 0o700) {
          restoredLibMode = { dir: next, mode: stat.mode & 0o777 };
          chmodSync(next, (stat.mode & 0o777) | 0o700);
        }
        current = next;
      }
    } finally {
      if (restoredLibMode !== undefined) {
        chmodSync(restoredLibMode.dir, restoredLibMode.mode);
      }
    }
    resolved = resolveSafeIosPrefsDir(containerDir);
    if (resolved === undefined || !resolved.exists) {
      throw invalidState('iOS container Library/Preferences is not a safe directory');
    }
  }
  const prefsDir = resolved.prefsDir;
  for (const [name, plist] of capturedPlists) {
    const plistPath = path.join(prefsDir, name);
    if (!isSafeIosPlistFile(plistPath)) {
      throw invalidState(`iOS preference target "${name}" is not a regular file`);
    }
    const imported = await runner.execWithStdin('xcrun', ['simctl', 'spawn', udid, 'defaults', 'import', plistPath, '-'], plist, options);
    if (imported.exitCode !== 0) {
      throw commandFailure(`could not restore iOS preferences "${name}" on simulator ${udid}`, imported.stderr);
    }
  }
}

export async function clearIosContainerPreferences(
  udid: string,
  containerDir: string,
  primaryPlistName: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  const resolved = resolveSafeIosPrefsDir(containerDir);
  if (resolved === undefined) return;
  for (const staleName of listContainerPlists(resolved, primaryPlistName)) {
    const plistPath = path.join(resolved.prefsDir, staleName);
    if (!isSafeIosPlistFile(plistPath)) {
      throw invalidState(`iOS preference target "${staleName}" is not a regular file`);
    }
    const deleted = await runner.execText('xcrun', ['simctl', 'spawn', udid, 'defaults', 'delete', plistPath], options);
    if (deleted.exitCode !== 0 && !/does not exist|not found/i.test(deleted.stderr)) {
      throw commandFailure(`could not clear stale iOS preferences "${staleName}" on simulator ${udid}`, deleted.stderr);
    }
  }
}
