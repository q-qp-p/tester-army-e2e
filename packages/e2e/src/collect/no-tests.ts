
import { existsSync } from 'node:fs';
import path from 'node:path';
import { suggestionNote } from '@e2e-dev/core/lib/internal/suggest';
import { staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { sameTests } from '../config/targets.ts';
import { excludingEntry, targetGlobLists, type Collection, type CollectedTest } from './collect.ts';
import { redactTag } from './registry.ts';
import type { Selection, SelectionFilters, Shard, TagMode, TestTargetPair } from './select.ts';

export const FILTERED_REASON = {
  file: 'file not selected by a positional argument',
  selection: 'file not in selection.include',
  line: 'not declared at a line a positional named',
  focus: 'not focused by .only',
  tags: 'tag filter did not match',
  excludedTag: 'carries an excluded tag',
  grep: 'title does not match --grep',
  grepInvert: 'title matches --grep-invert',
  targetGrep: 'excluded by target grep or grepInvert',
  lastFailed: 'did not fail in the last run',
  shard: 'outside the shard',
} as const;

const MAX_NAMED_FILES = 3;

export function nameFiles(files: readonly string[]): string {
  const shown = files.slice(0, MAX_NAMED_FILES).join(', ');
  const rest = files.length - MAX_NAMED_FILES;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

function suggestedGlob(files: readonly string[], suffix: string): string {
  const dirs = new Set(files.map((file) => (file.includes('/') ? file.slice(0, file.indexOf('/')) : '')));
  const [only] = dirs;
  return dirs.size === 1 && only !== undefined && only !== '' ? `${only}/**/*${suffix}` : `**/*${suffix}`;
}

function existingOutsideGlobNote(projectRoot: string, positional: string, globsLabel: string, globs: string): string {
  const candidate = positional.replace(/:[1-9]\d*$/u, '');
  if (candidate === '' || !existsSync(path.resolve(projectRoot, candidate))) return '';
  return ` (exists, but does not match ${globsLabel}: ${globs})`;
}

function testsSetting(own: readonly string[], targetCount: number): string {
  if (own.length === 0) return 'tests in the config';
  const onTargets = `${own.length === 1 ? 'target' : 'targets'} ${own.map((name) => `"${name}"`).join(', ')}`;
  if (own.length === targetCount) return `tests on ${onTargets}`;
  return `tests in the config or on ${onTargets}`;
}

export function emptyTargetNotices(selection: Selection): string[] {
  if (!selection.pairs.some((pair) => pair.test.kind === 'test')) return [];
  return selection.perTarget
    .filter(({ pairs }) => !pairs.some((pair) => pair.test.kind === 'test'))
    .map(({ target }) => `target "${target.name}" has no matching tests`);
}

export function describeNoTests(
  collection: Collection,
  config: ResolvedConfig,
  targets: readonly ResolvedTarget[],
  filters: SelectionFilters,
  pairs: readonly TestTargetPair[],
  shardCount: (pairs: readonly TestTargetPair[]) => number,
): string {
  const { files, nearMisses, unmatchedPositionals, tests } = collection;
  const discovered = files.map((file) => file.file);
  const lists = targetGlobLists(config.targets);
  const globsLabel = lists.length === 1 ? 'the config globs' : "the targets' tests globs";
  const exclusions = new Map(
    unmatchedPositionals.map((positional) => [
      positional,
      lists.map((list) => excludingEntry(config.projectRoot, list.tests, positional)).find((entry) => entry !== undefined),
    ]),
  );
  const excludedNote = (positional: string): string => {
    const entry = exclusions.get(positional);
    return entry === undefined ? '' : ` (excluded by the tests entry ${JSON.stringify(entry)})`;
  };
  const excluded = unmatchedPositionals.filter((positional) => exclusions.get(positional) !== undefined);
  if (discovered.length === 0 && excluded.length > 0) {
    return `no test file matched ${excluded.map((positional) => `${positional}${excludedNote(positional)}`).join(', ')}; ${globsLabel} discovered no file`;
  }
  if (discovered.length === 0) {
    const globs = [...new Set(lists.flatMap((list) => list.tests))].map((glob) => `"${glob}"`).join(', ');
    const where = `no test file matched ${globs} under ${config.projectRoot}`;
    const own = lists.filter((list) => !sameTests(list.tests, config.tests)).flatMap((list) => list.targets);
    const setting = testsSetting(own, config.targets.length);
    const javascript = ['.e2e.js', '.e2e.mjs'].find((suffix) => nearMisses.length > 0 && nearMisses.every((file) => file.endsWith(suffix)));
    if (javascript !== undefined) {
      const glob = own.length === 0 ? `a glob such as "${suggestedGlob(nearMisses, javascript)}"` : 'a glob that matches';
      return `${where}; found ${nameFiles(nearMisses)}, which the pattern does not match: set ${setting} to ${glob}`;
    }
    const typescript = ['.e2e.ts', '.e2e.mts', '.e2e.tsx'].find((suffix) => nearMisses.length > 0 && nearMisses.every((file) => file.endsWith(suffix)));
    if (typescript !== undefined) {
      const glob = own.length === 0 ? `"${suggestedGlob(nearMisses, typescript)}"` : 'a glob that matches';
      return `${where}; found ${nameFiles(nearMisses)}, which the pattern does not match: set ${setting} to ${glob}`;
    }
    if (nearMisses.length > 0) {
      return `${where}; found ${nameFiles(nearMisses)}, which the pattern does not match: rename to *.e2e.ts, or set ${setting} to a glob that matches`;
    }
    return `${where}; create a test file such as tests/example.e2e.ts, or set ${setting}`;
  }
  if (!files.some((file) => file.selected) && unmatchedPositionals.length > 0) {
    const globs = [...new Set(lists.flatMap((list) => list.tests))].map((glob) => `"${glob}"`).join(', ');
    const baseNames = discovered.map((file) => file.slice(file.lastIndexOf('/') + 1));
    const named = unmatchedPositionals
      .map(
        (positional) =>
          `${positional}${excludedNote(positional) || existingOutsideGlobNote(config.projectRoot, positional, globsLabel, globs) || suggestionNote(positional, discovered) || suggestionNote(positional, baseNames)}`,
      )
      .join(', ');
    return `no test file matched ${named}; ${globsLabel} discovered ${nameFiles(discovered)}`;
  }
  if (tests.length === 0) {
    const named = nameFiles(discovered);
    return `${named} registered no tests; import { test } from 'e2e' (or from the engine package) and call test() at the top level of the module`;
  }
  const reasons = new Map<string, Set<string>>();
  const count = (reason: string, test: CollectedTest): void => {
    const ids = reasons.get(reason) ?? new Set<string>();
    ids.add(test.id);
    reasons.set(reason, ids);
  };
  const secrets = staticSecretLedger(config.allSecrets);
  const declaredTags = [...new Set(pairs.flatMap(({ test }) => test.tags.filter((tag) => test.matchesOriginalTag?.(tag) ?? true)))];
  const nameTag = (tag: string): string => {
    const label = redactTag(tag, secrets);
    if (declaredTags.includes(tag) || pairs.some(({ test }) => test.matchesOriginalTag?.(tag))) return label;
    const suggestion = label === tag ? suggestionNote(tag, declaredTags) : '';
    return label + (suggestion || ' (no test declares it)');
  };
  const tagFilter =
    filters.tags === undefined || filters.tags.length === 0
      ? undefined
      : describeTagFilter(filters.tags.map(nameTag).join(', '), filters.tagMode ?? 'any');
  const grep = filters.grep !== undefined && filters.grep.length > 0 ? filters.grep : undefined;
  const grepInvert = filters.grepInvert !== undefined && filters.grepInvert.length > 0 ? filters.grepInvert : undefined;
  const which = `target${targets.length === 1 ? '' : 's'} ${targets.map((target) => `"${target.name}"`).join(', ')}`;
  const filterNames = new Map<string, string | undefined>([
    [FILTERED_REASON.line, describeLines(collection)],
    [FILTERED_REASON.tags, tagFilter],
    [FILTERED_REASON.excludedTag, filters.excludeTags === undefined ? undefined : `carry one of the excluded tags ${filters.excludeTags.map(nameTag).join(', ')}`],
    [FILTERED_REASON.grep, grep === undefined ? undefined : `have titles matching none of ${grep.join(', ')}`],
    [FILTERED_REASON.grepInvert, grepInvert === undefined ? undefined : `have titles matching ${grepInvert.join(', ')}`],
    [FILTERED_REASON.targetGrep, `left out by the grep or grepInvert of ${which}`],
    [
      FILTERED_REASON.lastFailed,
      filters.lastFailed === undefined ? undefined : `${FILTERED_REASON.lastFailed}${filters.lastFailed.size === 0 ? ', which had no failures' : ''}`,
    ],
    [FILTERED_REASON.shard, filters.shard === undefined ? undefined : describeShard(filters.shard, shardCount(pairs))],
  ]);
  for (const pair of pairs) {
    if (pair.disposition === 'run' && pair.test.kind === 'test') continue;
    if (pair.test.kind === 'setup') {
      count('setup tests, which run only for the sessions selected tests need', pair.test);
      continue;
    }
    switch (pair.skip?.cause) {
      case 'explicit':
        count('skipped explicitly', pair.test);
        break;
      case 'fixme':
        count('marked fixme', pair.test);
        break;
      case 'todo':
        count('marked todo', pair.test);
        break;
      case 'platform-unavailable':
        count(`declare platforms other than ${pair.target.platform}`, pair.test);
        break;
      case 'target-unavailable':
        count(`declare targets other than ${pair.target.name}`, pair.test);
        break;
      case 'filtered':
        count(filterNames.get(pair.skip.reason) ?? pair.skip.reason, pair.test);
        break;
      default:
        count('unselected', pair.test);
    }
  }
  const paired = new Set(pairs.map((pair) => pair.test.id));
  for (const test of tests) {
    if (!paired.has(test.id)) count(`in files outside the tests globs of ${which}`, test);
  }
  const summary = [...reasons].map(([reason, ids]) => `${ids.size} ${reason}`).join(', ');
  return `${tests.length} tests were collected but none is runnable: ${summary}`;
}

function describeShard(shard: Shard, items: number): string {
  return `fall outside shard ${shard.index}/${shard.total} (${items} ${items === 1 ? 'test' : 'tests'} split across ${shard.total} shards)`;
}

function describeLines(collection: Collection): string | undefined {
  const missed = collection.files.flatMap((file) => {
    if (file.lines === undefined) return [];
    const declared = file.declaredLines ?? [];
    const misses = file.lines.filter((line) => !declared.includes(line));
    if (misses.length === 0) return [];
    const where =
      declared.length === 0 ? 'the file declares no test itself' : `declared at ${declared.length === 1 ? 'line' : 'lines'} ${declared.join(', ')}`;
    return [`${misses.map((line) => `${file.file}:${line}`).join(', ')} ${misses.length === 1 ? 'names' : 'name'} no test (${where})`];
  });
  return missed.length === 0 ? undefined : `${FILTERED_REASON.line}: ${missed.join('; ')}`;
}

function describeTagFilter(named: string, tagMode: TagMode): string {
  return tagMode === 'all' ? `do not carry all of the tags ${named}` : `carry none of the tags ${named}`;
}
