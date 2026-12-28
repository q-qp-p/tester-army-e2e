import type { Engine } from '@e2e-dev/core/engine';
import type {
  AgentsConfig, CacheConfig, CacheMode, CredentialConfig, PassOptions,
  ScreenshotOptions, SecretsConfig,
} from '@e2e-dev/core/lib/types';
import type { ArtifactsConfig } from './artifacts.ts';
import type { ServiceNeeds } from './services.ts';

/**
 * Which attempts keep a trace or record a video, and which are kept.
 * `off`: none. `on`: every attempt, every recording kept.
 * `retain-on-failure`: every attempt records, only the recordings of attempts
 * that did not pass are kept. `on-first-retry`: only the first retry records,
 * so a test that passes first time costs nothing and a flaky one leaves a
 * recording of the retry. `on-all-retries`: every attempt after the first.
 */
export type RecordingMode = 'off' | 'on' | 'retain-on-failure' | 'on-first-retry' | 'on-all-retries';

/** Distinguishes a widened target annotation from the inferred engine in a config. */
export declare const targetAnnotation: 'e2e.target.annotated.v1';

/** The `expect` config key: defaults of the matchers. */
export interface ExpectConfig {
  /** Default `expect` deadline in milliseconds; default 5000. */
  timeout?: number;
  /** Default timeout and pauses for `expect(fn).toPass()`. */
  toPass?: PassOptions;
  /** Defaults for `expect.poll`. Its default deadline is `timeout`. */
  poll?: {
    /** Pauses between reads in milliseconds. Default [100, 250, 500, 1000]. The last pause is repeated. */
    intervals?: readonly number[];
  };
  /**
   * Default tolerance and scale of every `toHaveScreenshot` call. A call's
   * `threshold` and `scale` replace the config's, and a call that sets
   * `maxDiffPixels` or `maxDiffPixelRatio` uses neither of the config's.
   */
  toHaveScreenshot?: Pick<ScreenshotOptions, 'threshold' | 'maxDiffPixels' | 'maxDiffPixelRatio' | 'scale'>;
}

/**
 * One target: a named surface on the platform its engine drives.
 * What the target can do is what the handle its engine opens declares.
 * The engine factory takes the app under test, such as
 * `web({ app: { url } })` or `web({ app: { service: 'frontend' } })`.
 */
export interface Target {
  /**
   * Never set. The `Target` type alone declares it, so a target typed by an
   * annotation, and one spread from such a target, keep it, while a target
   * written in the config has no such key: `test.extend` refuses the first.
   */
  readonly [targetAnnotation]?: never;
  /** Label in reports and for `--target`; defaults to the engine's platform. */
  name?: string;
  /** The engine driving the surface: `web(...)`, `mobile(...)`, or any `Engine`. Its `platform` is the target's. */
  engine: Engine;
  /**
   * Names the app under test. Recordings and saved sessions are reused only
   * for the same app. Defaults to the name the engine gives it: the origin
   * and base path of a fixed URL, `service:<name>` for an app a service
   * serves, or a bundle ID. Set it when that name changes between deploys,
   * as a preview URL does. Never share one across different apps.
   */
  appIdentity?: string;
  /** Labels the target in the report and joins the cache and session identity digest; never gates a run. Default `test`. */
  environment?: 'test' | 'staging' | 'production';
  /**
   * Configured services the target requires, keyed by the names they have
   * in `services`, like `needs: { payments }`. A service with
   * `autoStart: false` starts when a target that runs tests needs it, or a
   * service that starts needs it. Only the targets that list it here see
   * its value.
   */
  needs?: ServiceNeeds;
  /**
   * Which attempts on this target keep a trace, in place of the config's
   * `trace`; `--trace` and a test's own `trace` win over it.
   */
  trace?: RecordingMode;
  /**
   * Which attempts on this target record a video, in place of the config's
   * `video`; `--video` and a test's own `video` win over it. A mode set here
   * is required of the engine: one that cannot record fails the attempt with
   * `UNSUPPORTED_CAPABILITY`.
   */
  video?: RecordingMode;
  /** Whether this target runs the tests of one file in parallel, in place of the config's `fullyParallel`; `--fully-parallel` wins over it. */
  fullyParallel?: boolean;
  /**
   * Whether a test on this target fails when the app threw an error nothing
   * caught, in place of the config's `failOnAppError`; a test's own wins
   * over it. On a session that reports no errors, a test it applies to
   * fails with `UNSUPPORTED_CAPABILITY`.
   */
  failOnAppError?: boolean;
  /**
   * The test files this target runs, in place of the config's `tests`: globs
   * relative to the project root in the same grammar, a leading `!`
   * excluding. A test whose file they do not match has no result on this
   * target. A setup test a selected test's session needs must be in a file
   * they match.
   */
  tests?: string | readonly string[];
  /**
   * Patterns a test's title path (its `describe` titles and its own, joined
   * by spaces, as `--grep` reads it) must match, any of them, for the test
   * to run on this target. A test that matches none has no result here.
   * Setup tests are not filtered. `--grep` filters further.
   */
  grep?: RegExp | readonly RegExp[];
  /** Patterns that keep a test off this target when its title path matches any of them; see `grep`. */
  grepInvert?: RegExp | readonly RegExp[];
}

/**
 * Project settings shared by the runner and MCP. The runner also selects
 * reporters, test filters and services.
 */
export interface ProjectConfig<Services = Readonly<Record<string, unknown>>> {
  /** Stable project id, 1 through 256 characters; defaults to the root `package.json` name. */
  projectId?: string;
  /** The surfaces tests run on; required, at least one, each naming its engine. */
  targets: readonly Target[];
  /** Test file globs relative to the project root (`*`, `?`, and a whole `**` segment; a leading `!` excludes); default every `*.e2e.ts` under `tests/`. */
  tests?: string | readonly string[];
  /** Test attempt deadline in milliseconds; default 120000. */
  timeout?: number;
  /** Engine init and attempt start budget in milliseconds; default 60000. */
  launchTimeout?: number;
  /** Budget of every engine operation in milliseconds; default 30000. */
  actionTimeout?: number;
  /**
   * The older spelling of `expect.timeout`. Setting both is `INVALID_CONFIG`.
   * @deprecated Use `expect.timeout`.
   */
  assertionTimeout?: number;
  /**
   * The older spelling of `expect.toPass`. Setting both is `INVALID_CONFIG`.
   * @deprecated Use `expect.toPass`.
   */
  toPass?: PassOptions;
  /** Defaults of the `expect` matchers. */
  expect?: ExpectConfig;
  /** Budget of each `afterEach` hook, fixture teardown, and engine cleanup in milliseconds; default 30000. */
  cleanupTimeout?: number;
  /** Retries per test, 0 through 10; default 1 in CI, else 0. */
  retries?: number;
  /** Fail the run when a test skips a retry after an earlier failed attempt; default false. */
  failOnSkippedFailure?: boolean;
  /**
   * Fails a test with `APP_ERROR` when the app threw an error nothing caught
   * during it, in the test's own context or a client it launched, and the
   * test passed otherwise; default false. A target's `failOnAppError` wins
   * over it, and a test's or a group's own over both. On a session that
   * reports no errors, a test it applies to fails with
   * `UNSUPPORTED_CAPABILITY`.
   */
  failOnAppError?: boolean;
  /**
   * Wall-clock budget for running the tests, in milliseconds; default none.
   * Once spent, the running tests end as `interrupted`, the rest are skipped,
   * and the run fails with `RUN_TIMEOUT`. `--max-duration` overrides it;
   * `e2e explore` keeps its own `--timeout`.
   */
  maxDuration?: number;
  /** Parallel workers, 1 through 1024; default 1 in CI, else half the cores. An engine may cap it lower. */
  workers?: number;
  /**
   * Runs the tests of one file at the same time on separate workers, as if
   * every file had `parallel: true`; default false, where files run in
   * parallel and a file's tests in order. A target's `fullyParallel` wins
   * over it, and `--fully-parallel` over both. A serial group still runs as
   * one unit, and `parallel: false` keeps a group or a file in order.
   */
  fullyParallel?: boolean;
  /** `{ store }` hands every artifact to a host store as it is produced. */
  artifacts?: ArtifactsConfig;
  /**
   * Which attempts keep a trace, a `trace.md` page in the test's directory
   * under `<output>/results/` telling every step, the cache's decisions, what
   * the app logged, and the screen at failure; default `retain-on-failure`. A target's `trace` wins
   * over it, `--trace [mode]` over both, and a test's own `trace` over all.
   */
  trace?: RecordingMode;
  /**
   * Which attempts record a video; default `off`. A target's `video` wins
   * over it, `--video [mode]` over both, and a test's own `video` over all.
   * Applies to the targets whose engine can record.
   */
  video?: RecordingMode;
  /**
   * The directory a run writes its results to, relative to the project root;
   * default `.e2e`. It holds `report.json`, `junit.xml`, `summary.md`, `ctrf.json`,
   * `ai-trace.json`, `results/` (cleared once the run's tests start, except on a `--last-failed` rerun),
   * `sessions/`, and the `e2e mcp` session videos under `videos/`.
   * `--output <dir>` overrides it for one run. It must be inside the project
   * root and not the root itself, may not hold a test glob's directory, and
   * is independent of `cache.dir`, which may sit inside it but not under a
   * directory the run clears.
   */
  output?: string;
  /**
   * Where `toHaveScreenshot` keeps a stored screenshot, relative to the
   * project root; default `{testFilePath}-snapshots/{arg}-{target}-{platform}{ext}`.
   * Tokens: `{testFilePath}`, `{testFileDir}`, `{testFileName}`, `{arg}` (the
   * screenshot's name), `{target}`, `{platform}` (`process.platform`), and `{ext}` (`.png`).
   */
  snapshotPathTemplate?: string;
  /**
   * The agents by name, each one plain object: the built-in agent's options,
   * or `{ executor }` for a custom brain. `default` is the one tests run
   * with; `e2e run --agent <name>` runs them with another. Every agent starts
   * from the built-in defaults: none inherits another's values. Agents never
   * cross a process boundary: workers re-resolve the config module and
   * construct their own, exactly like model instances. An `undefined` entry
   * is the agent left out.
   */
  agents?: AgentsConfig<Services>;
  /**
   * The adaptive replay cache. Opt-out: unset means
   * `read-write`, and `'off'` disables it, as does the `--no-cache` flag,
   * which wins over the config. A string is shorthand for `{ mode }`. In CI an
   * unset mode is demoted to `read-only`: a committed cache is untrusted
   * input. An explicit `read-write` is honored as the project's own statement
   * of trust in the cache it restores.
   */
  cache?: CacheMode | CacheConfig;
  /**
   * Every `toHaveScreenshot` passes without reading the screen or a stored
   * screenshot; default false. `--ignore-snapshots` turns it on for one run.
   */
  ignoreSnapshots?: boolean;
  /**
   * Named accounts. `credentials.user(name).password` is the handle of a
   * credential's password, a secret named `<name>.password`; `secrets.get()`
   * never returns it, so a credential and a secret may share a name.
   * An `undefined` entry takes its username and password from
   * `E2E_USER_<NAME>_USERNAME` and `E2E_USER_<NAME>_PASSWORD`.
   */
  credentials?: Readonly<Record<string, CredentialConfig | undefined>>;
  /**
   * Named secrets: API keys, tokens, anything sourced from the environment.
   * `secrets.get(name)` hands a test an opaque handle; the runner resolves it
   * on fill, masks it in text observations, and redacts it from logs and the
   * report. Values the app renders in plain text can still appear in
   * screenshots. An `undefined` entry takes its value from `E2E_SECRET_<NAME>`.
   */
  secrets?: SecretsConfig;
}
