import type { RunEvent, RunExitCode, RunStatus } from './run/events.ts';
import type { Report1Document } from './report/build.ts';
import type { ProjectConfig } from './types/project.ts';
import type { ServiceMap } from './types/services.ts';

/** The reporters the runner ships, named by id; each is a `Reporter` on the same contract. */
export type BuiltinReporter = 'list' | 'dot' | 'line' | 'json' | 'junit' | 'markdown' | 'ctrf';

/**
 * The run's report document, the one `.e2e/report.json` holds. Its
 * `schemaVersion` names the wire format (`report-1`), pinned by
 * `schema/report-v1.schema.json` in the package.
 */
export type Report = Report1Document;

/** What a reporter receives once the run is over and its report is on disk. */
export interface FinishedRun {
  /** The report-1 document, as written. */
  readonly report: Report;
  /** The same status `report.run.status` carries. */
  readonly status: RunStatus;
  /** The exit code the process will end with. */
  readonly exitCode: RunExitCode;
  /** Absolute project root, what the terminal shows paths relative to. */
  readonly projectRoot: string;
  /** Where `report.json` was written; undefined when the run stopped before its tests, the write failed, or config never loaded. */
  readonly reportPath: string | undefined;
  /** Absolute output directory (`.e2e` unless `output` says otherwise), where `report.json` and the report files go. */
  readonly outputDir: string;
  /** Absolute directory the report's artifact paths are relative to: `<output>/results`, a directory per test. */
  readonly artifactsRoot: string;
  /** Where `--ai-trace` wrote the run's model calls, when it was requested. */
  readonly aiTracePath: string | undefined;
  /**
   * The trace the runner wrote for each test that kept one (by its `trace`
   * mode, a failed one by default), by report result id, as a path from the
   * project root (`.e2e/results/checkout-applies-the-coupon-1a2b3c4d5e6f7a8b/trace.md`).
   */
  readonly traces: ReadonlyMap<string, string>;
  /**
   * The runs `--last-failed` selected from, when the run was given that
   * flag: the run before this one, whose tests that did not fail were left
   * out here, with every rerun before it already folded in, so it holds the
   * passes of the first run however many reruns came between. A reporter
   * that keeps one place current folds this run into it with `foldLastRun`;
   * the runner writes that fold to `report-with-reruns.json` beside the report.
   */
  readonly lastRun?: Report;
  /**
   * Replaces every fixed-value secret and credential password in `text`, and
   * any run of 8 or more consecutive characters of one. The report is
   * redacted already; this is for text a reporter adds from elsewhere, such
   * as lines of a test file.
   */
  redact(text: string): string;
}

/** Rows a reporter hands back for the terminal summary: a label and its text, a URL or a path. */
export type ReporterSummary = readonly { readonly label: string; readonly text: string }[];

/**
 * One file a reporter's `reportFiles` asks the runner to write. The runner
 * writes it atomically, creating its directory, and its row prints under
 * the summary when it has a `label`.
 */
export interface ReportFile {
  /** Where it goes: absolute, or relative to the project root. Never `report.json` itself. */
  readonly path: string;
  readonly content: string;
  /** The summary row's label; its text is the path from the project root. No row without one. */
  readonly label?: string;
  /** Printed after the path in the summary row, such as `(one file, 2.1 MB)`. */
  readonly note?: string;
}

/**
 * A reporter in `reporters`, the contract the built-in `list`, `dot`, `line`,
 * `json`, `junit`, `markdown`, and `ctrf` reporters are built on, with
 * nothing the runner gives them alone. Every hook is optional, but a
 * reporter has at least one, and every reporter that has a hook gets it.
 *
 * - `onEvent` is the one live hook. It sees every run event as it happens
 *   and must not block: a throw quarantines it for the rest of the run.
 *   What user code prints is an `output` event, and a test waiting for a
 *   person a `paused` one. Event types are added over time; a reporter
 *   handles the ones it knows and ignores the rest.
 * - `reportFiles` renders the files the reporter writes; the runner writes
 *   them. A forced stop leaves it a few seconds, so a file left from the
 *   previous run rarely sits beside this run's `report.json`.
 * - `onRunFinished` runs once `report.json` and every report file are
 *   written; it is awaited within a fixed budget. Its `signal` aborts when
 *   that budget runs out or, unless the reporter is interactive, a few
 *   seconds after the run is forced to stop, so a reporter hands it to its
 *   requests and leaves nothing running behind.
 * - `onSummary` runs last, with the rows of every report file and every
 *   `onRunFinished`, the built-ins' first.
 *
 * A reporter only observes. It never answers a pause, and it can never
 * change the run's status or exit code: a hook that fails or runs out of
 * time is one line on stderr. An event is frozen, one level deep, and the
 * records it carries are shared with every other reporter: copy what you
 * want to change. Like every live value, a reporter never crosses a process
 * boundary; workers construct their own copy when they load the config
 * module and never call it, so constructing one must have no side effects.
 * `e2e run --watch` hands the same object every run.
 */
export interface Reporter {
  /** Label in diagnostics; required. */
  readonly name: string;
  /**
   * Set when the reporter shows the run to a person in the terminal, as
   * `list`, `dot`, and `line` do: what user code prints, run errors, and a test
   * waiting at a pause. The runner then prints none of them itself; without
   * an interactive reporter, or once its `onEvent` throws, it prints them on
   * stderr. Its hooks write to the terminal directly, past the redaction of
   * user output, so it prints only what the events and the report hold,
   * which are redacted already; beside `json` its stdout is on stderr. What any other reporter prints outside
   * `onSummary` is user output: redacted, and on stderr. An embedded run (`quiet`) runs none, and a
   * forced stop never cuts its `onRunFinished` short: its output is local.
   */
  readonly interactive?: boolean;
  /** Every run event as it happens. Must not block or throw. */
  onEvent?(event: RunEvent): void;
  /** The files to write for the finished run; awaited one minute, or a few seconds once the run is forced to stop. */
  reportFiles?(run: FinishedRun, signal: AbortSignal): readonly ReportFile[] | Promise<readonly ReportFile[]>;
  /** Runs once the report and the report files are written; awaited one minute, or a few seconds once the run is forced to stop. Returned rows reach `onSummary`. */
  onRunFinished?(run: FinishedRun, signal: AbortSignal): Promise<ReporterSummary | void>;
  /**
   * Runs last, even after a forced stop, with every report file's and every
   * `onRunFinished`'s rows: the built-ins' first, then the others' in
   * `reporters` order, and the finished run. It is where a reporter
   * prints: what it writes here is redacted and goes to the stream it was
   * written to, stdout included, so it can print a document of its own.
   * Beside `json`, only the JSON report is on stdout, and this prints on
   * stderr.
   */
  onSummary?(rows: ReporterSummary, run: FinishedRun): void;
}

/**
 * Leaves collected tests out of a run before anything starts. Called at most
 * once, in the runner process; workers load the config too and never call
 * it, so constructing one must have no side effects: read git, the
 * environment, or the network inside `filter`. A call that throws, returns
 * an invalid result, or runs past 5 minutes leaves nothing out. A failed call
 * scores nothing either, unless the error it throws has a `relevance`
 * property shaped like `TestFilterResult.relevance`: the run checks it as it
 * checks a result's, starts the likeliest tests first, and still warns of the
 * failure. A call past 5 minutes is abandoned, and nothing it throws after
 * that is read.
 */
export interface TestFilter {
  /** Names the filter in the report and in errors: ASCII letters, numbers, `_`, `-`, and `.`, not only dots, at most 256 characters, unique among `filters`. */
  readonly name: string;
  /** Decides which of `tests` to leave out; every test the result does not name runs. */
  readonly filter: (tests: readonly TestFilterCandidate[], context: TestFilterContext) => TestFilterResult | Promise<TestFilterResult>;
}

/** One test a filter may leave out: what names it, never its body. */
export interface TestFilterCandidate {
  /** Stable test id (`<file>::<titles>`), the report's `testId`, and the key `exclude` and `relevance` take. */
  readonly id: string;
  /** Project-relative POSIX path of the test file. */
  readonly file: string;
  /** The describe titles, then the test title. */
  readonly titlePath: readonly string[];
  /** The describe chain's tags, outermost first, then the test's own, with registered secrets masked. */
  readonly tags: readonly string[];
  /** Project-relative POSIX path of the setup test file that saves the test's session; absent when the test uses none. */
  readonly setupFile?: string;
  /**
   * Project-relative POSIX paths of the setup test files that save the
   * sessions the test starts contexts from: the one of `session` first, then
   * those of `sessions`. Absent when the test uses none.
   */
  readonly setupFiles?: readonly string[];
}

/** What a run's test filters judge: every file that differs from the base commit. */
export interface TestFilterChanges {
  /** The commit the change is measured from: the merge base of the base ref and HEAD. */
  readonly base: string;
  /** Absolute path of the git repository root, spelled as on disk like `projectRoot`; `files` are relative to it. */
  readonly root: string;
  /**
   * Repository-relative POSIX paths of every file added, modified, or
   * deleted since `base`, both paths of a rename, uncommitted and untracked
   * files included; sorted, never empty. Spelled as git prints them, which
   * on macOS is NFC while a test's `file` keeps the bytes on disk, so
   * compare a non-ASCII path with `.normalize('NFC')` on both sides.
   */
  readonly files: readonly string[];
}

/** What the runner hands a filter besides its tests. */
export interface TestFilterContext {
  /** Absolute project root, spelled as on disk like `changes.root`: symlinks resolved, names in on-disk case; a test's `file` is relative to it. */
  readonly projectRoot: string;
  /** The change the filter judges; the same for every filter of the run. */
  readonly changes: TestFilterChanges;
  /**
   * The config file this run loaded, whatever its name, as a POSIX path
   * relative to `changes.root` like `changes.files`, in its on-disk bytes
   * (compare in NFC, as with a test's `file`); `undefined` when the run was
   * given a config object or loaded one outside the repository.
   */
  readonly configFile?: string | undefined;
  /**
   * Aborts when the run is interrupted, or with a `TimeoutError` reason after
   * 5 minutes; hand it to every model and network call.
   */
  readonly signal: AbortSignal;
  /** Prints one progress line as a run notice. */
  log(line: string): void;
  /** Replaces every fixed-value secret and credential password in `text`, and any run of 8 or more consecutive characters of one. */
  redact(text: string): string;
}

/** A filter's answer: every test it does not name runs. */
export interface TestFilterResult {
  /** The tests to leave out, by `TestFilterCandidate.id`, each with the reason the report shows; a test of a serial group still runs when another test of its group does. */
  readonly exclude: Readonly<Record<string, string>>;
  /**
   * How likely each test is to fail on this change, from 0 to 1, by
   * `TestFilterCandidate.id`. Each target starts the files of the likeliest
   * tests first, in bands at 75%, 50%, and 25%, and targets go by the band of
   * their best file, ties in config order. A test no filter scores counts as
   * 0, and one several filters score keeps its highest. It never leaves a
   * test out.
   */
  readonly relevance?: Readonly<Record<string, number>>;
  /** One line about the whole decision, such as `the diff is too large to judge`. */
  readonly note?: string;
}

/**
 * The config an `e2e.config.ts` default-exports, through `defineConfig` or
 * ending in `satisfies E2EConfig`. `Services` is the type of the service
 * values, inferred by `defineConfig` from `services`.
 */
export interface E2EConfig<Services = Readonly<Record<string, unknown>>> extends ProjectConfig<Services> {
  /**
   * The run's reporters: built-in ids, each its factory from
   * `e2e/reporters` with no options, and reporter objects. `list`, `dot`, and
   * `line` show the run on stdout, or on stderr beside `json`, which prints the
   * report there; `junit` writes `<output>/junit.xml`, `markdown`
   * `<output>/summary.md`, and `ctrf` `<output>/ctrf.json`. `--reporter` replaces the built-ins only.
   */
  reporters?: readonly (BuiltinReporter | Reporter)[];
  /** Test filters, in order, run with `--changed-since`: each judges the tests the one before it kept. */
  filters?: readonly TestFilter[];
  /**
   * The app under test and its dependencies, keyed by name: `server()` for a
   * process such as a dev server, `defineService` for anything else.
   * Independent services start in parallel before the engines start, and each
   * waits only for the services in its `needs`. After the engines stop,
   * services stop in reverse order, before the services they need. A run
   * starts every service without `autoStart: false`, plus each one a selected
   * target names in its engine's `app: { service }` or in `needs` (and their
   * `needs`). `e2e run` and `e2e explore` share one instance of each across
   * all workers and targets, and `e2e mcp` shares each service across sessions
   * open on one config file. Tests read their values through the `services`
   * fixture, and `defineService` `start` and `server()` `env` functions
   * receive the values of their `needs`.
   */
  services?: ServiceMap;
  /**
   * `false` turns anonymous usage telemetry off for every command that loads
   * this config, on every machine and in CI; default `true`, which leaves the
   * choice to `e2e telemetry` and the environment.
   */
  telemetry?: boolean;
}
