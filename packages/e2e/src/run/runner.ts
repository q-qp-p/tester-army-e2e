import { rm } from 'node:fs/promises';
import path from 'node:path';
import { discoverConfig, loadConfigModule, missingConfigError } from '../config/load.ts';
import { validateOutput, type CliOverrides, type ResolvedTarget } from '../config/project.ts';
import { resolveConfig, type ResolvedRunConfig, type RunCliOverrides } from '../config/resolve-run.ts';
import { collect, collectInMemory, collectSetups, type Collection } from '../collect/collect.ts';
import type { FileSelection } from '../collect/selection.ts';
import type { ModuleRegistration } from '../collect/registry.ts';
import { emptyTargetNotices } from '../collect/no-tests.ts';
import {
  configPairs,
  consumesSession,
  repeatEach,
  select,
  selectTargets,
  type Selection,
  type SelectionFilters,
  type Shard,
  type TagMode,
  type TestTargetPair,
} from '../collect/select.ts';
import {
  classifyError,
  combineExitCodes,
  ConfigurationError,
  E2EError,
  errorMessage,
  exitCodeForCategory,
  InfrastructureError,
  serializeError,
  type ErrorPhase,
} from '@e2e-dev/core/lib/internal/errors';
import { AiTraceCollector, loadAiTraceSdk } from './ai-trace.ts';
import { leaveWorkBehind } from '@e2e-dev/core/lib/internal/abandoned';
import { DebugTrace } from '@e2e-dev/core/lib/internal/debug';
import { resultId, timestamp, uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { cancelledError, withAbort, withinCleanupBudget, withTimeout } from '@e2e-dev/core/lib/internal/time';
import type { ExploreProgress } from '../explore/progress.ts';
import { statusOf, buildReport, projectSource, reportResults, type Report1Document, type ReportChanges, type ReportExplore, type ReportFilter, type ReportSystemLoad } from '../report/build.ts';
import { agentStepTable } from '../report/debug-steps.ts';
import { writeTracePages, type TracePages } from '../report/traces.ts';
import { builtinReporter, preloadBuiltinReportersIfNeeded } from '../report/builtin.ts';
import { builtinId, builtinMark } from '../report/builtin-id.ts';
import { failureLine, noticeLine } from '../report/format.ts';
import { foldLastRun } from '../report/fold.ts';
import { writeJsonReport, writeTextReport } from '../report/write.ts';
import { toEventAttempt, toEventResult, type CollectedTestInfo, type RunEventSink, type RunExitCode, type RunStatus, type RunEventFact, type RunNotice, type SetupOutcome, type SetupStep } from './events.ts';
import { cleanupErrorsOf, someSkippedAfterFailure, tracedResultIds, type ResultRecord, type RunError, type SerialGroupRecord } from './records.ts';
import { runUnits, type TargetFailure } from './scheduler.ts';
import { applyLoadWarning, ranUnstable, startSystemLoadMonitor } from './system-load.ts';
import { pauseEvents, type BeforeStep } from './step-hold.ts';
import { hostReporters } from './reporter-host.ts';
import { buildWorkPlans, nonRunResult, orderWorkPlans, plannedSlots, withWorkerCap, type TargetWorkPlan, type TimeLimit, type WorkOrder } from './units.ts';
import { SessionStore } from './sessions.ts';
import { outputLayout } from './output.ts';
import type { RunnerOutput } from './process-output.ts';
import { refuseBun } from './public-ownership.ts';
import { processSecrets, redactProviderKeys, registerProviderKeys, staticOutputLedger } from '@e2e-dev/core/lib/run/secrecy';
import { warnOfNodeDebug } from './node-debug.ts';
import { catchUncaughtErrors } from './uncaught.ts';
import { stopsSettled, trackStop } from './managed-process.ts';
import type { SpawnUnitRunner, UnitRunner } from './unit-runner.ts';
import { nextRerunDir, pruneArtifacts } from './result-paths.ts';
import { failedSkipIds, recordSinceLastRun, type SinceLastRun } from './since-last-run.ts';
import { carryForward, fileDurationKey, lastFailedIds, readLastRun, readWithReruns, reportArtifactPaths, rerunPairKey, retainCollectedHistory, type RerunCollection } from './last-run.ts';
import { loadTimings, writeTimings } from './timings.ts';
import { childProcessSpawner } from './worker/handle.ts';
import { copyServiceValues, NO_SERVICES, servicesToStart, startServices, targetServiceViews, type RunServices } from './services.ts';
import { setSecretRegistry } from '@e2e-dev/core/lib/secrets';
import type { RecordingMode } from '../types/project.ts';
import type { BuiltinReporter, E2EConfig, Reporter } from '../run-types.ts';
import { checkAgentTools, modelLabel } from '@e2e-dev/core/lib/config/agent';
import { boundedInt, describeValue, positiveInt, timerMs } from '@e2e-dev/core/lib/config/validate';
import { detectGit, redactGit, type GitInfo } from '../internal/git-info.ts';
import { detectCi, redactCi, type CiInfo } from '../internal/ci.ts';
import { machineInfo, runnerInfo } from '../report/run-context.ts';
import { recordingNotices } from './recording-notices.ts';
import { provisionResources, type TargetAllocation } from './resources.ts';
import { HostReservations } from '@e2e-dev/core/lib/run/reservations';
import { EngineResources, type ProvisionScope } from '@e2e-dev/core/lib/run/provision';
import { changeBase, filterSelection, rankingNotice } from './test-filters.ts';

/** Options for holding a run at steps and pauses. */
type RunHold = {
  /**
   * This function is called at every pause, and before every step when
   * `steps` is set. The test waits until the promise it returns is settled.
   *
   * - If it resolves, the test continues.
   * - If it rejects at a pause, the test fails.
   * - If it rejects before a step, the run stops with that error.
   *
   * Pauses wait on every attempt, including setup tests. The test's timeout
   * and the run's time limit don't count the time spent waiting.
   *
   * With `CI` set, the test fails with `PAUSE_UNAVAILABLE` and `ask` isn't called.
   */
  readonly ask: BeforeStep;
  /**
   * Set `steps` to hold every top-level step in `beforeEach` and the test
   * body on the first attempt (`e2e run --step`). Setup tests and retries
   * aren't held.
   */
  readonly steps: boolean;
  /**
   * Set when a person at a terminal answers the holds. Without one, later
   * commands do, each printing the run's output since the one before (`e2e
   * run --step` without a terminal), so stepping refuses the json reporter:
   * its document would land among the steps.
   */
  readonly keyboard?: true;
};

export interface RunOptions {
  cwd?: string | undefined;
  configPath?: string | undefined;
  files?: readonly string[] | undefined;
  /** Exact project-relative test files, or a path to that JSON document. Intersects with `files`. */
  selection?: FileSelection | undefined;
  tags?: readonly string[] | undefined;
  tagMode?: TagMode | undefined;
  /** Tests carrying any of these tags are left out, whatever else selects them (`--exclude-tag`). */
  excludeTags?: readonly string[] | undefined;
  /**
   * Only tests whose title matches one of the patterns (`--grep`): the
   * describe titles and the test title joined by one space.
   */
  grep?: readonly RegExp[] | undefined;
  /** Tests whose title matches one of the patterns are left out (`--grep-invert`). */
  grepInvert?: readonly RegExp[] | undefined;
  /**
   * Only the tests the previous run did not pass (`--last-failed`), read
   * from the `report.json` this run will overwrite. No report is
   * `NO_LAST_RUN`; a run with nothing failed selects nothing.
   */
  lastFailed?: boolean | undefined;
  /**
   * Evaluates the project's own files afresh for this run, not only the
   * config and the test files: the helpers they import too, one copy shared
   * by the whole run. For a loop that runs again in one process after a
   * save (`--watch`); each such run keeps its copy for the life of the
   * process.
   */
  freshGraph?: boolean | undefined;
  /** One shard of the selection, cut once every other flag applied and before the test filters judge it (`--shard 2/3`). */
  shard?: Shard | undefined;
  /**
   * Runs the configured `filters` on the change since this git ref
   * (`--changed-since`): the files that differ from the merge base of it and
   * HEAD. Without it no filter runs; a ref git cannot measure from is
   * `INVALID_CHANGED_SINCE`.
   */
  changedSince?: string | undefined;
  /**
   * Leaves out every test that has passed against the working tree as it
   * is (`--since-last-run`), read from the `since-last-run.json` this run
   * will overwrite: after any file change every test runs again. No
   * configured filter is called. Not with `changedSince`. A project outside
   * a git repository is `SINCE_LAST_RUN_UNAVAILABLE`.
   */
  sinceLastRun?: boolean | undefined;
  targetIds?: readonly string[] | undefined;
  headed?: boolean | undefined;
  retries?: number | undefined;
  workers?: number | undefined;
  /** Runs the tests of one file in parallel on every target (`--fully-parallel`), over the config's `fullyParallel`. */
  fullyParallel?: boolean | undefined;
  /**
   * The budget of every engine operation (`--action-timeout`), over the
   * config's `actionTimeout`; a call's own `timeout` still wins.
   */
  actionTimeout?: number | undefined;
  /**
   * The default `expect` deadline (`--assertion-timeout`), over the config's
   * `assertionTimeout`; a matcher's own `timeout` still wins.
   */
  assertionTimeout?: number | undefined;
  /**
   * Stops the run once this many tests have failed (`--max-failures`): the
   * tests running end as interrupted, the rest are skipped with cause
   * `failure-limit`, and the exit code is the failures' own.
   */
  maxFailures?: number | undefined;
  /**
   * Stops the run once it has spent this many milliseconds running tests
   * (`--max-duration`), over the config's `maxDuration`: the tests running
   * end as interrupted, the rest are skipped with cause `time-limit`, the
   * run records a `RUN_TIMEOUT` error, and the exit code is 1.
   */
  maxDuration?: number | undefined;
  /**
   * Runs every selected test this many times (`--repeat-each`), each run a
   * result of its own with `repeat` 0 through `n - 1`. Setup tests run once.
   * With the trace cache on, the first run records and the later ones
   * replay; pair it with `noCache` to exercise the model each time.
   */
  repeatEach?: number | undefined;
  reporters?: readonly BuiltinReporter[] | undefined;
  /**
   * The results directory for this run (`--output`), relative to the project
   * root, over the config's `output`: the report, the other reporter files,
   * the AI trace, `artifacts/`, and `sessions/` go under it, and
   * `lastFailed` reads the `report.json` there.
   */
  output?: string | undefined;
  passWithNoTests?: boolean | undefined;
  /** Runs with the trace cache off (`--no-cache`), overriding the config. */
  noCache?: boolean | undefined;
  /**
   * The replay cache directory for this run (`--cache-dir`), relative to the
   * project root, over `E2E_CACHE_DIR` and the config's `cache.dir`.
   */
  cacheDir?: string | undefined;
  /** Every `toHaveScreenshot` passes without comparing (`--ignore-snapshots`), over the config's `ignoreSnapshots`. */
  ignoreSnapshots?: boolean | undefined;
  /** Turns `cache.strict` on (`--strict-cache`): an `agent.act` replays its recording or fails, and never calls a model. */
  strictCache?: boolean | undefined;
  /** Rewrites the stored screenshots `toHaveScreenshot` finds different (`--update-snapshots`). */
  updateSnapshots?: boolean | undefined;
  /**
   * The configured agents unpinned tests run as (`--agent`), instead of
   * `agents.default`. Several names run every such test once per agent.
   */
  agent?: string | readonly string[] | undefined;
  /** Prints aggregated phase timings to stderr after the run. */
  debug?: boolean | undefined;
  /**
   * The timings history file for this run (`--timings`), relative to the
   * project root, over `<output>/timings.json`: read to start the longest
   * files first and rewritten when the run ends. A missing or invalid file
   * is no history, never an error.
   */
  timings?: string | undefined;
  /** Records every model call to `<output>/ai-trace.json` (`--ai-trace`). */
  aiTrace?: boolean | undefined;
  /**
   * Which attempts keep a trace (`--trace [mode]`), over the config's and
   * every target's `trace`; a test's own `trace` still wins.
   */
  trace?: RecordingMode | undefined;
  /**
   * Which attempts record a video (`--video [mode]`), on the same terms as
   * `trace`. Applies to the targets whose engine can record video; the run
   * names the others in a notice.
   */
  video?: RecordingMode | undefined;
  /**
   * A config value instead of a discovered file, for the test harness. May
   * hold live values (executors, engine handles, model instances, cache
   * stores, secret providers), which cannot cross a process boundary, so the
   * run executes in-process on one worker.
   */
  rawConfig?: E2EConfig | undefined;
  /**
   * Tests registered in memory instead of discovered from files: one virtual
   * file name and the registration its module would have produced. This is
   * how `e2e explore` runs its goal as a test without a test file. Test
   * bodies are closures, which cannot cross a process boundary, so the run
   * executes in-process on one worker, exactly like a `rawConfig` run.
   */
  tests?: InMemoryTests | undefined;
  /** The environment the run resolves against, instead of `process.env`. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Suppresses the list reporter. */
  quiet?: boolean | undefined;
  /** Cancellation: the running test ends, its teardown runs, the run finishes as `interrupted`. */
  interruptSignal?: AbortSignal | undefined;
  /**
   * Forced cancellation: every worker disposes its engine at once instead
   * of finishing its test, and is killed after the cleanup budget. Counts as
   * an interrupt on its own. The runner never handles process signals itself;
   * the CLI's Ctrl-C ladder (`cli/signals.ts`) feeds these two.
   */
  forceSignal?: AbortSignal | undefined;
  /**
   * Ends the run on an uncaught exception or unhandled rejection in this
   * process, so services still stop. For a caller that owns the process (the
   * CLI); anyone else keeps their own handlers.
   */
  catchUncaught?: boolean | undefined;
  /**
   * Set `hold` to wait at held steps and pauses. Without it, a pause returns
   * right away.
   */
  hold?: RunHold | undefined;
  /** A second sink on the run's event spine, beside the list reporter. */
  onEvent?: RunEventSink | undefined;
  /** Budget for each reporter's `onRunFinished`, in ms. Only the test harness sets it; there is no flag. */
  reporterTimeout?: number | undefined;
  /** Budget for each test filter's call, in ms; 5 minutes unless set. Only the test harness sets it; there is no flag. */
  filterTimeout?: number | undefined;
  /**
   * The process's stdout and stderr, when the caller claimed them (the CLI):
   * what user code in this process prints is held while the config loads
   * and shown through the list reporter while the run reports, and the list
   * reporter writes to the terminal past it.
   */
  processOutput?: RunnerOutput | undefined;
}

/**
 * A registration supplied in memory, under the virtual file name the report
 * shows for it. When one of its tests consumes a session, the config's test
 * files are collected too, none of them selected, so the setup test that
 * produces the session runs first, exactly as it would for `e2e run`.
 */
export interface InMemoryTests {
  readonly file: string;
  readonly registration: ModuleRegistration;
  /**
   * The agents the in-memory tests run as, in place of the config's: the
   * explorer. Setup tests they need run as the config's own agents, with the
   * config's cache and retries; the in-memory tests run with the trace cache off.
   */
  readonly agents?: ResolvedRunConfig['agents'] | undefined;
  /**
   * The exploration behind `e2e explore`: its progress becomes `explore` run
   * events, and its record is read once the run is over, as `run.explore`.
   */
  readonly explore?: InMemoryExplore | undefined;
  /**
   * Notices decided before the run started, such as the target an
   * exploration chose: the run emits them as `run` notices once it has
   * started, for a caller with no terminal of its own to print them on.
   */
  readonly notices?: readonly string[] | undefined;
}

/** What the runner needs from an exploration: its moments as they happen, and its record at the end. */
export interface InMemoryExplore {
  snapshot(): ReportExplore;
  subscribe(listener: (progress: ExploreProgress) => void): void;
}

const REPORTER_TIMEOUT_MS = 60_000;

/**
 * What `list` selects on. `config` is a path or a config value (omit it to
 * discover `e2e.config.ts`); `targets` are target names. The rest are the
 * selection flags `run` takes, under the same names.
 */
export interface ListOptions
  extends Pick<
    RunOptions,
    | 'cwd'
    | 'files'
    | 'selection'
    | 'tags'
    | 'tagMode'
    | 'excludeTags'
    | 'grep'
    | 'grepInvert'
    | 'lastFailed'
    | 'shard'
    | 'changedSince'
    | 'sinceLastRun'
    | 'passWithNoTests'
    | 'output'
    | 'env'
  >
{
  /**
   * A config file path, or a config value in place of a discovered file.
   * Omit it to discover `e2e.config.ts` from `cwd`.
   */
  config?: string | E2EConfig | undefined;
  /** Target names (`--target`). An unknown name is `UNKNOWN_TARGET`. */
  targets?: readonly string[] | undefined;
}

/**
 * One test, target, and agent the selection produced, filtered pairs
 * included. `id` is the result id `report.json` stores for repeat 0.
 * `source`, `session`, and `serialId` are present and `undefined` when the
 * test has none; `reason` is omitted unless the pair is skipped or filtered.
 */
export interface ListedPair {
  readonly id: string;
  readonly file: string;
  readonly title: string;
  readonly titlePath: readonly string[];
  readonly kind: 'test' | 'setup';
  /** Declared tags with registered secrets masked, or `[]` when none. */
  readonly tags: readonly string[];
  /** The declaration, project-relative. `undefined` when the test recorded none. */
  readonly source: { readonly file: string; readonly line: number; readonly column: number } | undefined;
  /** The session the test consumes, from the test or its describe chain. */
  readonly session: string | undefined;
  /** Session names a setup produces; `[]` on an ordinary test. */
  readonly sessions: readonly string[];
  /** Set when the test belongs to a serial group. */
  readonly serialId: string | undefined;
  readonly target: string;
  /** The configured agent this pair runs as. */
  readonly agent: string;
  readonly disposition: 'run' | 'skip' | 'filtered';
  /** Why the pair is skipped or filtered; omitted when it runs. */
  readonly reason?: string;
  /** The name of the test filter that left the pair out; omitted otherwise. */
  readonly filter?: string;
}

/** The selection `list` returns. */
export interface ListResult {
  /** One pair per test, target, and agent, in selection order, filtered pairs included. */
  readonly pairs: readonly ListedPair[];
  /** Positional arguments, as written, that selected no discovered file. */
  readonly unmatched: readonly string[];
  /** Selected target names, in config order. */
  readonly targets: readonly string[];
}

export async function list(options: ListOptions = {}): Promise<ListResult> {
  refuseBun();
  return listSelection(options, () => undefined);
}

export async function listSelection(options: ListOptions, notice: (message: string) => void): Promise<ListResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  registerProviderKeys(env);
  const runOptions = toSelectionRunOptions(options);
  const cli = runOptions.output === undefined ? {} : { output: runOptions.output };
  const config = await loadRunConfig(runOptions, cwd, { env, cli, outputMode: 'inspect' });
  const collection = await collect(config, runOptions.files, undefined, runOptions.selection);
  const inputs = await selectionInputs(runOptions, config);
  const first = select(collection, config, inputs.filters, runOptions.passWithNoTests !== undefined ? { passWithNoTests: runOptions.passWithNoTests } : {});
  const since = changeBase(runOptions);
  const selection =
    since === undefined ? first : (await filterSelection(first, { config, collection, selectionFilters: inputs.filters, since, signal: new AbortController().signal, notice: (event) => notice(noticeLine(event)) })).selection;
  return {
    pairs: selection.pairs.map((pair) => toListedPair(config.projectRoot, pair)),
    unmatched: collection.unmatchedPositionals,
    targets: selection.perTarget.map((entry) => entry.target.name),
  };
}

export interface RunOutcome {
  exitCode: RunExitCode;
  status: RunStatus;
  report: Report1Document;
  reportPath: string | undefined;
  aiTracePath: string | undefined;
  results: readonly ResultRecord[];
  config: ResolvedRunConfig | undefined;
}

const FORCE_KILL_MARGIN_MS = 1_000;

export async function run(options: RunOptions = {}): Promise<RunOutcome> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  registerProviderKeys(env);
  warnOfNodeDebug();
  const runId = uuidv7();
  const graph = options.freshGraph === true ? `run-${runId}` : undefined;
  let startedAt = timestamp();
  let heldMs = 0;
  let systemLoad: ReportSystemLoad | undefined;
  const debug = new DebugTrace(options.debug === true);
  const aiTrace = options.aiTrace === true ? new AiTraceCollector() : undefined;
  const interruptController = new AbortController();
  const externalInterruptController = new AbortController();
  const forceController = new AbortController();
  const runErrors: RunError[] = [];
  const results: ResultRecord[] = [];
  const serialGroups: SerialGroupRecord[] = [];
  const unsettledGroups = new Map<string, { readonly group: SerialGroupRecord; readonly results: ResultRecord[] }>();
  let services: RunServices = NO_SERVICES;
  let sessionStore: SessionStore | undefined;
  const engines = new EngineResources();
  const allocations = new Map<string, TargetAllocation>();
  const notice = ({ source, level, message }: RunNotice): void =>
    emit({ type: 'notice', target: 'target' in source ? source.target : source.kind, message: processSecrets.redact(message), level, source });

  const cli: CliOverrides = {};
  if (options.retries !== undefined) cli.retries = options.retries;
  if (options.workers !== undefined) cli.workers = options.workers;
  if (options.fullyParallel !== undefined) cli.fullyParallel = options.fullyParallel;
  if (options.actionTimeout !== undefined) cli.actionTimeout = options.actionTimeout;
  if (options.assertionTimeout !== undefined) cli.assertionTimeout = options.assertionTimeout;
  if (options.ignoreSnapshots === true) cli.ignoreSnapshots = true;
  if (options.noCache === true) cli.cache = 'off';
  if (options.strictCache === true) cli.cacheStrict = true;
  if (options.updateSnapshots === true) cli.updateSnapshots = true;
  if (options.output !== undefined) cli.output = options.output;
  if (options.cacheDir !== undefined) cli.cacheDir = options.cacheDir;
  if (options.trace !== undefined) cli.trace = options.trace;
  if (options.video !== undefined) cli.video = options.video;
  if (options.agent !== undefined) cli.agents = typeof options.agent === 'string' ? [options.agent] : options.agent;
  const runCli: RunCliOverrides = options.reporters === undefined ? cli : { ...cli, reporters: options.reporters };

  const processOutput = options.processOutput;
  if (options.quiet !== true) processOutput?.leaveStdout();
  const reserveStdoutFor = (reporters: readonly Reporter[]): void => {
    if (reporters.some((reporter) => builtinId(reporter) === 'json')) processOutput?.reserveStdout();
  };
  let gitPending: Promise<GitInfo | undefined> | undefined;
  const loadConfig = async (): Promise<ResolvedRunConfig> => {
    const config = await loadRunConfig(options, cwd, { env, cli: runCli }, graph);
    gitPending = detectGit(config.projectRoot, env);
    reserveStdoutFor(config.reporters);
    return config;
  };
  const loaded = await debug
    .time('config.load', () => processOutput?.whileLoadingConfig(loadConfig) ?? loadConfig())
    .then(
      (config) => ({ config, error: undefined }),
      (cause: unknown) => ({ config: undefined, error: classifyError(cause) }),
    );

  await preloadBuiltinReportersIfNeeded();
  const fallbackIds = [...new Set(options.reporters ?? ['list' as const])];
  const configured =
    loaded.config?.reporters ??
    fallbackIds
      .map((id) => builtinReporter(id, fallbackIds.includes('json') ? 'stderr' : 'stdout'))
      .filter((reporter, index, all) => reporter.interactive !== true || all.findIndex((other) => other.interactive === true) === index);
  const activeReporters = configured.filter((reporter) => options.quiet !== true || reporter.interactive !== true);
  reserveStdoutFor(activeReporters);
  const host = hostReporters(activeReporters, {
    processOutput,
    quiet: options.quiet === true,
    redact: redactStaticSecrets(loaded.config?.allSecrets),
    onEvent: options.onEvent,
    timeoutMs: options.reporterTimeout ?? REPORTER_TIMEOUT_MS,
    force: forceController.signal,
  });
  const emit = host.emit.bind(host);
  processOutput?.showThrough({
    show: (stream, text) => emit({ type: 'output', stream, text }),
    showHanded: (stream, text) => emit({ type: 'output', stream, text }, 'viewers'),
    end: () => undefined,
  });
  const titlePaths = new Map<string, readonly string[]>();
  const pauses = pauseEvents(emit, (testId) => titlePaths.get(testId));

  const recordRunError = (runError: RunError): void => {
    runErrors.push(runError);
    emit({ type: 'run-error', error: runError.error });
  };

  const recordFailure = (cause: unknown, phase?: ErrorPhase): void => {
    recordRunError({ error: serializeError(classifyError(cause), phase === undefined ? {} : { phase }) });
  };

  const recordResult = (result: ResultRecord): void => {
    results.push(result);
    writeEarlyTrace(result);
    pauses.testEnded({ testId: result.test.id, agent: result.agent, repeat: result.repeat, target: result.target.name });
    emit({ type: 'test-finished', result: toEventResult(result) });
  };

  let runAborted = false;
  const abortRun = (runError: RunError): void => {
    if (runAborted) return;
    runAborted = true;
    recordRunError(runError);
    interruptController.abort();
  };

  let inProcessWorker: UnitRunner | undefined;
  let uncaught = false;
  const endOnUncaught = (error: E2EError): void => {
    if (uncaught || inProcessWorker?.alive === true) return;
    uncaught = true;
    const runError: RunError = { error: serializeError(error, { projectRoot: loaded.config?.projectRoot }) };
    if (interruptController.signal.aborted) recordRunError(runError);
    else abortRun(runError);
  };

  let stoppedEarly = false;
  let appExitTargets: ReadonlySet<string> = new Set();
  const stopEarly = (failures: number, limit: number): void => {
    stoppedEarly = true;
    emit({ type: 'run-stopped', failures, limit });
  };

  const currentExitCode = (): RunExitCode =>
    combineExitCodes(
      [
        ...verdictExitCodes(results, serialGroups, appExitTargets),
        ...(loaded.config?.failOnSkippedFailure === true && someSkippedAfterFailure(results, serialGroups) ? [1] : []),
        ...runErrors.map((runError) => exitCodeForCategory(runError.error.category)),
        ...(interruptController.signal.aborted ? [130] : []),
      ].filter((code) => code !== 130 || !(runAborted || stoppedEarly)),
    );

  let git: GitInfo | undefined;
  const ci: CiInfo | undefined = redactCi(await detectCi(env), redactStaticSecrets(loaded.config?.allSecrets));
  let lastRun: Report1Document | undefined;
  let lastRuns: Report1Document | undefined;
  let rerunCollection: RerunCollection = { testIds: new Set(), uncollectedFiles: new Set(), targetIds: new Set() };
  let sinceLastRun: SinceLastRun | undefined;
  let filterReport: readonly ReportFilter[] = [];
  let changesReport: ReportChanges | undefined;
  let pendingNonRun: readonly ResultRecord[] = [];
  let selectedPairs: readonly TestTargetPair[] = [];
  const buildRunReport = (exitCode: RunExitCode): Report1Document => {
    const document = buildReport({
      runId,
      config: loaded.config,
      git,
      ci,
      startedAt,
      heldMs,
      status: statusOf(exitCode),
      exitCode,
      results,
      serialGroups,
      runErrors,
      changes: changesReport,
      filters: filterReport,
      explore: options.tests?.explore?.snapshot(),
      shard: loaded.config === undefined ? undefined : options.shard,
      systemLoad,
    });
    const carried = lastRun === undefined ? undefined : carryForward(lastRun, document, rerunCollection);
    return carried === undefined ? document : { ...document, run: { ...document.run, carried } };
  };

  const writeCanonicalReport = async (config: ResolvedRunConfig, document: Report1Document): Promise<string | undefined> => {
    const target = outputLayout(config.output).report;
    try {
      await writeJsonReport(target, document);
      return target;
    } catch (cause) {
      recordFailure(
        new E2EError(
          'infrastructure',
          'REPORT_WRITE_FAILED',
          `the canonical report could not be written: ${errorMessage(cause)}`,
          { cause },
        ),
        'report',
      );
      return undefined;
    }
  };


  const timingsPath = (config: ResolvedRunConfig): string =>
    options.timings === undefined ? outputLayout(config.output).timings : path.resolve(config.projectRoot, options.timings);

  const writeTimingsHistory = async (config: ResolvedRunConfig, document: Report1Document, history: ReadonlyMap<string, number>): Promise<void> => {
    try {
      await writeTimings(document, {
        timingsPath: timingsPath(config),
        history,
        projectRoot: config.projectRoot,
        targets: new Set(config.targets.map((target) => target.name)),
      });
    } catch (cause) {
      process.stderr.write(`e2e: the timings history could not be written: ${errorMessage(cause)}\n`);
    }
  };

  const writeAiTrace = async (config: ResolvedRunConfig): Promise<string | undefined> => {
    if (aiTrace === undefined) return undefined;
    const target = outputLayout(config.output).aiTrace;
    try {
      await writeTextReport(target, `${JSON.stringify(aiTrace.document())}\n`);
      return target;
    } catch (cause) {
      recordFailure(
        new E2EError(
          'infrastructure',
          'REPORT_WRITE_FAILED',
          `the AI trace could not be written: ${errorMessage(cause)}`,
          { cause },
        ),
        'report',
      );
      return undefined;
    }
  };

  const writeWithReruns = async (config: ResolvedRunConfig, document: Report1Document): Promise<void> => {
    const target = outputLayout(config.output).withReruns;
    try {
      if (lastRuns === undefined) await rm(target, { force: true });
      else await writeJsonReport(target, foldLastRun(document, lastRuns));
    } catch (cause) {
      process.stderr.write(`e2e: ${path.basename(target)} could not be written: ${errorMessage(cause)}\n`);
    }
  };

  const tracePageOptions = (config: ResolvedRunConfig) => ({
    projectRoot: config.projectRoot,
    resultsRoot: outputLayout(config.output).results,
    cacheDir: config.cache.store === undefined ? config.cache.dir : undefined,
  });

  let earlyTraces: Promise<void> = Promise.resolve();
  let earlyTraceFailed = false;
  const settledWith = (result: ResultRecord): { results: ResultRecord[]; serialGroups: SerialGroupRecord[] } | undefined => {
    const unsettled = result.serialGroupId === undefined ? undefined : unsettledGroups.get(result.serialGroupId);
    if (unsettled === undefined) return { results: [result], serialGroups: [] };
    unsettled.results.push(result);
    if (unsettled.results.length < unsettled.group.memberTestIds.length) return undefined;
    unsettledGroups.delete(unsettled.group.id);
    return { results: unsettled.results, serialGroups: [unsettled.group] };
  };

  const writeEarlyTrace = (result: ResultRecord): void => {
    const config = testsStarted ? loaded.config : undefined;
    if (config === undefined) return;
    const finished = settledWith(result);
    if (finished === undefined) return;
    const traced = tracedResultIds(finished.results, finished.serialGroups);
    if (traced.size === 0) return;
    earlyTraces = earlyTraces
      .then(() =>
        writeTracePages(
          { run: { id: runId, runner: runnerInfo(), explore: options.tests?.explore?.snapshot(), ...reportResults({ config, ...finished }) } },
          traced,
          { ...tracePageOptions(config), running: true },
        ),
      )
      .then(
        () => undefined,
        (cause: unknown) => {
          if (earlyTraceFailed) return;
          earlyTraceFailed = true;
          notice({ source: { kind: 'run' }, level: 'warning', message: `a trace page could not be written while the run was going: ${errorMessage(cause)}` });
        },
      );
  };

  const writeTraces = async (config: ResolvedRunConfig, document: Report1Document): Promise<TracePages> => {
    await earlyTraces;
    try {
      return await writeTracePages(document, tracedResultIds(results, serialGroups), tracePageOptions(config));
    } catch (cause) {
      process.stderr.write(`e2e: the trace pages could not be written: ${errorMessage(cause)}\n`);
      return new Map();
    }
  };

  const writeReports = async (config: ResolvedRunConfig, document: Report1Document): Promise<string | undefined> => {
    const report = outputLayout(config.output).report;
    const timings = timingsPath(config);
    const history = await loadTimings(timings, report);
    if (timings !== report) await writeTimingsHistory(config, document, history);
    const reportPath = await writeCanonicalReport(config, document);
    if (reportPath !== undefined) await writeWithReruns(config, document);
    return reportPath;
  };

  let testsStarted = false;
  let finished = false;

  const finish = async (): Promise<RunOutcome> => {
    const written = testsStarted ? loaded.config : undefined;
    const aiTracePath = written === undefined ? undefined : await writeAiTrace(written);
    const document = buildRunReport(currentExitCode());
    const recorded = runErrors.length;
    const [reportPath, traces] = written === undefined
      ? [undefined, new Map<string, string>()] as const
      : await Promise.all([writeReports(written, document), writeTraces(written, document)]);
    const exitCode = currentExitCode();
    const report = runErrors.length === recorded ? document : buildRunReport(exitCode);
    if (loaded.config !== undefined) {
      const failedSkips = loaded.config.failOnSkippedFailure ? failedSkipIds(results, serialGroups) : new Set<string>();
      await recordSinceLastRun(outputLayout(loaded.config.output).sinceLastRun, sinceLastRun, report, rerunCollection.testIds, { pairs: selectedPairs, failedSkips });
    }
    const status = report.run.status;
    setSecretRegistry(undefined);
    pauses.end();
    emit({
      type: 'run-finished',
      status,
      exitCode,
      durationMs: report.run.durationMs,
      ...(reportPath === undefined ? {} : { reportPath }),
      ...(aiTracePath === undefined ? {} : { aiTracePath }),
      ...(traces.size === 0 ? {} : { traces: Object.fromEntries(traces) }),
      ...(systemLoad === undefined ? {} : { systemLoad }),
    });
    processOutput?.showThrough(undefined);
    if (!host.showsRun() && options.quiet !== true) {
      for (const error of report.run.errors) process.stderr.write(failureLine(error));
    }
    if (debug.enabled) {
      process.stderr.write(debug.summary());
      process.stderr.write(agentStepTable(results, serialGroups));
      if (written !== undefined && reportPath !== undefined) process.stderr.write(`[e2e debug] report ${path.relative(written.projectRoot, reportPath) || reportPath}\n`);
    }
    const outputDir = loaded.config?.output ?? path.resolve(cwd, options.output ?? '.e2e');
    await host.finish({
      report,
      status,
      exitCode,
      projectRoot: loaded.config?.projectRoot ?? cwd,
      reportPath,
      outputDir,
      artifactsRoot: outputLayout(outputDir).results,
      aiTracePath,
      traces,
      ...(lastRuns === undefined ? {} : { lastRun: lastRuns }),
      redact: redactStaticSecrets(loaded.config?.allSecrets),
    });
    return { exitCode, status, report, reportPath, aiTracePath, results, config: loaded.config };
  };

  if (loaded.config === undefined) {
    recordFailure(loaded.error, 'config');
    return finish();
  }
  if (options.hold?.steps === true && options.hold.keyboard !== true && activeReporters.some((reporter) => builtinId(reporter) === 'json')) {
    recordFailure(
      new ConfigurationError('INVALID_CONFIG', '--step cannot run with the reporter "json" without a terminal: the commands that step the run would print the report among the steps'),
      'config',
    );
    return finish();
  }
  if (aiTrace !== undefined) {
    try {
      await loadAiTraceSdk();
    } catch (cause) {
      recordFailure(cause, 'config');
      return finish();
    }
  }
  const config = loaded.config;
  git = redactGit(await (gitPending ?? detectGit(config.projectRoot, env)), redactStaticSecrets(config.allSecrets));

  setSecretRegistry(config);
  const runAgent = config.agentNames.length === 1 ? config.agent : undefined;
  const runJudge = runAgent?.judge?.model === runAgent?.model?.model ? undefined : runAgent?.judge;
  const selected = selectRunTargets(config.targets, options.targetIds);
  emit({
    type: 'run-started',
    runId,
    projectId: config.projectId,
    projectRoot: config.projectRoot,
    artifactsRoot: outputLayout(config.output).results,
    runner: runnerInfo(),
    environment: machineInfo(),
    ...(git === undefined ? {} : { git }),
    ...(ci === undefined ? {} : { ci }),
    ...(options.shard === undefined ? {} : { shard: { index: options.shard.index, total: options.shard.total } }),
    targets: (selected.targets ?? config.targets).map((target) => target.name),
    ...(config.agentNames.length === 1 && config.agentNames[0] === 'default' ? {} : { agents: config.agentNames }),
    ...(runAgent?.model === undefined ? {} : { model: staticOutputLedger(config.allSecrets).redact(modelLabel(runAgent.model)) }),
    ...(runJudge === undefined ? {} : { judge: staticOutputLedger(config.allSecrets).redact(modelLabel(runJudge)) }),
    ...(options.hold?.steps === true ? { stepping: true } : {}),
  });

  const executeRun = async (): Promise<void> => {
    const interrupted = interruptController.signal;
    if (interrupted.aborted) return;

    if ('error' in selected) {
      recordFailure(selected.error, 'collection');
      return;
    }

    const setupStep = async <T>(step: SetupStep, work: () => Promise<T>, outcomeOf: (result: T) => SetupOutcome | undefined = () => undefined): Promise<T> => {
      emit({ type: 'setup', step, state: 'started' });
      const startedMs = Date.now();
      const result = await work();
      const outcome = outcomeOf(result);
      if (!interrupted.aborted) emit({ type: 'setup', step, state: 'finished', durationMs: Date.now() - startedMs, ...(outcome === undefined ? {} : { outcome }) });
      return result;
    };

    let planned: { collection: Collection; filters: SelectionFilters; selection: Selection };
    try {
      planned = await setupStep({ kind: 'collect' }, () =>
        debug.time('collect', async () => {
          const collection =
            options.tests === undefined
              ? await collect(config, options.files, graph, options.selection, interrupted)
              : collectInMemory(
                  config.projectRoot,
                  options.tests.file,
                  options.tests.registration,
                  consumesSession(options.tests.registration) ? await collectSetups(config, interrupted) : undefined,
                );
          const inputs = await selectionInputs(options, config);
          lastRun = inputs.lastRun;
          const uncollectedTargets = new Map(
            collection.uncollected.flatMap((entry) => (entry.targets === undefined ? [] : [[entry.file, entry.targets] as const])),
          );
          rerunCollection = {
            testIds: new Set(collection.tests.map((test) => test.id)),
            uncollectedFiles: new Set(collection.uncollected.map((skipped) => skipped.file)),
            targetIds: new Set(config.targets.map((target) => target.name)),
            uncollectedTargets,
          };
          if (lastRun !== undefined) {
            rerunCollection = { ...rerunCollection, ...configPairs(collection, config, rerunPairKey) };
            const history = (await readWithReruns(outputLayout(config.output).withReruns, lastRun)) ?? lastRun;
            lastRuns = retainCollectedHistory(history, rerunCollection);
          }
          const flags = options.passWithNoTests !== undefined ? { passWithNoTests: options.passWithNoTests } : {};
          return { collection, filters: inputs.filters, selection: select(collection, config, inputs.filters, flags) };
        }),
      );
    } catch (cause) {
      if (!interrupted.aborted) recordFailure(cause, 'collection');
      return;
    }
    const { collection } = planned;
    let selection = planned.selection;
    if (!interrupted.aborted) {
      for (const skipped of collection.uncollected) {
        const why = skippedFileReason(skipped.file, options.tests, collection.includedFiles);
        notice({ source: { kind: 'collect' }, level: 'warning', message: `skipped ${skipped.file}, ${why} and which failed to collect: ${skipped.reason}` });
      }
    }

    let relevance: ReadonlyMap<string, number> = new Map();
    const since = changeBase(options);
    if (since !== undefined) {
      try {
        const filtered = await filterSelection(selection, {
          config,
          collection,
          selectionFilters: planned.filters,
          since,
          signal: interrupted,
          notice,
          step: (name, work) => setupStep({ kind: 'filter', name }, () => debug.time('filter', work), (call) => (call.outcome === 'answered' ? undefined : call.outcome)),
          timeoutMs: options.filterTimeout,
        });
        selection = filtered.selection;
        relevance = filtered.relevance;
        filterReport = filtered.records;
        changesReport = filtered.changes;
        sinceLastRun = filtered.sinceLastRun;
        const ranking = rankingNotice(selection, relevance);
        if (ranking !== undefined) notice({ source: { kind: 'filter' }, level: 'info', message: ranking });
      } catch (cause) {
        if (!interrupted.aborted) recordFailure(cause, 'filter');
        return;
      }
    }
    selection = repeatEach(selection, options.repeatEach ?? 1);
    selectedPairs = selection.pairs;
    pendingNonRun = selection.pairs.filter((pair) => pair.test.kind !== 'setup' && pair.disposition !== 'run').map(nonRunResult);

    for (const message of options.tests?.notices ?? []) notice({ source: { kind: 'run' }, level: 'info', message });
    for (const message of recordingNotices(selection.perTarget, { explore: options.tests?.explore !== undefined })) notice({ source: { kind: 'run' }, level: 'warning', message });
    for (const message of emptyTargetNotices(selection)) notice({ source: { kind: 'run' }, level: 'warning', message });

    const workerConfigPath = options.rawConfig === undefined && options.tests === undefined ? config.configPath : undefined;
    const inProcess = workerConfigPath === undefined;
    const runWorkers = inProcess ? 1 : config.workers;
    let plans = buildWorkPlans(selection, collection, config.projectRoot, runWorkers, options.tests?.file);
    const previous = runWorkers > 1 ? await loadTimings(timingsPath(config), outputLayout(config.output).report) : undefined;
    const order: WorkOrder = {
      relevanceOf: (testId) => relevance.get(testId) ?? 0,
      durationOf: (targetName, file) => previous?.get(fileDurationKey(targetName, file)),
    };
    plans = orderWorkPlans(plans, order);
    const maxDuration = options.maxDuration ?? config.maxDuration;
    const source = options.maxDuration === undefined ? 'maxDuration' : '--max-duration';
    const timeLimit: TimeLimit | undefined = maxDuration === undefined ? undefined : { ms: maxDuration, source };

    const pendingAppFailures: TargetFailure[] = [];
    let receiveAppFailure = (failure: TargetFailure): void => { pendingAppFailures.push(failure); };
    const activeTargets = plans.filter((plan) => plan.setupUnits.length + plan.fileUnits.length > 0).map((plan) => plan.target);
    const hasWork = activeTargets.length > 0;
    const starting = hasWork ? servicesToStart(config.services, activeTargets.flatMap((target) => target.needs)) : [];
    const serviceStep = (name: string) => ({ kind: 'service' as const, name, label: `service "${name}"` });
    if (hasWork) {
      const dependents = (serviceName: string): readonly string[] =>
        activeTargets
          .filter((target) => servicesToStart(starting, target.needs).some((entry) => entry.name === serviceName))
          .map((target) => target.name);
      const startup = new AbortController();
      const signal = AbortSignal.any([interrupted, startup.signal]);
      const failed = (cause: unknown, phase?: ErrorPhase): void => {
        if (signal.aborted) return;
        startup.abort();
        recordFailure(cause, phase);
      };
      const startingServices = debug.time('services.start', () =>
        startServices(starting, {
          signal,
          force: forceController.signal,
          starting: (name) => emit({ type: 'setup', step: serviceStep(name), state: 'started' }),
          ready: (name, durationMs) => emit({ type: 'setup', step: serviceStep(name), state: 'finished', durationMs }),
          startFailed: failed,
          stopFailed: (cause) => recordFailure(cause, 'cleanup'),
          projectRoot: config.projectRoot,
          env,
          notice: (name, message, level) => notice({ source: { kind: 'service', name }, level, message }),
          failed: (service, cause) => receiveAppFailure({ targetNames: dependents(service), error: serializeError(cause) }),
        }),
      ).catch((cause: unknown) => failed(cause));
      const provisioning = withinCleanupBudget(stopsSettled(), { signal, timeoutMs: config.cleanupTimeout }).then(() =>
        debug.time('engine.provision', () =>
          provisionEngines(
            plans, runWorkers, engines, allocations,
            {
              runId,
              projectRoot: config.projectRoot,
              signal,
              headed: options.headed ?? false,
              notice: (target, message, level = 'info') => notice({ source: { kind: 'prepare', target }, level, message }),
            },
            emit,
          ),
        ),
      ).catch((cause: unknown) => failed(cause, 'launch'));
      const provisioned = withAbort(provisioning, signal, cancelledError)
        .catch(() => withTimeout(provisioning, config.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'an engine was still preparing when the cleanup budget ended')))
        .catch((cause: unknown) => {
          leaveWorkBehind();
          recordFailure(cause, 'cleanup');
          const onFailure = (failure: unknown): void => {
            if (!finished) recordFailure(failure, 'cleanup');
          };
          void provisioning.then(() => trackStop(engines.close({ timeoutMs: config.cleanupTimeout, onFailure })));
        });
      const [started, prepared] = await Promise.all([startingServices, provisioned]);
      services = started ?? NO_SERVICES;
      if (signal.aborted || !prepared) return;
      plans = orderWorkPlans(prepared, order);
    }

    const targetViews = targetServiceViews(config, starting, services);
    const agents = options.tests?.agents === undefined ? config.agents : new Map([...config.agents, ...options.tests.agents]);
    for (const view of new Set(activeTargets.map((target) => targetViews.get(target.name)!))) {
      checkAgentTools(agents, copyServiceValues(view));
    }

    if (interrupted.aborted) return;

    const tests = collectedTests(config.projectRoot, selection);
    for (const test of tests) titlePaths.set(test.testId, test.titlePath);
    const files = plannedFiles(selection);
    startedAt = timestamp();
    emit({ type: 'plan', total: selection.pairs.length, files });
    emit({
      type: 'collected',
      total: selection.pairs.length,
      files,
      repeatEach: options.repeatEach ?? 1,
      tests,
    });
    options.tests?.explore?.subscribe((progress) => emit({ type: 'explore', progress }));

    if (interrupted.aborted) return;
    const layout = outputLayout(config.output);
    const store = SessionStore.create(runId, layout.sessions);
    const keep = lastRun === undefined ? undefined : new Set([...reportArtifactPaths(lastRun), ...reportArtifactPaths(lastRuns ?? lastRun)]);
    const rerunDir = keep === undefined ? undefined : nextRerunDir(keep);
    const startTests = async (): Promise<boolean> => {
      validateOutput(config, 'cleanup');
      try {
        if (keep === undefined) await rm(layout.results, { recursive: true, force: true });
        else await pruneArtifacts(layout.results, keep);
      } catch (cause) {
        recordFailure(cause, 'launch');
        return false;
      }
      testsStarted = true;
      sessionStore = store;
      return true;
    };
    const waitForWorker = !inProcess && hasWork;
    if (waitForWorker) validateOutput(config, 'bootstrap');
    else if (!(await startTests())) return;

    const reservations = new HostReservations((engine, target) => {
      const allocation = allocations.get(target);
      return { reservedResources: engines.reservedResources(engine), count: allocation?.workers ?? 0, limit: allocation?.limit };
    });
    const NON_STEP_REPORTERS = new Set<BuiltinReporter>(['dot', 'line', 'json', 'junit', 'markdown', 'ctrf']);
    const streamProgress =
      options.onEvent !== undefined ||
      options.hold?.steps === true ||
      options.tests?.explore !== undefined ||
      activeReporters.some((reporter) => {
        const onEvent: unknown = Reflect.get(reporter, 'onEvent');
        if (onEvent === undefined) return false;
        const mark = builtinMark(reporter);
        return mark === undefined || mark.onEvent !== onEvent || !NON_STEP_REPORTERS.has(mark.id);
      });
    const workerOptions = {
      runId, rerunDir, headed: options.headed ?? false, holdSteps: options.hold?.steps === true,
      streamProgress,
      reserveHost: reservations.reserve,
      targetViews,
      resourceFor: (target: string, slot: number) => allocations.get(target)?.resources?.[slot],
    };
    const spawnInProcess = async (): Promise<SpawnUnitRunner> => {
      const { inProcessSpawner } = await import('./in-process.ts');
      const start = inProcessSpawner({ ...workerOptions, config, selection, inMemory: options.tests, sessionStore: store, debug });
      return (...args) => (inProcessWorker = start(...args));
    };
    const spawn =
      workerConfigPath === undefined
        ? await spawnInProcess()
        : childProcessSpawner({
            ...workerOptions,
            configPath: workerConfigPath,
            projectRoot: config.projectRoot,
            configDigest: config.configDigest,
            cli,
            output: config.output,
            sessionKeyBase64: store.exportKeyForWorker(),
            debug: debug.enabled,
            aiTrace: aiTrace !== undefined,
            env,
          });

    const hold = options.hold;
    pendingNonRun = [];
    const loadMonitor = startSystemLoadMonitor();
    const schedule = () =>
      runUnits({
        plans,
        workers: runWorkers,
        ...(options.maxFailures === undefined ? {} : { maxFailures: options.maxFailures }),
        ...(timeLimit === undefined ? {} : { timeLimit }),
        spawn,
        ...(waitForWorker ? { beforeFirstUnit: startTests } : {}),
        ...(hold === undefined ? {} : {
          beforeStep: (step, context) => hold.ask(step, {
            ...context,
            attach: async (attachId, sessionId, gateway, openingSignal) => {
              const attached = await context.attach(attachId, sessionId, gateway, openingSignal);
              return { ...attached, opening: { ...attached.opening, telemetryEnabled: config.telemetry !== false } };
            },
            show: pauses.show.bind(pauses),
          }),
        }),
        interruptGraceMs: config.timeout + config.cleanupTimeout,
        interruptSignal: interrupted,
        externalInterruptSignal: externalInterruptController.signal,
        forceSignal: forceController.signal,
        forceGraceMs: config.cleanupTimeout + FORCE_KILL_MARGIN_MS,
        subscribeTargetFailures: (receive) => {
          receiveAppFailure = receive;
          for (const failure of pendingAppFailures.splice(0)) receive(failure);
          return () => { receiveAppFailure = () => undefined; };
        },
        events: {
          onResult: recordResult,
          onSerialGroup: (group) => {
            serialGroups.push(group);
            unsettledGroups.set(group.id, { group, results: [] });
            emit({ type: 'serial-group', group });
          },
          onRunError: recordRunError,
          onRunAbort: abortRun,
          onFailureLimit: stopEarly,
          onTimeLimit: () => {
            stoppedEarly = true;
          },
          onHoldChange: (total, heldSince) => {
            heldMs = total;
            loadMonitor.setHeld(heldSince !== null);
            emit({ type: 'run-hold', heldMs, heldSince });
          },
          onActiveWorkers: (active) => loadMonitor.observeWorkers(active),
          onTestStart: (start, targetName) =>
            emit({ type: 'test-started', ...start, target: targetName }),
          onAttemptStarted: (pair, index, targetName) =>
            emit({ type: 'attempt-started', ...pair, target: targetName, index }),
          onAttemptFinished: (pair, attempt, targetName) =>
            emit({ type: 'attempt-finished', ...pair, target: targetName, attempt: toEventAttempt(attempt) }),
          onProgress: (pair, targetName, progress) =>
            emit({ type: 'step', testId: pair.testId, agent: pair.agent, repeat: pair.repeat, target: targetName, progress }),
          onOutput: (output, targetName) => emit({ type: 'output', target: targetName, ...output }),
          onNotice: (message, target) => notice({ source: { kind: 'worker', target }, level: 'info', message }),
          onDebug: (snapshot) => debug.merge(snapshot),
          onAiTrace: (snapshot) => aiTrace?.merge(snapshot),
        },
      });
    appExitTargets = await debug.time('scheduler', () =>
      aiTrace && inProcess ? aiTrace.run(schedule) : schedule(),
    ).finally(() => {
      const measured = loadMonitor.stop();
      systemLoad =
        measured === undefined
          ? undefined
          : applyLoadWarning(
              measured,
              ranUnstable(
                [...results, ...serialGroups],
                runErrors.map(({ error }) => error),
              ),
            );
    });
  };

  const interrupt = (mode: 'graceful' | 'forced'): void => {
    if (mode === 'forced') interrupt('graceful');
    if (mode === 'graceful' && !externalInterruptController.signal.aborted) externalInterruptController.abort();
    const controller = mode === 'graceful' ? interruptController : forceController;
    if (controller.signal.aborted) return;
    controller.abort();
    emit({ type: 'run-interrupted', mode });
  };
  const bridges = (
    [
      [options.interruptSignal, 'graceful'],
      [options.forceSignal, 'forced'],
    ] as const
  ).map(([signal, mode]) => {
    const onAbort = (): void => interrupt(mode);
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    return () => signal?.removeEventListener('abort', onAbort);
  });
  const releaseUncaught = options.catchUncaught === true ? catchUncaughtErrors(endOnUncaught) : () => undefined;
  try {
    try {
      await executeRun();
    } catch (cause) {
      recordFailure(cause);
    }
    for (const result of pendingNonRun) recordResult(result);
    for (const teardown of [
      () => engines.close({ timeoutMs: config.cleanupTimeout, onFailure: (cause) => recordFailure(cause, 'cleanup') }),
      () => sessionStore?.cleanup(),
      () => services.stop((cause) => recordFailure(cause, 'cleanup')),
    ]) {
      try {
        await teardown();
      } catch (cause) {
        recordFailure(cause);
      }
    }
    if (options.catchUncaught === true) await eventLoopTurn();
    releaseUncaught();
    finished = true;
    return await finish();
  } finally {
    releaseUncaught();
    for (const release of bridges) release();
  }
}

async function eventLoopTurn(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setImmediate(resolve));
}

function skippedFileReason(file: string, tests: InMemoryTests | undefined, includedFiles: ReadonlySet<string> | undefined): string {
  if (tests !== undefined) return 'collected only for its setup tests';
  if (includedFiles?.has(file) === false) return 'which selection.include left out';
  return 'which no positional selected';
}

async function provisionEngines(
  plans: readonly TargetWorkPlan[],
  runWorkers: number,
  engines: EngineResources,
  allocations: Map<string, TargetAllocation>,
  scope: ProvisionScope,
  emit: (fact: RunEventFact) => void,
): Promise<TargetWorkPlan[]> {
  const prepared: TargetWorkPlan[] = [];
  for (const plan of plans) {
    const { target } = plan;
    const engine = target.engine;
    const slots = plannedSlots(plan, runWorkers);
    if (slots === 0 || engine.provision === undefined || scope.signal.aborted) {
      prepared.push(plan);
      continue;
    }
    const step: SetupStep = { kind: 'prepare', target: target.name, engine: engine.name };
    emit({ type: 'setup', step, state: 'started' });
    const startedMs = Date.now();
    const allocation = await provisionResources(engines, target, slots, scope);
    if (allocation.workers > 0) allocations.set(target.name, allocation);
    const { workers } = allocation;
    const capped = workers < slots ? withWorkerCap(plan, workers) : plan;
    prepared.push(allocation.resources === undefined ? capped : { ...capped, workers });
    if (!scope.signal.aborted) {
      emit({ type: 'setup', step, state: 'finished', durationMs: Date.now() - startedMs });
    }
  }
  return prepared;
}

interface SelectionInputs {
  readonly filters: SelectionFilters;
  readonly lastRun: Report1Document | undefined;
}

type SelectionRunOptions = Pick<
  RunOptions,
  | 'configPath'
  | 'rawConfig'
  | 'files'
  | 'selection'
  | 'tags'
  | 'tagMode'
  | 'excludeTags'
  | 'grep'
  | 'grepInvert'
  | 'lastFailed'
  | 'freshGraph'
  | 'shard'
  | 'changedSince'
  | 'sinceLastRun'
  | 'targetIds'
  | 'passWithNoTests'
  | 'output'
  | 'maxFailures'
  | 'maxDuration'
  | 'repeatEach'
>;

export function toSelectionRunOptions(options: ListOptions): SelectionRunOptions & Pick<RunOptions, 'cwd' | 'env'> {
  const {
    config, targets, cwd, files, selection, tags, tagMode, excludeTags, grep, grepInvert, lastFailed, shard, changedSince, sinceLastRun,
    passWithNoTests, output, env, ...unlisted
  } = options;
  unlisted satisfies Record<string, never>;
  return {
    cwd, files, selection, tags, tagMode, excludeTags, grep, grepInvert, lastFailed, shard, changedSince, sinceLastRun, passWithNoTests, output, env,
    ...(typeof config === 'string' ? { configPath: config } : {}),
    ...(config !== undefined && typeof config !== 'string' ? { rawConfig: config } : {}),
    ...(targets !== undefined ? { targetIds: targets } : {}),
  };
}

function toListedPair(projectRoot: string, pair: TestTargetPair): ListedPair {
  return {
    id: resultId(pair.test.id, pair.target.name, pair.agent),
    file: pair.test.file,
    title: pair.test.title,
    titlePath: pair.test.titlePath,
    kind: pair.test.kind,
    tags: pair.test.tags,
    source: projectSource(projectRoot, pair.test.source, pair.test.file),
    session: pair.options.session,
    sessions: pair.test.sessions,
    serialId: pair.test.serialId,
    target: pair.target.name,
    agent: pair.agent,
    disposition: pair.disposition,
    ...(pair.skip === undefined ? {} : { reason: pair.skip.reason }),
    ...(pair.skip?.filter === undefined ? {} : { filter: pair.skip.filter }),
  };
}

async function selectionInputs(options: SelectionRunOptions, config: ResolvedRunConfig): Promise<SelectionInputs> {
  const lastRun =
    options.lastFailed === true ? await readLastRun(outputLayout(config.output).report) : undefined;
  const filters: SelectionFilters = {
    ...(lastRun !== undefined ? { lastFailed: lastFailedIds(lastRun) } : {}),
    ...(options.shard !== undefined ? { shard: options.shard } : {}),
    ...(options.tags !== undefined ? { tags: options.tags } : {}),
    ...(options.tagMode !== undefined ? { tagMode: options.tagMode } : {}),
    ...(options.excludeTags !== undefined ? { excludeTags: options.excludeTags } : {}),
    ...(options.grep !== undefined ? { grep: options.grep } : {}),
    ...(options.grepInvert !== undefined ? { grepInvert: options.grepInvert } : {}),
    ...(options.targetIds !== undefined ? { targetIds: options.targetIds } : {}),
  };
  return { filters, lastRun };
}

function validateRunOptions(options: SelectionRunOptions): void {
  positiveInt(options.maxFailures, 'maxFailures');
  timerMs(options.maxDuration, 'maxDuration');
  positiveInt(options.repeatEach, 'repeatEach');
  if (options.shard !== undefined) {
    if (typeof options.shard !== 'object' || options.shard === null) {
      throw new ConfigurationError('INVALID_CONFIG', `shard must be { index, total }, got ${describeValue(options.shard)}`);
    }
    if (options.shard.total === undefined) {
      throw new ConfigurationError('INVALID_CONFIG', 'shard.total is required');
    }
    if (options.shard.index === undefined) {
      throw new ConfigurationError('INVALID_CONFIG', 'shard.index is required');
    }
    const total = positiveInt(options.shard.total, 'shard.total');
    boundedInt(options.shard.index, 'shard.index', 1, total!);
  }
  changeBase(options);
}

async function loadRunConfig(
  options: SelectionRunOptions,
  cwd: string,
  overrides: { env: NodeJS.ProcessEnv; cli: RunCliOverrides; outputMode?: 'inspect' },
  graph?: string,
): Promise<ResolvedRunConfig> {
  await preloadBuiltinReportersIfNeeded();
  validateRunOptions(options);
  if (options.rawConfig !== undefined) {
    return resolveConfig(options.rawConfig, {
      projectRoot: cwd,
      ...(options.configPath === undefined ? {} : { configPath: options.configPath }),
      ...overrides,
    });
  }
  const discovered = discoverConfig(cwd, options.configPath);
  if (discovered.configPath === undefined) throw missingConfigError(cwd);
  const raw = await loadConfigModule(discovered.configPath, { graph });
  return resolveConfig(raw, {
    projectRoot: discovered.projectRoot,
    configPath: discovered.configPath,
    ...overrides,
  });
}

function selectRunTargets(
  targets: readonly ResolvedTarget[],
  targetIds: readonly string[] | undefined,
): { readonly targets: readonly ResolvedTarget[] } | { readonly error: unknown; readonly targets?: undefined } {
  try {
    return { targets: selectTargets(targets, targetIds) };
  } catch (error) {
    return { error };
  }
}

function plannedFiles(selection: Selection): { file: string; target: string; tests: number }[] {
  const files = new Map<string, { file: string; target: string; tests: number }>();
  for (const pair of selection.pairs) {
    if (pair.disposition === 'filtered') continue;
    const key = `${pair.target.name}\u0000${pair.test.file}`;
    const entry = files.get(key);
    if (entry === undefined) {
      files.set(key, { file: pair.test.file, target: pair.target.name, tests: 1 });
    } else {
      entry.tests += 1;
    }
  }
  return [...files.values()];
}

function verdictExitCodes(results: readonly ResultRecord[], serialGroups: readonly SerialGroupRecord[], appExitTargets: ReadonlySet<string>): number[] {
  const codes: number[] = [0];
  for (const verdict of [...results, ...serialGroups]) {
    switch (verdict.status) {
      case 'failed':
      case 'timed-out':
        codes.push(1);
        for (const attempt of verdict.attempts) {
          if (attempt.error !== undefined) codes.push(exitCodeForCategory(attempt.error.category));
        }
        break;
      case 'interrupted':
        if (!appExitTargets.has('target' in verdict ? verdict.target.name : verdict.targetId)) codes.push(130);
        break;
      default:
        break;
    }
    for (const cleanupError of cleanupErrorsOf(verdict.attempts)) {
      codes.push(exitCodeForCategory(cleanupError.category));
    }
  }
  return codes;
}

function redactStaticSecrets(secrets: ResolvedRunConfig['allSecrets'] | undefined): (text: string) => string {
  if (secrets === undefined) return (text: unknown) => redactProviderKeys(String(text));
  const { redact } = staticOutputLedger(secrets);
  return (text: unknown) => redact(String(text));
}

function collectedTests(projectRoot: string, selection: Selection): CollectedTestInfo[] {
  return selection.pairs.filter((pair) => pair.repeat === 0).map((pair) => {
    const source = projectSource(projectRoot, pair.test.source, pair.test.file);
    return {
      testId: pair.test.id,
      target: pair.target.name,
      agent: pair.agent,
      file: pair.test.file,
      kind: pair.test.kind,
      title: pair.test.title,
      titlePath: [...pair.test.titlePath],
      tags: [...pair.test.tags],
      ...(source === undefined ? {} : { source }),
      ...(pair.test.serialId === undefined ? {} : { serialId: pair.test.serialId }),
      disposition: pair.disposition,
      ...(pair.skip === undefined ? {} : { reason: pair.skip.reason }),
    };
  });
}
