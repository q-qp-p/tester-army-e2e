import { readdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import picocolors from 'picocolors';
import { discoverConfig, loadConfigModule, missingConfigError } from '../config/load.ts';
import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import { visibleWidth } from '../report/format.ts';
import type { CacheCommand } from './cache-command.ts';
import { formatBytes } from './format-bytes.ts';

interface CacheOptions {
  readonly config?: string;
  readonly cacheDir?: string;
  readonly cwd?: string;
}

interface CacheEntrySummary {
  readonly name: string;
  readonly bytes: number;
  readonly createdAt: string;
  readonly actions: number;
  readonly truncated: boolean;
  readonly edited: boolean;
  readonly testId: string | undefined;
  readonly targetId: string | undefined;
}

interface CacheContents {
  readonly directory: string;
  readonly entries: readonly CacheEntrySummary[];
  readonly unreadable: readonly string[];
  readonly legacy: readonly string[];
  readonly backups: readonly string[];
  readonly replacing: readonly string[];
  readonly foreign: readonly string[];
  readonly removable: readonly string[];
}

export async function runCacheCommand(command: CacheCommand, options: CacheOptions = {}): Promise<number> {
  let directory: string;
  try {
    directory = await resolveCacheDirectory(options);
  } catch (cause) {
    process.stderr.write(`${redactError(errorMessage(cause))}\n`);
    return 2;
  }

  try {
    const contents = await readContents(directory);
    switch (command) {
      case 'ls':
        return list(contents);
      case 'stats':
        return stats(contents);
      case 'clear':
        return await clear(contents);
    }
  } catch (cause) {
    process.stderr.write(`replay cache at ${directory} could not be read: ${errorMessage(cause)}\n`);
    return 2;
  }
}

async function resolveCacheDirectory(options: CacheOptions): Promise<string> {
  const cwd = options.cwd ?? process.cwd();
  const discovered = discoverConfig(cwd, options.config);
  if (discovered.configPath === undefined) throw missingConfigError(cwd);
  const raw = await loadConfigModule(discovered.configPath);
  const [{ resolveConfig }, { preloadBuiltinReportersIfNeeded }] = await Promise.all([
    import('../config/resolve-run.ts'),
    import('../report/builtin.ts'),
  ]);
  await preloadBuiltinReportersIfNeeded();
  const config = resolveConfig(raw, {
    projectRoot: discovered.projectRoot,
    configPath: discovered.configPath,
    outputMode: 'inspect',
    env: process.env,
    cli: options.cacheDir === undefined ? {} : { cacheDir: options.cacheDir },
  });
  if (config.cache.store !== undefined) {
    throw new Error(
      'cache.store replaces the file store with a custom one; e2e cache reads files only, so inspect that store with its own tools',
    );
  }
  return config.cache.dir;
}

async function readContents(directory: string): Promise<CacheContents> {
  const { FileCacheStore, MAX_CACHE_WIRE_BYTES, storeFileKind } = await import('@e2e-dev/core/lib/cache/store');
  const { recordingTitle } = await import('@e2e-dev/core/lib/cache/recording-yaml');
  const store = new FileCacheStore({ directory, maxBytes: MAX_CACHE_WIRE_BYTES, writable: false });
  const entries: CacheEntrySummary[] = [];
  const unreadable: string[] = [];
  const legacy: string[] = [];
  const backups: string[] = [];
  const replacing: string[] = [];
  const foreign: string[] = [];
  const removable: string[] = [];

  let names: string[];
  try {
    names = await readdir(directory);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { directory, entries, unreadable, legacy, backups, replacing, foreign, removable };
    }
    throw cause;
  }
  for (const name of names.toSorted()) {
    const kind = storeFileKind(name);
    if (kind === undefined) {
      if (/^\.[a-f0-9]{16}\.lock$/u.test(name)) {
        process.stderr.write(`Cache writer lock ${name} in ${directory} blocks writes for this key. Remove it only after all writers exit.\n`);
      } else {
        foreign.push(name);
      }
      continue;
    }
    if (kind === 'backup') {
      backups.push(name);
      continue;
    }
    removable.push(name);
    if (kind === 'legacy') legacy.push(name);
    if (kind === 'replacing') replacing.push(name);
  }

  for (const { name, read } of await store.recordings()) {
    if (read.status !== 'hit') {
      unreadable.push(read.reason);
      continue;
    }
    const trace = read.entry.payload;
    entries.push({
      name,
      bytes: read.bytes,
      createdAt: read.entry.createdAt,
      actions: trace.actions.length,
      truncated: trace.truncated === true,
      edited: read.edited === true,
      testId: recordingTitle(trace.recordedFor),
      targetId: trace.recordedFor?.targetId,
    });
  }
  return { directory, entries, unreadable, legacy, backups, replacing, foreign, removable };
}

function list(contents: CacheContents): number {
  if (contents.entries.length === 0) {
    process.stdout.write(`no replay cache entries in ${contents.directory}\n`);
    warnAboutSkipped(contents);
    return 0;
  }
  const now = Date.now();
  const rows = contents.entries
    .toSorted(
      (left, right) =>
        (left.testId ?? '').localeCompare(right.testId ?? '') ||
        (left.targetId ?? '').localeCompare(right.targetId ?? '') ||
        left.createdAt.localeCompare(right.createdAt),
    )
    .map((entry) => [
      entry.testId ?? '-',
      entry.targetId ?? '-',
      formatAge(entry.createdAt, now),
      `${entry.actions}${entry.truncated ? ' (truncated)' : ''}`,
      `${entry.name}${entry.edited ? ' (edited)' : ''}`,
    ]);
  const header = ['TEST', 'TARGET', 'AGE', 'STEPS', 'FILE'];
  const widths = header.map((title, column) =>
    Math.max(visibleWidth(title), ...rows.map((row) => visibleWidth(row[column]!))),
  );
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, column) => (column === cells.length - 1 ? cell : cell + ' '.repeat(widths[column]! - visibleWidth(cell))))
      .join('  ')
      .trimEnd();
  process.stdout.write(`${picocolors.bold(line(header))}\n`);
  for (const row of rows) process.stdout.write(`${line(row)}\n`);
  warnAboutSkipped(contents);
  return 0;
}

function stats(contents: CacheContents): number {
  const bytes = contents.entries.reduce((total, entry) => total + entry.bytes, 0);
  const rows: [string, string][] = [
    ['directory', contents.directory],
    ['entries', String(contents.entries.length)],
    ['size', formatBytes(bytes)],
  ];
  const edited = contents.entries.filter((entry) => entry.edited).length;
  if (edited > 0) rows.push(['edited', String(edited)]);
  if (contents.unreadable.length > 0) rows.push(['unreadable', String(contents.unreadable.length)]);
  if (contents.legacy.length > 0) rows.push(['legacy', String(contents.legacy.length)]);
  if (contents.backups.length > 0) rows.push(['backups', String(contents.backups.length)]);
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, value] of rows) {
    process.stdout.write(`${label.padEnd(width)}  ${value}\n`);
  }
  warnAboutSkipped(contents);
  return 0;
}

async function clear(contents: CacheContents): Promise<number> {
  const removed = new Set<string>();
  const kept: string[] = [];
  for (const name of contents.removable) {
    try {
      await unlink(path.join(contents.directory, name));
      removed.add(name);
    } catch (cause) {
      const { code } = cause as NodeJS.ErrnoException;
      if (code !== 'ENOENT') kept.push(`${name} (${code ?? errorMessage(cause)})`);
    }
  }
  if (kept.length === 0 && contents.foreign.length === 0 && contents.backups.length === 0) await rmdir(contents.directory).catch(() => undefined);
  const edited = contents.entries.filter((entry) => entry.edited && removed.has(entry.name)).length;
  process.stdout.write(
    removed.size === 0 && kept.length === 0
      ? `no replay cache entries to clear in ${contents.directory}\n`
      : `cleared ${removed.size} file(s)${edited > 0 ? `, ${edited} of them edited by hand,` : ''} from ${contents.directory}\n`,
  );
  if (kept.length > 0) {
    process.stderr.write(`${kept.length} file(s) in ${contents.directory} could not be deleted and were left in place: ${kept.join(', ')}\n`);
  }
  if (contents.foreign.length > 0) warnAboutForeign(contents);
  warnAboutBackups(contents);
  return kept.length > 0 ? 2 : 0;
}

function warnAboutSkipped(contents: CacheContents): void {
  if (contents.unreadable.length > 0) {
    process.stderr.write(
      `${contents.unreadable.length} recording(s) in ${contents.directory} cannot be replayed. Fix or delete the affected files.\n${contents.unreadable.map((reason) => `  ${reason}`).join('\n')}\n`,
    );
  }
  if (contents.legacy.length > 0) {
    process.stderr.write(
      `${contents.legacy.length} JSON entr${contents.legacy.length === 1 ? 'y' : 'ies'} in ${contents.directory} came from an earlier release and no longer replay. Record those steps again and remove only the old JSON files\n`,
    );
  }
  if (contents.replacing.length > 0) {
    process.stderr.write(
      `Interrupted replacements in ${contents.directory} can block writes: ${contents.replacing.join(', ')}. After all writers exit, recover any edits and remove the leftover .replacing files to resume writes.\n`,
    );
  }
  if (contents.foreign.length > 0) warnAboutForeign(contents);
  warnAboutBackups(contents);
}

function warnAboutBackups(contents: CacheContents): void {
  if (contents.backups.length === 0) return;
  process.stderr.write(
    `Recovery backups in ${contents.directory} were left in place: ${contents.backups.join(', ')}. Review or recover their recording data, then delete the .bak files manually.\n`,
  );
}

function warnAboutForeign(contents: CacheContents): void {
  process.stderr.write(
    `${contents.foreign.length} file(s) in ${contents.directory} are not cache files and were left alone: ${contents.foreign.join(', ')}\n`,
  );
}

function formatAge(createdAt: string, now: number): string {
  const ms = now - Date.parse(createdAt);
  if (!Number.isFinite(ms)) return '-';
  if (ms < 60_000) return ms < 0 ? '0m' : '<1m';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

