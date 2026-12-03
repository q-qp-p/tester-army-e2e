/**
 * The live sessions behind `e2e mcp`. A session is a standalone attempt or a
 * connection to a held test.
 *
 * Use `open_session` to start an attempt from a project config, pass an engine
 * in a project without a config, or attach to a held test. For a held test,
 * requests reach the worker through the step socket.
 *
 * Use `tools` to read the catalog, `call` to run a catalog tool, and
 * `close_session` to end the attempt or detach from the test. Several
 * sessions can be open up to the server's limit. Pass a session ID when
 * more than one session is open.
 */

import { z } from 'zod';
import { loadAiSdkIfInstalled } from '@e2e-dev/core/lib/agent/ai-sdk';
import { openInteractiveStep, type InteractiveStep } from '../agent/interactive-step.ts';
import type { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import type { ResolvedConfig, ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import { launchesPinnedApp } from '@e2e-dev/core/lib/config/targets';
import { classifyError, ConfigurationError, errorMessage, InfrastructureError, serializeError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { NEVER_ABORTS, abortError, cancelledError } from '@e2e-dev/core/lib/internal/time';
import { LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import { allocateTargetPorts } from '../run/app-ports.ts';
import { selectTarget } from '../run/select-target.ts';
import { NO_HELD_TEST, type HeldTestAttachment } from '../run/step-attachment-wire.ts';
import { SharedProcesses } from '@e2e-dev/core/lib/run/process-pool';
import { outputLayout } from '@e2e-dev/core/lib/run/output';
import { processSecrets, registerStaticSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { openStandaloneAttempt, type OneShotAttempt } from '../run/standalone-kinds.ts';
import { copyServiceValues, NO_SERVICES, startServices, type RunServices } from '../run/services.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import type { StandaloneAttempt } from '@e2e-dev/core/lib/run/standalone-attempt';
import { selectStandaloneTest, testLocation } from '../run/standalone-test.ts';
import { createSessionCatalog, isGrammarVerb, type SessionCatalog } from '../session-tools/catalog.ts';
import { sessionFills, sessionSecretLines, sessionSecretParams } from '../session-tools/secrets.ts';
import { appLines } from './app-lines.ts';
import { SESSION_BOUNDS } from '../session-tools/bounds.ts';
import type { EngineSession, LoadedConfig } from './config.ts';
import type { FactoryRef } from './default-engine.ts';
import { SessionRecorder } from '../session-tools/recording.ts';
import { SessionRegistry } from './sessions.ts';
import { describeTestOutcome } from './test-outcome.ts';
import { SessionUsage, type McpSessionSummary, type SessionEndedBy } from './usage.ts';
import { runCodeApi } from '../session-tools/run-code.ts';
import { actionResult, catalogLine, catalogTool, toolSignature, defineMcpTool, describeToolDetail, errorResult, firstScreenLine, invokeTool, redacting, redactResult, sessionScreen, textResult, unavailableSessionTool, type McpToolCallExtra, type McpToolResult, type McpToolSpec } from '../session-tools/tools.ts';

/** How long one session may live, whatever happens. */
const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
/** A session nobody has touched for this long is closed, so no browser is left behind. */
const SESSION_IDLE_MS = 30 * 60 * 1000;
/** How long the attempt outlives its step, so a step that hit the TTL is still closed in order. */
const CLOSE_GRACE_MS = 60 * 1000;
const SESSION_INSTRUCTION = 'Interactive session: a coding agent drives the app over MCP.';
/** The `session` argument of every tool that takes one. */
const SESSION_ARGUMENT = 'Session ID from open_session; optional while one session is open';
/** Where an agent reads how to write a test, said in the server's instructions and every session's opening. */
export const READ_WRITING_GUIDE = 'Before you write or edit a test, read the writing-tests guide: the resource e2e://guide/writing-tests, or npx e2e guide writing-tests in a shell.';

interface LiveSession {
  readonly id: string;
  readonly kind: 'standalone';
  readonly target: ResolvedTarget;
  /** Where the session's config came from, as the opening summary says it. */
  readonly origin: string;
  readonly headed: boolean;
  readonly attempt: StandaloneAttempt;
  readonly step: InteractiveStep;
  readonly screen: ScreenPresenter;
  readonly catalog: SessionCatalog;
  /** The session's recordings, when the engine records video. */
  readonly recorder: SessionRecorder | undefined;
  /** Cancels the attempt wherever it is. */
  readonly abort: AbortController;
  /** The session's hold on its config's services, released after the attempt closes. */
  readonly services: RunServices;
  idleTimer: NodeJS.Timeout | undefined;
  actions: number;
  readonly usage: SessionUsage;
}

type AttachedSession = {
  readonly id: string;
  readonly kind: 'attached';
  readonly target: Pick<ResolvedTarget, 'name'>;
  readonly attachment: HeldTestAttachment;
  readonly usage: SessionUsage;
};

type Session = LiveSession | AttachedSession;

export interface OpenSessionOptions {
  /** Set to the ID in a pause header to attach to that test. */
  readonly attach?: string | undefined;
  /** The target to open; otherwise the server's `--target`, else the config's only target. */
  readonly target?: string | undefined;
  /** A config file to load instead of the server's default, absolute or relative to the server's working directory. */
  readonly config?: string | undefined;
  /** Whether this session shows its UI; otherwise the server's `headed`. */
  readonly headed?: boolean | undefined;
  /** One test to run in the session before it is handed over, named as `e2e run` takes a positional (`tests/a.e2e.ts:12`). */
  readonly test?: string | undefined;
  /** Where on the app's URL the session opens instead of its root, as `app.open(path)` takes it. Excludes `test`. */
  readonly path?: string | undefined;
  /**
   * The engine to open on where the project has no config file: a package
   * whose default export is its factory (`@e2e-dev/web`), or that factory
   * call as data (`FactoryRef`). Excludes `target`, `config`, and `test`.
   */
  readonly engine?: string | FactoryRef | undefined;
  /** The app of an `engine` session. */
  readonly app?: EngineSession['app'];
}

/** Where a session's config comes from: the project's file, or the engine package the call names. */
type ConfigSource = { readonly file: string } | { readonly engine: EngineSession };

/** What sessions opened with `engine` claim as their config: they hold no secrets, so they share it whatever the engine. */
const ENGINE_DEFAULTS = 'engine defaults, with no config file';

export interface SessionHostOptions {
  /** Supply a connector to enable attachments from the MCP server's working directory. */
  readonly connectAttachment?: (id: string, sessionId: string, signal: AbortSignal) => Promise<HeldTestAttachment>;
  /** The absolute path of the config a session loads, without evaluating it; `configPath` overrides the server's default. */
  readonly locateConfig: (configPath: string | undefined) => string;
  /**
   * Loads the config at an absolute path fresh for each session, so an edited
   * config applies without a restart, with the project files it imports
   * loaded in `graph`, where the session's test files load too.
   */
  readonly loadConfig: (configPath: string, graph: string) => Promise<LoadedConfig>;
  /** Builds the config of a session opened with `engine`; throws where the project has a config file. */
  readonly loadEngineConfig: (session: EngineSession) => Promise<ResolvedRunConfig>;
  /** Holds what the process prints while `load` evaluates a config and registers its secrets; by default nothing is held. */
  readonly withholdOutput?: (<T>(load: () => Promise<T>) => Promise<T>) | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Whether a session shows its UI when `open_session` does not say, from `--headed`. */
  readonly headed: boolean;
  /** The target every session opens on, from `--target`; a call may still name one. */
  readonly defaultTarget?: string | undefined;
  readonly log: (level: 'info' | 'warning' | 'error', message: string) => void;
  readonly idleMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  /** How many sessions may be open at once, from `--max-sessions`; default `SESSION_BOUNDS.default`. */
  readonly maxSessions?: number | undefined;
  /** Told once per `open_session`, when its session closes or its open fails. */
  readonly onSessionEnd?: ((summary: McpSessionSummary) => void) | undefined;
}

/** Owns the live sessions, up to the server's limit, and the fixed MCP tools that drive them. */
export class SessionHost {
  private readonly sessions: SessionRegistry<Session>;
  /** Sessions share app commands and keep their services until an abandoned app start has stopped. */
  private readonly apps = new SharedProcesses({ waitForAbandonedStart: true });
  /**
   * Sessions on the same config file share its services, keyed by the file's
   * absolute path. The first session starts them, and the last one to close
   * stops them.
   */
  private readonly services = new SharedProcesses<RunServices>();
  /** Aborts every open still running once the server shuts down, so none leaves a process behind. */
  private readonly shutdown = new AbortController();

  constructor(private readonly options: SessionHostOptions) {
    this.sessions = new SessionRegistry(this.maxSessions);
  }

  get isOpen(): boolean {
    return this.sessions.hasLive;
  }

  private get maxSessions(): number {
    return this.options.maxSessions ?? SESSION_BOUNDS.default;
  }

  /** The server's tools: the same four whatever the project, the config, or the target, each redacting what it returns. */
  toolSpecs(): readonly McpToolSpec[] {
    return [this.openSpec(), this.catalogSpec(), this.callSpec(), this.closeSpec()].map(redacting);
  }

  /** Logs a line for the operator and the client, redacted with every secret value the process knows. */
  private log(level: 'info' | 'warning' | 'error', message: string): void {
    this.options.log(level, processSecrets.redact(message));
  }

  /**
   * Opens a session and returns its opening text: the summary, the catalog,
   * and the line that names the first screen. `signal` is the request's: a
   * client that cancels it, or disconnects, aborts the open and what it started.
   */
  open(options: OpenSessionOptions, signal?: AbortSignal): Promise<string> {
    const { attach, target, config, test, engine, app } = options;
    const headed = attach === undefined ? options.headed ?? this.options.headed : false;
    const usage = new SessionUsage(this.sessions.liveCount, headed, attach !== undefined);
    const clash = attach === undefined ? undefined : Object.entries({ target, config, test, engine, app, path: options.path, headed: options.headed })
      .find(([, value]) => value !== undefined)?.[0];

    const opening = clash === undefined
      ? this.sessions.admit((id) => attach === undefined
        ? this.openSession(id, options, headed, usage, signal)
        : this.openAttachment(id, attach, usage, signal))
      : Promise.reject(new ConfigurationError('INVALID_ARGUMENT', `open_session: attach cannot be combined with ${clash}`));

    return opening.catch((cause: unknown) => {
      this.options.onSessionEnd?.(usage.openFailed(classifyError(cause).code));
      throw cause;
    });
  }

  /** Closes one session, the only one when `session` is omitted, and returns what happened; a session already closing returns that close. */
  async close(reason: string, session?: string, endedBy: SessionEndedBy = 'agent'): Promise<string> {
    if (session === undefined && !this.sessions.hasLive) return 'No session is open.';
    return this.sessions.close(session, reason, (live) => this.teardown(live, reason, endedBy));
  }

  /** Closes every session, for a server that is shutting down; undefined when none was open. */
  async closeAll(reason: string): Promise<string | undefined> {
    this.shutdown.abort();
    const summaries = await this.sessions.closeAll(reason, (live) => this.teardown(live, reason, 'server'));
    // An open the shutdown cancelled leaves its cleanup in the pools, and the
    // process must not exit before that cleanup stops what it started.
    await this.apps.drained();
    await this.services.drained();
    return summaries.length === 0 ? undefined : summaries.join('\n');
  }

  /** Detaches from the test or closes the standalone attempt. Returns a summary. */
  private async teardown(live: Session, reason: string, endedBy: SessionEndedBy): Promise<string> {
    if (live.kind === 'attached') {
      const recording = await live.attachment.detach().finally(() => this.options.onSessionEnd?.(live.usage.closed(endedBy)));
      const summary = `Session ${live.id} closed (${reason}).`;

      return processSecrets.redact(recording === undefined ? summary : `${summary}\n${recording}`);
    }

    if (live.idleTimer !== undefined) clearTimeout(live.idleTimer);

    const { value, cleanupErrors } = await this.closeAttempt(live.attempt, live.services, live.abort, async () => {
      await live.step.end({ status: 'passed', summary: `session closed: ${reason}` });

      const outcome = await live.step.done;

      // The recorder runs this after a start or stop still in flight, even one the step's deadline abandoned.
      const saved = await live.recorder?.saveOnClose().catch((cause: unknown) =>
        `The running recording could not be saved: ${errorMessage(cause)}`,
      );

      return { outcome, saved };
    }).finally(() => this.options.onSessionEnd?.(live.usage.closed(endedBy)));

    const lines = [`Session ${live.id} closed (${reason}); ${live.actions} tool calls ran.`];
    if (value.saved !== undefined) lines.push(value.saved);
    if (value.outcome.error !== undefined) lines.push(`The session step ended with: ${errorMessage(value.outcome.error)}`);
    for (const error of cleanupErrors) {
      // The teardown a test left (`afterEach`, `afterAll`) says where it failed.
      const hook = error.phase === 'afterEach' || error.phase === 'afterAll' ? ` (${error.phase})` : '';
      lines.push(`Cleanup${hook}: ${error.code}: ${error.message}`);
    }
    // Redacted here, not only at the tool boundary: closeAll writes it to stderr.
    return processSecrets.redact(lines.join('\n'));
  }

  /**
   * Runs `settle` (ending the step, saving a recording), then closes the
   * attempt, releases its hold on `services`, and cancels anything still
   * running in it, whether or not `settle` failed. An engine, app process, or
   * service left behind would block the next session. Services are released
   * after the attempt, so they stop after the app processes that use them.
   */
  private async closeAttempt<T>(
    attempt: StandaloneAttempt | undefined,
    services: RunServices,
    abort: AbortController,
    settle: () => Promise<T>,
  ): Promise<{ readonly value: T; readonly cleanupErrors: readonly SerializedError[] }> {
    const settled = await settle().then(
      (value) => ({ value }),
      (cause: unknown) => ({ cause }),
    );

    const cleanupErrors = attempt === undefined ? [] : [...await attempt.close()];

    await services.stop((cause) => {
      cleanupErrors.push(serializeError(classifyError(cause), { phase: 'cleanup', redact: processSecrets.redact }));
    });

    abort.abort();

    if ('cause' in settled) {
      throw settled.cause;
    }

    return { value: settled.value, cleanupErrors };
  }

  /** The session's catalog, or one tool's full contract. */
  catalog(session: string | undefined, tool: string | undefined): string | Promise<string> {
    const live = this.sessions.resolve(session);
    if (live.kind === 'attached') {
      const { attachment, id, target } = live;

      if (tool !== undefined) {
        return attachment.detail(tool);
      }

      const { catalog } = attachment.opening;

      return [
        `Session ${id} on target "${target.name}": ${catalog.length} tools. ` +
          "Run one with call {tool, args}. Use tools {tool} to see a tool's arguments.",
        ...catalog,
      ].join('\n');
    }
    if (tool === undefined) {
      return [`Session ${live.id} on target "${live.target.name}": ${Object.keys(live.catalog.tools).length} tools. Run one with call {tool, args}; tools {tool} shows a tool's arguments.`, ...this.catalogLines(live)].join('\n');
    }
    const found = catalogTool(live.catalog, tool);
    if (found === undefined) throw unavailableSessionTool(live.target.name, live.catalog, tool);
    return describeToolDetail(tool, found, live.catalog.readOnly.has(tool));
  }

  /** Runs one catalog tool inside the live session's step; what comes back, a result or a failure, passes the attempt's secret ledger. */
  call(session: string | undefined, name: string, args: Record<string, unknown>, extra: McpToolCallExtra): Promise<McpToolResult> {
    const live = this.sessions.resolve(session);
    if (live.kind === 'attached') {
      live.usage.called(name, live.attachment.opening.projectTools.includes(name));

      return live.attachment.call(name, args, extra.signal).then(
        ({ errorCode, ...result }) => {
          if (result.isError === true || errorCode !== undefined) {
            live.usage.failed(errorCode);
          }

          return result;
        },
        (cause: unknown) => {
          live.usage.failed(classifyError(cause).code);
          throw cause;
        },
      );
    }

    const tool = catalogTool(live.catalog, name);
    live.usage.called(name, live.catalog.project.has(name));
    if (tool === undefined) {
      const error = unavailableSessionTool(live.target.name, live.catalog, name);
      live.usage.failed(error.code);
      throw error;
    }
    const redact = live.attempt.agentRuntime.redact;
    return this.run(live, () => invokeTool(name, tool, args, extra)).then(
      (result) => {
        if (!isGrammarVerb(name)) {
          // A grammar action's failure, and run_code's, was counted with its code as it happened; a project tool's result carries none.
          if (result.isError === true && name !== 'run_code') live.usage.failed(undefined);
          return redactResult(result, redact);
        }
        return redactResult(actionResult(name, result), redact);
      },
      (cause: unknown) => {
        live.usage.failed(classifyError(cause).code);
        return redactResult(errorResult(cause), redact);
      },
    );
  }

  /** Opens an attachment and returns its summary, catalog, and the line that names its screen. */
  private async openAttachment(id: string, attach: string, usage: SessionUsage, request?: AbortSignal): Promise<string> {
    const opening = request === undefined ? this.shutdown.signal : AbortSignal.any([this.shutdown.signal, request]);
    const connect = this.options.connectAttachment;
    if (connect === undefined) {
      throw new ConfigurationError('NO_SESSION', NO_HELD_TEST);
    }

    const attachment = await connect(attach, id, opening);

    if (opening.aborted || attachment.signal.aborted) {
      await attachment.detach();
      throw abortError(opening.aborted ? opening : attachment.signal, cancelledError);
    }

    const { target, platform, engine, headed, summary, catalog, observation } = attachment.opening;
    usage.resolved(platform, engine, headed);

    const attachedSession: AttachedSession = {
      kind: 'attached',
      id,
      target: { name: target },
      attachment,
      usage,
    };
    this.sessions.activate(attachedSession);
    attachment.signal.addEventListener(
      'abort',
      () => this.endOnItsOwn(attachedSession, errorMessage(attachment.signal.reason), 'step'),
      { once: true },
    );

    return [
      `Session ${id} open on target "${target}". ${summary}`,
      'Use close_session to detach. The test stays held until you press Enter in its terminal ' +
        'or run npx e2e run --step next.',
      `Pass session "${id}" to tools, call, and close_session.`,
      'Run a tool with call {tool, args}. Use tools {tool} to see its arguments.',
      ...catalog,
      READ_WRITING_GUIDE,
      '',
      observation,
    ].join('\n');
  }

  private async openSession(
    id: string,
    options: OpenSessionOptions,
    headed: boolean,
    usage: SessionUsage,
    request: AbortSignal | undefined,
  ): Promise<string> {
    // The catalog renders synchronously, so the optional SDK is loaded once
    // here when installed. Without it the catalog reads the tools' Standard
    // Schemas, and only a model-backed call needs the package.
    await loadAiSdkIfInstalled();
    // The config is claimed before it evaluates: its top-level code resolves
    // secrets against the registry an open session installed, which only
    // knows that session's config.
    const source = this.configSource(options);
    this.sessions.claimConfig(id, 'file' in source ? `config ${source.file}` : ENGINE_DEFAULTS);
    const withhold = this.options.withholdOutput ?? ((load) => load());
    // The session's own module graph: a test it runs sees every project file as it is now.
    const graph = `mcp-${id}`;
    const loaded = await withhold(async () => {
      const fresh = 'file' in source ? await this.options.loadConfig(source.file, graph) : await this.options.loadEngineConfig(source.engine);
      // Known to the process before anything can fail with one, so an open
      // failure and what the config printed while it loaded are redacted
      // like any other text; a session registers them only once its engine
      // has launched.
      registerStaticSecrets(fresh.allSecrets);
      return fresh;
    });
    // A session is its own run: a URL declared with port 0 gets a port here,
    // for the opened target alone, so another target's URL cannot fail the open.
    // An engine session has one target, whatever `--target` names in a config.
    const named = 'file' in source ? (options.target ?? this.options.defaultTarget) : undefined;
    const { config, target } = await allocateTargetPorts(loaded, selectTarget(loaded, named, 'pass target to open_session, or start e2e mcp --target <name>'));
    usage.resolved(target.platform, target.engine);
    this.sessions.claimEngine(id, target.name, target.engine);
    // Selected before anything boots: a name that selects no test, or several, costs no engine.
    if (options.path !== undefined && options.test !== undefined) {
      throw new ConfigurationError('INVALID_ARGUMENT', 'open_session: test leaves the session on the screen where the test stopped, so path has nothing to open; pass one or the other');
    }
    if (options.path !== undefined && target.app.base === undefined) {
      throw new ConfigurationError('INVALID_ARGUMENT', `open_session: path opens a page of the app URL, and target "${target.name}" declares no app.url`);
    }
    const test = options.test === undefined ? undefined : await selectStandaloneTest(config, target, options.test, graph);
    const ttlMs = this.options.ttlMs ?? SESSION_TTL_MS;
    const abort = new AbortController();
    // Until the session is live, the request and the server's shutdown can abort the open.
    const opening = AbortSignal.any([this.shutdown.signal, ...(request === undefined ? [] : [request])]);
    const cancel = (): void => abort.abort();
    if (opening.aborted) cancel();
    else opening.addEventListener('abort', cancel, { once: true });
    let attemptToClose: OneShotAttempt | undefined;
    let services: RunServices = NO_SERVICES;
    let step: InteractiveStep | undefined;

    try {
      // Start or join the services before the app command runs, since its
      // `env` function reads them. Editing the config while its services are
      // running keeps the services that the first session started, even when
      // the edit removes every service: this session may share an app
      // process with a session that uses them.
      if ('file' in source) {
        // The `force` signal never aborts. The server handles one Ctrl+C or
        // SIGTERM and stops every session. A second signal ends the process,
        // so there's no later signal to pass on.
        services = await this.services.acquire(
          source.file,
          (scope) =>
            startServices(config.services, scope, NEVER_ABORTS, {
              starting: () => undefined,
              ready: (name, durationMs) => this.log('info', `service "${name}" started in ${durationMs} ms`),
              stopFailed: (cause) => this.log('warning', `cleanup after a failed start: ${errorMessage(cause)}`),
            }, config),
          abort.signal,
        );
      }

      const attempt = await openStandaloneAttempt({
        // A session records video only between start_recording and
        // stop_recording: the configured video mode is for runs, and would
        // record everything.
        config,
        target: { ...target, video: { mode: 'off', source: 'default' } },
        headed,
        env: this.options.env,
        signal: abort.signal,
        timeoutMs: ttlMs + CLOSE_GRACE_MS,
        processes: this.apps,
        services: copyServiceValues(services.wire, services.call),
        notice: (scope, message) => this.log('info', `${scope}: ${message}`),
        ...(test === undefined ? {} : { test, agent: test.pair.agent }),
      });
      attemptToClose = attempt;
      // A device has no URL for the first screen to navigate to, so its
      // pinned app launches here, as a test's `app.open()` launches it, or
      // the first observation finds no app open. A test opens the app itself.
      if (test === undefined && launchesPinnedApp(target)) await attempt.fixtures.app.open();
      // The test runs before the step opens, so its steps are its own, and
      // the session takes over wherever it stopped.
      const ran = await attempt.test?.run();
      // The coding agent is the brain: the step is driven from here, and the
      // configured model stays out of the way.
      const params = sessionSecretParams(config);
      step = await openInteractiveStep(attempt.agentRuntime, {
        instruction: SESSION_INSTRUCTION,
        ...(params === undefined ? {} : { params }),
        timeout: ttlMs,
      });
      const screen = sessionScreen();
      const recorder = this.recorder(id, config, attempt);
      const catalog = createSessionCatalog({
        context: step.context,
        screen,
        session: attempt.session,
        tools: config.agent.tools,
        redaction: { redact: attempt.agentRuntime.redact, redactCut: attempt.agentRuntime.redactCut },
        projectRoot: config.projectRoot,
        attemptDir: attempt.artifactsDir,
        recorder,
        appBase: target.app.base,
        fills: sessionFills(config),
        testRan: test === undefined ? undefined : testLocation(test.pair.test),
        hasAgent: config.agent.model !== undefined || config.agent.executor !== undefined,
        locator: new LocatorEngine({
          session: attempt.session,
          budget: attempt.budget,
          runId: attempt.runId,
          attemptId: attempt.attemptId,
          actionTimeout: config.actionTimeout,
          assertionTimeout: config.assertionTimeout,
        }),
        warn: (message) => this.log('warning', message),
        onActionFailed: (cause) => usage.failed(classifyError(cause).code),
        onRunCodeFailed: (code) => usage.failed(code),
        runCode: { attempt: () => attempt, engineFixtures: Object.keys(target.engine.fixtures ?? {}) },
      });
      const live: LiveSession = {
        kind: 'standalone',
        id,
        target,
        origin:
          'file' in source
            ? `config ${source.file}, read with the e2e mcp server's environment, not your shell's.`
            : `no config file: one target on ${source.engine.package}, every other setting at its default. e2e run and open_session {test} need an e2e.config.ts (npx e2e init writes one).`,
        headed,
        attempt,
        step,
        screen,
        catalog,
        recorder,
        abort,
        services,
        idleTimer: undefined,
        actions: 0,
        usage,
      };
      // The code frame reads the test file as it is on disk, so the text passes the session's ledger like a tool result.
      const outcome = test === undefined || ran === undefined ? undefined : attempt.agentRuntime.redact(describeTestOutcome(test, ran, config.projectRoot));
      // The screen a test stopped on is the one to show; only a fresh session opens the app URL.
      const text = this.openingText(live, config, await this.firstScreen(live, outcome === undefined, options.path), outcome);
      // A first screen that came back despite the cancel must not become a live session nobody asked for.
      if (abort.signal.aborted) throw new InfrastructureError('CANCELLED', `opening session ${id} was cancelled`);
      opening.removeEventListener('abort', cancel);
      this.sessions.activate(live);
      // A step that ends on its own (the TTL, a hard stop) ends the session.
      void step.done.then((ended) => this.endOnItsOwn(live, ended.error === undefined ? 'the session step concluded' : errorMessage(ended.error), 'step'));
      this.touch(live);
      return text;
    } catch (cause) {
      opening.removeEventListener('abort', cancel);

      const closed = await this.closeAttempt(attemptToClose, services, abort, async () => {
        await step?.end({ status: 'failed', summary: 'opening the session failed' });
      }).catch(() => undefined);

      for (const error of closed?.cleanupErrors ?? []) {
        this.log('warning', `cleanup after a failed open: ${error.code}: ${error.message}`);
      }

      throw cause;
    }
  }

  /**
   * The project's config file, or the engine the call names for a project
   * without one. Naming an engine excludes what only a config file gives: a
   * path to one, a target of it, a test it discovers.
   */
  private configSource(options: OpenSessionOptions): ConfigSource {
    const { engine, app } = options;
    if (engine === undefined) {
      if (app !== undefined) throw new ConfigurationError('INVALID_ARGUMENT', 'open_session: app describes the session engine opens; pass engine with it, or leave it out');
      return { file: this.options.locateConfig(options.config) };
    }
    const needsConfig = Object.entries({ config: options.config, target: options.target, test: options.test }).find(([, value]) => value !== undefined)?.[0];
    if (needsConfig !== undefined) {
      throw new ConfigurationError('INVALID_ARGUMENT', `open_session: ${needsConfig} names part of a config file, and engine opens a session without one; pass one or the other`);
    }
    return { engine: { ...(typeof engine === 'string' ? { package: engine } : engine), ...(app === undefined ? {} : { app }) } };
  }

  /** Closes a live session that ended without a close_session: its step concluded, or it sat idle. */
  private endOnItsOwn(live: Session, why: string, endedBy: SessionEndedBy): void {
    if (!this.sessions.isLive(live.id)) return;
    this.log('warning', `session ${live.id} ended: ${why}`);
    this.close(why, live.id, endedBy).catch((cause: unknown) => this.log('error', `closing session ${live.id} failed: ${errorMessage(cause)}`));
  }

  /** A recorder writing to `<output>/videos/<session>/`, when the engine records video. */
  private recorder(id: string, config: ResolvedConfig, attempt: StandaloneAttempt): SessionRecorder | undefined {
    const { startVideo, stopVideo } = attempt.session.artifacts;
    if (startVideo === undefined || stopVideo === undefined) return undefined;
    return new SessionRecorder({
      startVideo,
      stopVideo,
      attemptDir: attempt.artifactsDir,
      outDir: outputLayout(config.output).videos(id),
      // Not the attempt's signal: a session that hit its TTL still saves the recording on the way out.
      operation: (timeoutMs) => ({
        signal: AbortSignal.timeout(timeoutMs),
        timeoutMs,
        runId: attempt.runId,
        attemptId: attempt.attemptId,
        origin: 'test',
      }),
      timeoutMs: config.cleanupTimeout,
    });
  }

  /**
   * Opens the app URL when `open` asks and the engine can navigate, then
   * observes; a device's pinned app launched before the step opened. Either
   * opening is the test's `app.open()`, the session's first test line.
   * Without `open` the screen is the one a test left, and a test that failed
   * before it opened the app left none. The test's own lines are in its
   * file, so the session's first line is the agent's first action. The
   * observation goes through the catalog's context, which keeps it for that
   * action's line. The opening names the screen without listing it: a whole
   * page is most of an opening's size, and an agent that navigates or runs
   * code first never reads it.
   */
  private async firstScreen(live: LiveSession, open: boolean, path: string | undefined): Promise<string> {
    if (!open) {
      try {
        return firstScreenLine(live.screen, await live.step.run(() => live.catalog.context.observe()));
      } catch (cause) {
        return `No screen to show: ${errorMessage(cause)}`;
      }
    }
    const base = live.target.app.base?.href;
    if (path !== undefined && !live.step.context.target.verbs.has('navigate')) {
      throw new ConfigurationError('INVALID_ARGUMENT', `open_session: path opens a page by navigating, and target "${live.target.name}"'s engine has no navigate`);
    }
    if (base !== undefined && live.step.context.target.verbs.has('navigate')) {
      const url = path ?? base;
      try {
        await live.step.run((context) => context.actions.navigate(url));
      } catch (cause) {
        return `Opening ${url} failed: ${errorMessage(cause)}\nUse navigate once the app is reachable.`;
      }
      live.catalog.lines.opened(path);
    } else if (launchesPinnedApp(live.target)) {
      live.catalog.lines.opened();
    }
    const observation = await live.step.run(() => live.catalog.context.observe());
    return firstScreenLine(live.screen, observation);
  }

  /** The summary, the catalog, and the line that names the screen, after how the session's test ran when it ran one. */
  private openingText(live: LiveSession, config: ResolvedConfig, screen: string, outcome: string | undefined): string {
    const engine = live.target.engine;
    const lines = [
      ...(outcome === undefined ? [] : [outcome, '']),
      `Session ${live.id} open on target "${live.target.name}" (platform ${live.target.platform}, engine ${engine.name} ${engine.version}), ${live.headed ? 'headed' : 'headless'}; ${live.origin}`,
    ];
    lines.push(...appLines(live.target, outcome !== undefined, Object.keys(live.attempt.fixtures.services)));
    lines.push(...sessionSecretLines(config));
    lines.push(
      `Pass session "${live.id}" to tools, call, and close_session.`,
    );
    // The actions go by name and arguments alone: there are many, each says what it does, and `tools` holds the rest.
    const entries = Object.entries(live.catalog.tools);
    const isAction = (name: string): boolean => isGrammarVerb(name) && name !== 'observe';
    const actions = entries.filter(([name]) => isAction(name));
    lines.push(
      `Tools (run one with call {tool, args}; tools {tool} shows a tool's arguments):`,
      ...entries.filter(([name]) => !isAction(name) && name !== 'run_code').map(([name, tool]) => catalogLine(name, tool, live.catalog.readOnly.has(name))),
      ...(actions.length === 0 ? [] : [`- Single actions, each on a node id (target) or a point of the latest screenshot (x, y); tools lists what each does: ${actions.map(([name, tool]) => toolSignature(name, tool)).join('; ')}.`]),
    );
    const runCode = live.catalog.tools['run_code'];
    if (runCode !== undefined) {
      lines.push(`- ${toolSignature('run_code', runCode)}: JavaScript with loops, variables, and return values. Use it for most of the work: one call that reads, computes, acts, and asserts, in place of many single actions. A read's value shows in the result unless the code returns or logs. Its API:`, ...runCodeApi({ attempt: () => live.attempt, engineFixtures: Object.keys(live.target.engine.fixtures ?? {}) }).map((line) => `  ${line}`));
    }
    lines.push(
      'Node ids ("n42") come from the newest observation; an older id works only when exactly one node on the newest screen reads like its node. Every action prints the test line that repeats it. Call close_session when you are done.',
      READ_WRITING_GUIDE,
    );
    return `${lines.join('\n')}\n\n${screen}`;
  }

  private catalogLines(live: LiveSession): string[] {
    return Object.entries(live.catalog.tools).map(([name, tool]) => catalogLine(name, tool, live.catalog.readOnly.has(name)));
  }

  private touch(live: LiveSession): void {
    if (live.idleTimer !== undefined) clearTimeout(live.idleTimer);
    const idleMs = this.options.idleMs ?? SESSION_IDLE_MS;
    live.idleTimer = setTimeout(() => this.endOnItsOwn(live, `idle for ${Math.round(idleMs / 60_000)} minutes`, 'idle'), idleMs);
    live.idleTimer.unref();
  }

  /** Runs one tool body inside the live session's step. */
  private run<T>(live: LiveSession, body: () => Promise<T>): Promise<T> {
    this.touch(live);
    live.actions += 1;
    return live.step.run(body);
  }

  // --- the fixed tools ---

  private openSpec(): McpToolSpec {
    return defineMcpTool({
      name: 'open_session',
      description: [
        'Open a live session on one target of an e2e project. The reply has the session ID and its tools.',
        "The target's config decides the engine, the app URL or pinned app, and any app command.",
        'In a project without an e2e config file, pass engine and app: {engine: "@e2e-dev/web", app: {url: "http://localhost:3000"}}.',
        'Pass test to run one test first; the session opens on the screen where it passed or failed, and a failure and its line lead the reply.',
        'To use a held test, pass only attach: {attach: "k3f9"}.',
      ].join(' '),
      inputSchema: z.object({
        attach: z.string().min(1).optional().describe('The ID from a pause header; excludes every other argument'),
        target: z.string().min(1).optional().describe('Target name from the config; required when the config declares several'),
        config: z.string().min(1).optional().describe("Path to an e2e config file, absolute or relative to the server's working directory; default: the nearest e2e.config.ts, .mts, .js, or .mjs"),
        headed: z
          .boolean()
          .optional()
          .describe('Show the browser or simulator; pass true when the user wants to watch. Default: headless, unless the server was started with --headed'),
        path: z
          .string()
          .min(1)
          .optional()
          .describe('The page of the app URL to open instead of its root: "/settings/members"'),
        test: z
          .string()
          .min(1)
          .optional()
          .describe('One test to run first, named as npx e2e run takes it: tests/checkout.e2e.ts:12 (the line of its test( call, not a failing line inside it), or a file or name that selects one test. afterEach hooks and fixture teardown run at close_session. To rerun an edited test, close_session and open_session with test again'),
        engine: z
          .union([
            z.string().min(1),
            z
              .object({
                package: z.string().min(1).describe('The package, with a subpath when the factory lives on one: @e2e-dev/testmu/web'),
                export: z.string().min(1).optional().describe('The export to call; default: the default export'),
                options: z
                  .record(z.string(), z.unknown())
                  .optional()
                  .describe('What the factory is called with, as in an e2e.config.ts'),
              })
              .strict(),
          ])
          .optional()
          .describe(
            'Only where the project has no config file: the engine to open on. A package name calls its default export with no options: "@e2e-dev/web". An object passes options, and an option of this same shape is called first and replaced by its result, which is how an engine gets a device or browser provider: {package: "@e2e-dev/mobile", options: {platform: "ios", device: {package: "@e2e-dev/limrun", export: "limrun", options: {region: "eu"}}}}. Excludes target, config, and test',
          ),
        app: z
          .looseObject({
            url: z.string().min(1).optional().describe('The URL the session opens, and the base of relative navigation'),
            bundleId: z.string().min(1).optional().describe('An installed app to launch: its bundle id, package, or display name'),
            appPath: z.string().min(1).optional().describe("A build to install and launch: an .app, .ipa, or .apk, relative to the server's working directory"),
          })
          .optional()
          .describe(
            "With engine: the app under test, with any key of a config target's app, such as launchArguments, permissions, or command. @e2e-dev/web needs url; @e2e-dev/mobile and @e2e-dev/desktop need bundleId or appPath",
          ),
      }).strict(),
      readOnly: false,
      openWorld: true,
      call: async (args, extra) => textResult(await this.open(args, extra.signal)),
    });
  }

  private catalogSpec(): McpToolSpec {
    return defineMcpTool({
      name: 'tools',
      description: "List the tools a session runs through call, one line each. With tool, shows that tool's full description and the JSON Schema of its arguments.",
      inputSchema: z.object({
        tool: z.string().min(1).optional().describe('A catalog tool name, for its full contract'),
        session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
      }).strict(),
      readOnly: true,
      openWorld: false,
      call: async (args) => textResult(await this.catalog(args.session, args.tool)),
    });
  }

  private callSpec(): McpToolSpec {
    return defineMcpTool({
      name: 'call',
      description:
        'Run one tool of a session by name, with its arguments as an object: call {tool: "tap", args: {target: "n42"}, session: "<id>"}. The arguments may also sit beside tool: call {tool: "tap", target: "n42"}. open_session and tools name the tools and their arguments.',
      inputSchema: z.object({
        tool: z.string().min(1).describe('A tool of the session, e.g. "observe", "tap"'),
        args: z.record(z.string(), z.unknown()).optional().describe("The tool's arguments; omit for a tool without any"),
        session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
      }).catchall(z.unknown()),
      readOnly: false,
      openWorld: true,
      call: ({ tool, args, session, ...beside }, extra) => {
        // Agents often write the tool's arguments beside its name; the tool's own schema still refuses a key it does not declare.
        if (args !== undefined && Object.keys(beside).length > 0) {
          throw new ConfigurationError('INVALID_ARGUMENT', `call ${tool}: pass the tool's arguments in args or beside tool, not both (${Object.keys(beside).join(', ')})`);
        }
        return this.call(session, tool, args ?? beside, extra);
      },
    });
  }

  private closeSpec(): McpToolSpec {
    return defineMcpTool({
      name: 'close_session',
      description: 'Close a session: saves a running recording and stops the engine and the app processes started for it. An attached session detaches and leaves its test held.',
      inputSchema: z.object({
        session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
      }).strict(),
      readOnly: false,
      openWorld: true,
      call: async (args) => textResult(await this.close('closed by the agent', args.session)),
    });
  }
}
