/**
 * `--since-last-run`: a run leaves out every test that has passed against
 * the working tree as it is, whatever git ref the checkout sits on. A run
 * with the flag records the working tree as a git tree object and keeps
 * `<output>/since-last-run.json` (`since-last-run-1`): every test that has
 * passed, with the tree it passed against. The next one runs the tests whose
 * tree is another, and the ones the record does not hold. No configured test
 * filter is called. Advisory like the timings history: a file that is not a
 * record is no record, and every test runs.
 */

import { copyFile, mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { E2EError, ConfigurationError, errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { resultId, sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { isStrictlyInside, onDiskPath } from '@e2e-dev/core/lib/internal/paths';
import { outputLayout } from '@e2e-dev/core/lib/run/output';
import { failureBeforeSkip, isOffTarget, skippedItself, type ResultRecord, type SerialGroupRecord } from '@e2e-dev/core/lib/run/records';
import type { TestTargetPair } from '../collect/select.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import { COMMIT_HASH, GitFailure, gitOutput, repositoryRoot, runGit, withGitBudget, type GitBudgetFailure } from '../internal/git.ts';
import type { Report1Document } from '../report/build.ts';
import { writeJsonReport } from '../report/write.ts';
import type { TestFilterCandidate } from '../run-types.ts';
import { isSuiteHookFailure, lastFailedIds } from './last-run.ts';

/** The `schemaVersion` of a `since-last-run.json`; the shape is `schema/since-last-run-v1.schema.json`. */
const SCHEMA_VERSION = 'since-last-run-1';

/** A config digest as `since-last-run-1` allows it: a SHA-256 in hex. */
const CONFIG_DIGEST = /^[a-f0-9]{64}$/u;

/** Past this a file is not ours to read: a real one holds about 250 bytes a test and target. */
const MAX_RECORD_BYTES = 64 * 1024 * 1024;

/** The most milliseconds recording the working tree may take: it hashes every file that is untracked or edited since the index last saw it. */
const RECORD_BUDGET_MS = 120_000;

/** One settled test on one target and agent: its test id, and the working tree it last passed against. */
interface Settled {
  readonly testId: string;
  /** The git tree of every tracked and untracked file git does not ignore, the directories a run writes left out: two working trees hold the same files when this is the same. */
  readonly tree: string;
}

/** The settled tests by result id (test, target, and agent). */
export type SettledTests = ReadonlyMap<string, Settled>;

/** What a `since-last-run.json` holds: the tests a config's runs settled. */
interface LastRunRecord {
  /** The digest of the config whose runs settled the tests: a pass under one config says nothing of another that shares its output. */
  readonly configDigest: string;
  /** That config's file, project-relative and POSIX, since the digest leaves out what two files may differ by, such as an engine's options; undefined for a config object. */
  readonly configFile: string | undefined;
  readonly settled: SettledTests;
}

/** What a `--since-last-run` run measured before it selects: the working tree as it found it, and the last run's record. */
export interface SinceLastRun extends LastRunRecord {
  /** The working tree as a git tree, as `Settled.tree` is. */
  readonly tree: string;
  /** The tests the last run's record settled; none without a record of this config. */
  readonly settled: SettledTests;
  /** Why there is no record to measure from, as a notice says it; undefined with one. */
  readonly missing: string | undefined;
}

/**
 * Records the working tree and reads the last run's record, for the project
 * of `config`. A project outside a git repository, or a working tree git
 * cannot record in `budgetMs` (2 minutes unless given) or at all, is
 * `SINCE_LAST_RUN_UNAVAILABLE`; an abort of `interrupt` is `INTERRUPTED`.
 */
export function measureSinceLastRun(config: Pick<ResolvedRunConfig, 'projectRoot' | 'output' | 'cache' | 'configDigest' | 'configPath' | 'ignoreSnapshots'>, interrupt: AbortSignal, budgetMs = RECORD_BUDGET_MS): Promise<SinceLastRun> {
  return withGitBudget(
    interrupt,
    budgetMs,
    async (signal) => {
      const root = await repositoryRoot(onDiskPath(config.projectRoot), signal);
      // What one run wrote under the output and the cache is no change for the next to judge.
      const [tree, record] = await Promise.all([recordWorkingTree(root, [config.output, config.cache.dir], signal), readRecord(outputLayout(config.output).sinceLastRun)]);
      // A pass with the screenshots ignored compared none of them, so it is a record of its own: it settles no test for a run that compares.
      const configDigest = config.ignoreSnapshots ? sha256Hex(`${config.configDigest}\nignoreSnapshots`) : config.configDigest;
      const own = { configDigest, configFile: config.configPath === undefined ? undefined : path.relative(config.projectRoot, config.configPath).split(path.sep).join('/') };
      if ('missing' in record) return { tree, ...own, settled: new Map(), missing: record.missing };
      const other = record.configDigest === own.configDigest && record.configFile === own.configFile ? undefined : "the last run's record is of another config";
      return { tree, ...own, settled: other === undefined ? record.settled : new Map(), missing: other };
    },
    unavailable('recording the working tree for --since-last-run', '--since-last-run could not record the working tree in a git repository'),
  );
}

/** How a git failure under `--since-last-run` reads: `INTERRUPTED` while `doing`, else `SINCE_LAST_RUN_UNAVAILABLE` saying `what` and why. */
function unavailable(doing: string, what: string): (failed: GitBudgetFailure) => Error {
  return (failed) =>
    failed.kind === 'interrupted'
      ? new E2EError('interrupted', 'INTERRUPTED', `interrupted while ${doing}`)
      : new ConfigurationError('SINCE_LAST_RUN_UNAVAILABLE', `${what}: ${failed.why}`, { cause: failed.cause });
}

/**
 * Writes the working tree as a tree object without touching the checkout's
 * index: a copy of the index, so unchanged files are not hashed again, takes
 * every tracked file as it is and every untracked file git does not ignore,
 * with nothing under `written`. The object is
 * unreferenced, as a `git stash create` commit is, so `git gc` prunes it
 * once it is older than `gc.pruneExpire`, two weeks by default.
 */
async function recordWorkingTree(root: string, written: readonly string[], signal: AbortSignal): Promise<string> {
  const index = path.resolve(root, (await gitOutput(root, ['rev-parse', '--git-path', 'index'], signal)).replace(/\r?\n$/u, ''));
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'e2e-since-last-run-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(scratch, 'index') };
    await copyIndex(index, env.GIT_INDEX_FILE);
    const repository = onDiskPath(root);
    const leftOut = written.map(onDiskPath).filter((directory) => isStrictlyInside(repository, directory)).map((directory) => path.relative(repository, directory).split(path.sep).join('/'));
    // Git skips a directory it ignores by itself, and refuses one named in a pathspec, an excluding one too. `--no-index`: a tracked file inside makes the directory no less ignored to `git add`.
    const excluded = await Promise.all(
      leftOut.map(async (directory) => ((await runGit(root, ['check-ignore', '--no-index', '--quiet', '--', directory], { signal })).exitCode === 0 ? [] : [`:(exclude,literal)${directory}`])),
    );
    const everything = ['--', '.', ...excluded.flat()];
    // A sparse checkout refuses a path outside its cone without `--sparse`, which git older than 2.34 does not know.
    const sparse = (await runGit(root, ['config', '--type=bool', '--get', 'core.sparseCheckout'], { signal })).stdout.trim() === 'true' ? ['--sparse'] : [];
    // A file under `written` that is committed came with the index: it leaves the tree too. `--force`: git refuses to unstage one whose staged content is neither HEAD's nor the file's.
    if (leftOut.length > 0) await gitOutput(root, ['--literal-pathspecs', 'rm', '-r', '--cached', '--force', '--quiet', '--ignore-unmatch', ...sparse, '--', ...leftOut], signal, env);
    await gitOutput(root, ['add', '--all', ...sparse, ...everything], signal, env);
    const tree = (await gitOutput(root, ['write-tree'], signal, env)).trim();
    if (!COMMIT_HASH.test(tree)) throw new GitFailure('git write-tree printed no tree');
    return tree;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Whether `cause` says a file is not there. */
function isMissingFile(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * Copies the checkout's index to `to`, keeping its modification time, whole
 * seconds down. Git hashes a file again only when the file is as new as the
 * index that lists it, so a copy stamped now would trust the size and time
 * of a file edited in the second the real index was written, and miss the
 * edit. A repository with nothing staged yet has no index: `to` is left
 * absent and git starts an empty one.
 */
async function copyIndex(from: string, to: string): Promise<void> {
  try {
    const { mtimeMs } = await stat(from);
    await copyFile(from, to);
    const seconds = Math.floor(mtimeMs / 1000);
    await utimes(to, seconds, seconds);
  } catch (cause) {
    if (!isMissingFile(cause)) throw cause;
  }
}

/** The record at `recordPath`, or why there is none to measure from. */
async function readRecord(recordPath: string): Promise<LastRunRecord | { readonly missing: string }> {
  let text: string;
  try {
    if ((await stat(recordPath)).size > MAX_RECORD_BYTES) return { missing: "the last run's record is too large to be one" };
    text = await readFile(recordPath, 'utf8');
  } catch (cause) {
    return { missing: isMissingFile(cause) ? 'no run has recorded the working tree yet' : `the last run's record could not be read (${errorMessage(cause)})` };
  }
  try {
    const document: unknown = JSON.parse(text);
    if (isPlainObject(document) && document.schemaVersion === SCHEMA_VERSION && typeof document.configDigest === 'string' && CONFIG_DIGEST.test(document.configDigest) && isPlainObject(document.settled)) {
      const { configFile } = document;
      const named = configFile === undefined || (typeof configFile === 'string' && configFile !== '');
      const settled = Object.entries(document.settled).filter((entry): entry is [string, Settled] => isSettled(entry[1]));
      if (named && Object.keys(document).length === (configFile === undefined ? 3 : 4) && settled.length === Object.keys(document.settled).length) {
        return { configDigest: document.configDigest, configFile, settled: new Map(settled) };
      }
    }
  } catch {
    // Not JSON: no record, as below.
  }
  return { missing: `the last run's record is not a ${SCHEMA_VERSION} document` };
}

function isSettled(value: unknown): value is Settled {
  return isPlainObject(value) && Object.keys(value).length === 2 && typeof value.testId === 'string' && value.testId !== '' && typeof value.tree === 'string' && COMMIT_HASH.test(value.tree);
}

/**
 * The tests of `candidates` that have passed against the working tree
 * `measured` found, which a `--since-last-run` run leaves out. A test counts
 * only when every target and agent `pairs` runs it on settled it against
 * that tree, since it is left out whole. Every other test runs: one that did
 * not pass, is new, or last passed against another tree.
 */
export function unchangedSinceLastRun(candidates: readonly TestFilterCandidate[], pairs: readonly TestTargetPair[], measured: SinceLastRun): readonly TestFilterCandidate[] {
  const changed = new Set<string>();
  for (const { test, target, agent, disposition } of pairs) {
    if (test.kind !== 'test' || disposition !== 'run') continue;
    if (measured.settled.get(resultId(test.id, target.name, agent))?.tree !== measured.tree) changed.add(test.id);
  }
  return candidates.filter((candidate) => !changed.has(candidate.id));
}

/** What a run's report does not say of the tests it owes another run. */
export interface RunOwes {
  /** The pairs the run selected, which say what session each test starts from and which setup saves it. */
  readonly pairs: readonly TestTargetPair[];
  /** The result ids of the tests that skipped themselves after a failure, in a run `failOnSkippedFailure` fails for it (`failedSkipIds`); none otherwise. */
  readonly failedSkips: ReadonlySet<string>;
}

/** The result ids of the results that skipped themselves after a failure: what `failOnSkippedFailure` fails a run for. */
export function failedSkipIds(results: readonly ResultRecord[], serialGroups: readonly SerialGroupRecord[]): ReadonlySet<string> {
  const groups = new Map(serialGroups.map((group) => [group.id, group]));
  return new Set(results.filter((result) => failureBeforeSkip(result, (id) => groups.get(id)) !== undefined).map((result) => resultId(result.test.id, result.target.name, result.agent)));
}

/**
 * The result ids of the tests a run owes another run: one that did not pass
 * on every repeat, that a failed hook covers, whose cleanup failed after it
 * passed, or that skipped itself after a failure the run failed for; and
 * every test that starts from the session of a setup the run owes, a setup
 * whose cleanup failed among them, as `--last-failed` selects them, since a
 * setup runs only for a test that needs it. A run error no result carries,
 * such as a rejection nothing awaited or an engine that failed to prepare,
 * names no test, so the run owes every test it selected, with a result or
 * without one. `RUN_TIMEOUT` is carried: the results say which tests the
 * time limit cut or never reached. Any other test that skipped itself is
 * owed none.
 */
function owedIds(document: Report1Document, owes: RunOwes): ReadonlySet<string> {
  const { results, serialGroups, errors } = document.run;
  const owed = new Set([...lastFailedIds(document), ...owes.failedSkips]);
  const unplaced = errors.some((error) => !isSuiteHookFailure(error) && error.code !== 'RUN_TIMEOUT');
  const uncleaned = new Set(serialGroups.filter((group) => group.attempts.some((attempt) => attempt.cleanup === 'failed')).map((group) => group.id));
  const reported = new Set<string>();
  for (const result of results) {
    if (result.selected === false) continue;
    const id = resultId(result.testId, result.targetId, result.agent);
    reported.add(id);
    const settles = result.status === 'passed' || result.status === 'flaky' || (result.status === 'skipped' && skippedItself(result.skip?.cause));
    const cleaned = !result.attempts.some((attempt) => attempt.cleanup === 'failed') && !(result.serialGroupId !== undefined && uncleaned.has(result.serialGroupId));
    // A setup is no test to settle: it is owed only so the tests that need its session are.
    if (!cleaned || (result.kind === 'test' && (unplaced || !settles))) owed.add(id);
  }
  const owedSessions = new Set<string>();
  for (const { test, target, agent } of owes.pairs) {
    if (test.kind === 'setup' && owed.has(resultId(test.id, target.name, agent))) for (const session of test.sessions) owedSessions.add(`${target.name}\0${session}`);
  }
  for (const { test, target, agent, options, disposition } of owes.pairs) {
    if (test.kind !== 'test') continue;
    const id = resultId(test.id, target.name, agent);
    const unreported = disposition === 'run' && (unplaced || !reported.has(id));
    if (unreported || (options.session !== undefined && owedSessions.has(`${target.name}\0${options.session}`))) owed.add(id);
  }
  return owed;
}

/**
 * The settled tests a run that `measured` leaves for the next. A test the
 * run selected and owes no other run is settled against the working tree it
 * recorded. One the run did not select keeps the tree it had, so a run
 * narrowed past it, as by `--grep`, leaves it where it last passed, and so
 * does one left out for having passed against this tree. One the run owes a
 * run, that no longer runs on its target's platform, or that collection no
 * longer finds (`collected`, by test id) is settled no more.
 */
function settledAfter(measured: SinceLastRun, document: Report1Document, collected: ReadonlySet<string>, owes: RunOwes): SettledTests {
  const settled = new Map([...measured.settled].filter(([, { testId }]) => collected.has(testId)));
  for (const result of document.run.results) {
    if (result.kind !== 'test') continue;
    const id = resultId(result.testId, result.targetId, result.agent);
    if (result.selected !== false) settled.set(id, { testId: result.testId, tree: measured.tree });
    else if (isOffTarget(result.skip?.cause)) settled.delete(id);
  }
  for (const id of owedIds(document, owes)) settled.delete(id);
  return settled;
}

/**
 * Keeps `<output>/since-last-run.json` (`recordPath`) in step with a run's
 * report. A run with the flag (`measured`) writes what `settledAfter` leaves.
 * A run without it only takes out of an existing record the tests it owes a
 * run, the ones it did not reach among them, so the next run with the flag
 * does not leave out a test this one saw fail. Like the timings history the
 * record only narrows a later run, so a failed write is said on stderr and
 * fails nothing.
 */
export async function recordSinceLastRun(recordPath: string, measured: SinceLastRun | undefined, document: Report1Document, collected: ReadonlySet<string>, owes: RunOwes): Promise<void> {
  try {
    if (measured !== undefined) {
      const { configDigest, configFile } = measured;
      return await writeRecord(recordPath, { configDigest, configFile, settled: settledAfter(measured, document, collected, owes) });
    }
    const record = await readRecord(recordPath);
    if ('missing' in record) return;
    const owed = [...owedIds(document, owes)].filter((id) => record.settled.has(id));
    if (owed.length === 0) return;
    const settled = new Map(record.settled);
    for (const id of owed) settled.delete(id);
    await writeRecord(recordPath, { ...record, settled });
  } catch (cause) {
    process.stderr.write(`e2e: the --since-last-run record could not be written: ${errorMessage(cause)}\n`);
  }
}

/** Writes `record` as a `since-last-run-1` document, its entries sorted by result id. */
async function writeRecord(recordPath: string, record: LastRunRecord): Promise<void> {
  const entries = [...record.settled].toSorted(([a], [b]) => compareCodePoints(a, b));
  const { configDigest, configFile } = record;
  await writeJsonReport(recordPath, { schemaVersion: SCHEMA_VERSION, configDigest, ...(configFile === undefined ? {} : { configFile }), settled: Object.fromEntries(entries) });
}
