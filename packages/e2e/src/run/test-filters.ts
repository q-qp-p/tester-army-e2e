import path from 'node:path';
import type { Collection } from '../collect/collect.ts';
import { consumedSessions, select, type Selection, type SelectionFilters, type TestExclusion, type TestTargetPair } from '../collect/select.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import { describeValue } from '@e2e-dev/core/lib/config/validate';
import { leaveWorkBehind } from '@e2e-dev/core/lib/internal/abandoned';
import { ConfigurationError, E2EError, errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { onDiskPath } from '@e2e-dev/core/lib/internal/paths';
import { collapseText } from '@e2e-dev/core/lib/internal/text';
import { budgetText, withAbort } from '@e2e-dev/core/lib/internal/time';
import { compareTests, type FilterOutcome, type ReportChanges, type ReportFilter } from '../report/build.ts';
import { ellipsize, filterDecision, shortCommit } from '../report/format.ts';
import { plural } from '../report/markdown-text.ts';
import { leftOutTests } from '../report/left-out.ts';
import type { TestFilter, TestFilterCandidate, TestFilterChanges, TestFilterContext } from '../run-types.ts';
import { findChanges, validateChangedSince } from './changes.ts';
import type { RunNotice } from './events.ts';
import { measureSinceLastRun, unchangedSinceLastRun, type SinceLastRun } from './since-last-run.ts';
import { staticOutputLedger } from '@e2e-dev/core/lib/run/secrecy';
import { relevanceBand } from './units.ts';

export type ChangeBase = { readonly kind: 'ref'; readonly ref: string } | { readonly kind: 'last-run' };

export function changeBase(options: { readonly changedSince?: unknown; readonly sinceLastRun?: unknown }): ChangeBase | undefined {
  validateChangedSince(options.changedSince);
  if (options.sinceLastRun !== undefined && typeof options.sinceLastRun !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `sinceLastRun must be a boolean, got ${describeValue(options.sinceLastRun)}`);
  }
  if (options.sinceLastRun === true && options.changedSince !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', '--since-last-run and --changed-since each name what the change is measured from; pass one');
  }
  if (options.sinceLastRun === true) return { kind: 'last-run' };
  return typeof options.changedSince === 'string' ? { kind: 'ref', ref: options.changedSince } : undefined;
}

export interface FilterSelectionOptions {
  readonly config: ResolvedRunConfig;
  readonly since: ChangeBase;
  readonly signal: AbortSignal;
  readonly notice: (notice: RunNotice) => void;
  readonly collection: Collection;
  readonly selectionFilters: SelectionFilters;
  readonly step?: TestFilterScope['step'] | undefined;
  readonly timeoutMs?: number | undefined;
}

interface FilteredSelection {
  readonly selection: Selection;
  readonly records: readonly ReportFilter[];
  readonly changes: ReportChanges | undefined;
  readonly relevance: ReadonlyMap<string, number>;
  readonly sinceLastRun?: SinceLastRun | undefined;
}

type FilterDecision = Omit<ReportFilter, 'excluded'>;

export interface TestFilterScope {
  readonly projectRoot: string;
  readonly changes: TestFilterChanges;
  readonly configFile: string | undefined;
  readonly secrets: ResolvedRunConfig['allSecrets'];
  readonly collectedIds: ReadonlySet<string>;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly notice: (notice: RunNotice) => void;
  readonly step: (name: string, work: () => Promise<FilterCall>) => Promise<FilterCall>;
}

type Scores = readonly (readonly [string, number])[];

type FilterCall =
  | { readonly outcome: 'answered'; readonly result: CheckedResult }
  | { readonly outcome: FilterOutcome; readonly note: string; readonly relevance: Scores };

interface AppliedTestFilters {
  readonly excluded: ReadonlyMap<string, TestExclusion>;
  readonly relevance: ReadonlyMap<string, number>;
  readonly decisions: readonly FilterDecision[];
}

interface CheckedResult {
  readonly exclude: readonly (readonly [string, string])[];
  readonly relevance: Scores;
  readonly note: string | undefined;
}

interface ThrownScores {
  readonly scores: Scores;
  readonly dropped?: string;
}

const MAX_FILTER_TEXT = 1024;

const MAX_QUOTED = 200;

const MAX_DROPPED = 300;

const RESULT_KEYS: ReadonlySet<string> = new Set(['exclude', 'relevance', 'note']);

const NO_RELEVANCE: ReadonlyMap<string, number> = new Map();

export const FILTER_TIMEOUT_MS = 300_000;

const NO_FILTERS = '--changed-since: the config has no filters, so every test runs';

const LAST_FAILED = '--last-failed: the tests the last run owes run without filters';

const SINCE_LAST_RUN_FILTER = 'since-last-run';

const UNCHANGED = 'no file changed since the test last passed';

function repoConfigFile(configPath: string, root: string): string | undefined {
  const relative = path.relative(root, path.join(onDiskPath(path.dirname(configPath)), path.basename(configPath)));
  if (relative === '' || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return undefined;
  return relative.split(path.sep).join('/');
}

export async function filterSelection(first: Selection, options: FilterSelectionOptions): Promise<FilteredSelection> {
  if (options.since.kind === 'ref') return filterSinceRef(first, options, options.since.ref);
  const measured = await measureSinceLastRun(options.config, options.signal);
  return { ...filterSinceLastRun(first, options, measured), sinceLastRun: measured };
}

function keepFirst(first: Selection, notice: FilterSelectionOptions['notice'], changes: ReportChanges & { readonly skipped: string }, message = `${changes.skipped}, so no filter ran`): FilteredSelection {
  notice({ source: { kind: 'filter' }, level: 'info', message });
  return { selection: first, records: [], changes, relevance: NO_RELEVANCE };
}

async function filterSinceRef(first: Selection, options: FilterSelectionOptions, ref: string): Promise<FilteredSelection> {
  const { config, selectionFilters, signal, notice } = options;
  if (config.filters.length === 0) {
    if (!signal.aborted) notice({ source: { kind: 'filter' }, level: 'warning', message: NO_FILTERS });
    return { selection: first, records: [], changes: undefined, relevance: NO_RELEVANCE };
  }
  if (selectionFilters.lastFailed !== undefined) return keepFirst(first, notice, { skipped: '--last-failed' }, LAST_FAILED);
  const candidates = filterCandidates(first);
  if (candidates.length === 0) return keepFirst(first, notice, { skipped: 'no tests to judge' });
  const changes = await findChanges({ cwd: onDiskPath(config.projectRoot), changedSince: ref, signal });
  const counts = { base: changes.base, files: changes.files.length };
  if (changes.files.length === 0) return keepFirst(first, notice, { ...counts, skipped: `no files changed since ${shortCommit(changes.base)}` });
  notice({ source: { kind: 'filter' }, level: 'info', message: `judging ${plural(changes.files.length, 'file')} changed since ${shortCommit(changes.base)}` });
  const applied = await applyTestFilters(config.filters, candidates, filterScope(options, changes));
  return decided(options, applied, counts);
}

function filterSinceLastRun(first: Selection, options: FilterSelectionOptions, measured: SinceLastRun): FilteredSelection {
  const { selectionFilters, notice } = options;
  const stands = (message: string): FilteredSelection => {
    notice({ source: { kind: 'filter' }, level: 'info', message });
    return { selection: first, records: [], changes: undefined, relevance: NO_RELEVANCE };
  };
  if (selectionFilters.lastFailed !== undefined) return stands('--last-failed: the tests the last run owes run, whatever has passed since');
  if (measured.missing !== undefined) return stands(`--since-last-run: ${measured.missing}, so every test runs`);
  const candidates = filterCandidates(first);
  const unchanged = unchangedSinceLastRun(candidates, first.pairs, measured);
  if (unchanged.length === 0) return stands('--since-last-run: no selected test has passed against the working tree as it is, so they all run');
  return decided(options, {
    excluded: new Map(unchanged.map((test) => [test.id, { filter: SINCE_LAST_RUN_FILTER, reason: UNCHANGED }])),
    relevance: NO_RELEVANCE,
    decisions: [{ name: SINCE_LAST_RUN_FILTER, candidates: candidates.length }],
  });
}

function filterScope(options: FilterSelectionOptions, changes: TestFilterChanges): TestFilterScope {
  const { config, collection } = options;
  return {
    projectRoot: onDiskPath(config.projectRoot),
    changes,
    configFile: config.configPath === undefined ? undefined : repoConfigFile(config.configPath, changes.root),
    secrets: config.allSecrets,
    collectedIds: new Set(collection.tests.map((test) => test.id)),
    timeoutMs: options.timeoutMs ?? FILTER_TIMEOUT_MS,
    signal: options.signal,
    notice: options.notice,
    step: options.step ?? ((_name, work) => work()),
  };
}

function decided(options: FilterSelectionOptions, applied: AppliedTestFilters, changes?: ReportChanges): FilteredSelection {
  const { config, collection, selectionFilters, notice } = options;
  const selection = select(collection, config, { ...selectionFilters, excluded: applied.excluded }, { passWithNoTests: true });
  const records = filterRecords(applied.decisions, selection);
  for (const record of records) {
    const summary = filterSummary(record);
    if (summary !== undefined) notice({ source: { kind: 'filter', name: record.name }, level: 'info', message: summary });
  }
  return { selection, records, changes, relevance: applied.relevance };
}

export function rankingNotice(selection: Selection, relevance: ReadonlyMap<string, number>): string | undefined {
  const tests = filterCandidates(selection);
  if (new Set(tests.map((test) => relevanceBand(relevance.get(test.id) ?? 0))).size < 2) return undefined;
  return `ranked ${tests.filter((test) => relevance.has(test.id)).length} of ${tests.length} tests by relevance, likeliest first`;
}

export function filterCandidates(selection: Selection): readonly TestFilterCandidate[] {
  const producers = new Map<string, string>();
  for (const { test } of selection.pairs) {
    if (test.kind === 'setup') for (const session of test.sessions) producers.set(session, test.file);
  }
  const tests = new Map<string, { readonly test: TestTargetPair['test']; readonly setupFile: string | undefined; readonly setupFiles: readonly string[] }>();
  for (const { test, options, disposition } of selection.pairs) {
    if (test.kind !== 'test' || disposition !== 'run' || tests.has(test.id)) continue;
    const setupFiles = [...new Set(consumedSessions(options).flatMap((session) => producers.get(session) ?? []))];
    tests.set(test.id, { test, setupFile: options.session === undefined ? undefined : producers.get(options.session), setupFiles });
  }
  return Object.freeze(
    [...tests.values()]
      .toSorted((a, b) => compareTests(a.test, b.test))
      .map(({ test, setupFile, setupFiles }) =>
        Object.freeze({
          id: test.id,
          file: test.file,
          titlePath: Object.freeze([...test.titlePath]),
          tags: Object.freeze([...test.tags]),
          ...(setupFile === undefined ? {} : { setupFile }),
          ...(setupFiles.length === 0 ? {} : { setupFiles: Object.freeze(setupFiles) }),
        }),
      ),
  );
}

export async function applyTestFilters(
  filters: readonly TestFilter[],
  candidates: readonly TestFilterCandidate[],
  scope: TestFilterScope,
): Promise<AppliedTestFilters> {
  const excluded = new Map<string, TestExclusion>();
  const relevance = new Map<string, number>();
  const decisions: FilterDecision[] = [];
  let remaining = candidates;
  for (const filter of filters) {
    const { name } = filter;
    if (remaining.length === 0) {
      scope.notice({ source: { kind: 'filter', name }, level: 'info', message: 'no tests left to judge' });
      continue;
    }
    const input = Object.freeze([...remaining]);
    const call = await callFilter(filter, input, scope);
    for (const [id, score] of call.outcome === 'answered' ? call.result.relevance : call.relevance) relevance.set(id, Math.max(relevance.get(id) ?? 0, score));
    if (call.outcome !== 'answered') {
      scope.notice({ source: { kind: 'filter', name }, level: 'warning', message: call.note });
      decisions.push({ name, candidates: input.length, note: call.note, outcome: call.outcome });
      continue;
    }
    const { exclude, note } = call.result;
    for (const [id, reason] of exclude) excluded.set(id, { filter: name, reason });
    decisions.push({ name, candidates: input.length, ...(note === undefined ? {} : { note }) });
    remaining = remaining.filter((candidate) => !excluded.has(candidate.id));
  }
  return { excluded, relevance, decisions };
}

async function callFilter(filter: TestFilter, input: readonly TestFilterCandidate[], scope: TestFilterScope): Promise<FilterCall> {
  const { name } = filter;
  const { redact } = staticOutputLedger(scope.secrets);
  const interrupted = new E2EError('interrupted', 'INTERRUPTED', `interrupted while filter ${JSON.stringify(name)} ran`);
  if (scope.signal.aborted) throw interrupted;
  const budget = budgetText(scope.timeoutMs);
  let live = true;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException(`filter ${JSON.stringify(name)} did not finish within ${budget}`, 'TimeoutError')), scope.timeoutMs);
  const signal = AbortSignal.any([scope.signal, deadline.signal]);
  const context: TestFilterContext = Object.freeze({
    projectRoot: scope.projectRoot,
    changes: scope.changes,
    configFile: scope.configFile,
    signal,
    log: (line: unknown) => {
      if (live) scope.notice({ source: { kind: 'filter', name }, level: 'info', message: cut(redact(String(line))) });
    },
    redact: (text: unknown) => redact(String(text)),
  });
  const failed = (problem: string, detail: unknown, thrown?: ThrownScores): FilterCall => {
    const ignored = thrown?.dropped === undefined ? '' : `, ignoring its relevance (${ellipsize(collapseText(redact(thrown.dropped)), MAX_DROPPED)})`;
    return { outcome: 'failed', note: cut(`${problem}${ignored}, so it leaves nothing out: ${redact(errorMessage(detail))}`), relevance: thrown?.scores ?? [] };
  };
  try {
    return await scope.step(name, async () => {
      let raw: unknown;
      try {
        raw = await withAbort(() => Promise.resolve().then(() => filter.filter(input, context)), signal, () => interrupted);
      } catch (cause) {
        if (scope.signal.aborted) throw cause;
        if (!deadline.signal.aborted) return failed('failed', cause, thrownScores(cause, input, scope.collectedIds, redact));
        leaveWorkBehind();
        return { outcome: 'timed-out', note: cut(`did not finish within ${budget}, so it leaves nothing out`), relevance: [] };
      }
      try {
        return { outcome: 'answered', result: checkedResult(raw, input, scope.collectedIds, redact) };
      } catch (cause) {
        return failed('returned an invalid result', cause);
      }
    });
  } catch (cause) {
    if (!scope.signal.aborted) throw cause;
    leaveWorkBehind();
    throw interrupted;
  } finally {
    clearTimeout(timer);
    live = false;
  }
}

export function filterRecords(decisions: readonly FilterDecision[], selection: Selection): ReportFilter[] {
  const leftOut = leftOutTests(selection.pairs.map((pair) => ({ testId: pair.test.id, skip: pair.skip })));
  return decisions.map(({ name, candidates, ...rest }) => ({ name, candidates, excluded: leftOut.get(name) ?? 0, ...rest }));
}

export function filterSummary(record: ReportFilter): string | undefined {
  if (record.outcome !== undefined) return undefined;
  const note = record.note === undefined ? '' : ` (${record.note})`;
  return `${filterDecision(record.candidates, record.excluded)}${note}`;
}

function cut(text: string): string {
  return ellipsize(collapseText(text), MAX_FILTER_TEXT);
}

function quoted(text: string, redact: (text: string) => string): string {
  return JSON.stringify(ellipsize(redact(text), MAX_QUOTED));
}

function checkedResult(
  raw: unknown,
  input: readonly TestFilterCandidate[],
  collectedIds: ReadonlySet<string>,
  redact: (text: string) => string,
): CheckedResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`expected { exclude, relevance?, note? }, got ${describeValue(raw)}`);
  }
  const unknown = Object.keys(raw).find((key) => !RESULT_KEYS.has(key));
  if (unknown !== undefined) {
    throw new Error(
      `unknown key ${quoted(unknown, redact)}: a filter returns { exclude: { [test.id]: reason }, relevance?: { [test.id]: 0 to 1 }, note? }, and every test it doesn't name runs`,
    );
  }
  const { exclude, relevance, note } = raw as { exclude?: unknown; relevance?: unknown; note?: unknown };
  if (!isPlainObject(exclude)) {
    throw new Error(`exclude must be a plain object of test ids to reasons, got ${describeValue(exclude)}`);
  }
  const ids = new Set(input.map((candidate) => candidate.id));
  const entries = Object.entries(exclude);
  const stranger = entries.find(([id]) => !ids.has(id) && !collectedIds.has(id));
  if (stranger !== undefined) {
    throw new Error(`exclude names ${quoted(stranger[0], redact)}, which no collected test has; exclude takes test.id`);
  }
  const unexplained = entries.find(([, reason]) => typeof reason !== 'string' || collapseText(reason).length === 0);
  if (unexplained !== undefined) {
    const [id, reason] = unexplained;
    throw new Error(`the reason for ${quoted(id, redact)} must be a non-empty string, got ${describeValue(reason)}`);
  }
  const scores = checkedRelevance(relevance, ids, collectedIds, redact);
  if (note !== undefined && typeof note !== 'string') {
    throw new Error(`note must be a string, got ${describeValue(note)}`);
  }
  const kept = cut(redact(note ?? ''));
  return {
    exclude: (entries as [string, string][]).filter(([id]) => ids.has(id)).map(([id, reason]) => [id, cut(redact(reason))]),
    relevance: scores,
    note: kept.length === 0 ? undefined : kept,
  };
}

function checkedRelevance(
  relevance: unknown,
  ids: ReadonlySet<string>,
  collectedIds: ReadonlySet<string>,
  redact: (text: string) => string,
): Scores {
  if (relevance === undefined) return [];
  if (!isPlainObject(relevance)) {
    throw new Error(`relevance must be a plain object of test ids to numbers from 0 to 1, got ${describeValue(relevance)}`);
  }
  const entries = Object.entries(relevance);
  const stranger = entries.find(([id]) => !ids.has(id) && !collectedIds.has(id));
  if (stranger !== undefined) {
    throw new Error(`relevance names ${quoted(stranger[0], redact)}, which no collected test has; relevance takes test.id`);
  }
  const unscored = entries.find(([, score]) => typeof score !== 'number' || !(score >= 0 && score <= 1));
  if (unscored !== undefined) {
    const [id, score] = unscored;
    throw new Error(`the relevance of ${quoted(id, redact)} must be a number from 0 to 1, got ${describeValue(score)}`);
  }
  return (entries as [string, number][]).filter(([id]) => ids.has(id));
}

function thrownScores(cause: unknown, input: readonly TestFilterCandidate[], collectedIds: ReadonlySet<string>, redact: (text: string) => string): ThrownScores {
  try {
    const relevance = typeof cause === 'object' && cause !== null ? (cause as { relevance?: unknown }).relevance : undefined;
    return { scores: checkedRelevance(relevance, new Set(input.map((candidate) => candidate.id)), collectedIds, redact) };
  } catch (problem) {
    return { scores: [], dropped: errorMessage(problem) };
  }
}
