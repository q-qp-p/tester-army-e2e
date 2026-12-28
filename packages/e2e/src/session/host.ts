import { loadAiSdkIfInstalled } from '@e2e-dev/core/lib/agent/ai-sdk';
import { openInteractiveSession } from '../agent/interactive-session.ts';
import type { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { isAgentError } from '@e2e-dev/core/lib/agent/error';
import { classifyError, ConfigurationError, E2EError, errorMessage, InfrastructureError, type ErrorCategory } from '@e2e-dev/core/lib/internal/errors';
import { openInitialApp } from '@e2e-dev/core/lib/run/app';
import { resolveAgentTools } from '@e2e-dev/core/lib/config/agent';
import { abortError, cancelledError } from '@e2e-dev/core/lib/internal/time';
import { navigationLabel, redactUrlsInText } from '@e2e-dev/core/lib/internal/urls';
import { NO_HELD_TEST, type HeldTestAttachment } from '../run/step-attachment-wire.ts';
import { outputLayout } from '../run/output.ts';
import { processSecrets, registerStaticSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { openStandaloneSession, type StandaloneSession } from './standalone.ts';
import { ServicePool } from './service-pool.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import type { AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { selectStandaloneTest, testLocation } from '../run/standalone-test.ts';
import { createSessionCatalog, isGrammarVerb, type SessionCatalog } from '../session-tools/catalog.ts';
import { sessionFills, sessionSecretLines, sessionSecretParams } from '../session-tools/secrets.ts';
import { appLines } from './app-lines.ts';
import { SESSION_BOUNDS } from '../session-tools/bounds.ts';
import type { EngineSession, LoadedConfig } from './config.ts';
import { SessionRecorder } from '../session-tools/recording.ts';
import { sessionHints, type SessionGateway, type SessionHints } from '../session-tools/surface.ts';
import { SessionRegistry } from './registry.ts';
import { describeTestOutcome } from './test-outcome.ts';
import { SessionUsage, type McpSessionSummary, type SessionEndedBy } from './usage.ts';
import { configuredBrowser } from '../telemetry/browser.ts';
import {
  attachedCatalogInfo,
  standaloneCatalogInfo,
  type CallResultWithMeta,
  type CatalogInfo,
  type OpenSessionResult,
  type SessionClose,
  type SessionInfo,
} from './info.ts';
import { runCodeApi } from '../session-tools/run-code.ts';
import { actionResult, catalogLine, catalogTool, toolSignature, errorResult, firstScreenLine, invokeTool, redactResult, sessionScreen, unavailableSessionTool, type McpToolCallExtra } from '../session-tools/tools.ts';
import { validateOpenSessionOptions, type OpenSessionOptions } from './open-options.ts';

const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const SESSION_IDLE_MS = 30 * 60 * 1000;
const CLOSE_GRACE_MS = 60 * 1000;
const NOTHING_OPEN = 'No session is open.';

interface CallFailureRecord {
  readonly code: string;
  readonly category: ErrorCategory;
}

function callFailure(recorded: CallFailureRecord | undefined, signal: AbortSignal): CallFailureRecord | undefined {
  if (recorded !== undefined) return recorded;
  return signal.aborted ? { code: 'CANCELLED', category: 'infrastructure' } : undefined;
}

interface LiveSession {
  readonly id: string;
  readonly kind: 'standalone';
  readonly target: ResolvedTarget;
  readonly origin: string;
  readonly headed: boolean;
  readonly outputDir: string;
  readonly openedAt: string;
  lastActivityAt: string;
  readonly owner: StandaloneSession;
  readonly commands: ReturnType<typeof openInteractiveSession>;
  readonly screen: ScreenPresenter;
  readonly catalog: SessionCatalog;
  readonly recorder: SessionRecorder | undefined;
  readonly opened: readonly string[];
  openedApp: boolean;
  lastFailure: CallFailureRecord | undefined;
  idleTimer: NodeJS.Timeout | undefined;
  actions: number;
  readonly telemetryAllowed: boolean;
  readonly usage: SessionUsage;
}

type AttachedSession = {
  readonly id: string;
  readonly kind: 'attached';
  readonly target: Pick<ResolvedTarget, 'name'>;
  readonly platform: string;
  readonly engine: { readonly name: string; readonly version: string };
  readonly headed: boolean;
  readonly openedAt: string;
  lastActivityAt: string;
  actions: number;
  readonly attachment: HeldTestAttachment;
  readonly telemetryAllowed: boolean;
  readonly usage: SessionUsage;
};

type Session = LiveSession | AttachedSession;

type ConfigSource = { readonly file: string } | { readonly engine: EngineSession };

const ENGINE_DEFAULTS = 'engine defaults, with no config file';

export interface SessionHostOptions {
  readonly connectAttachment?: (id: string, sessionId: string, signal: AbortSignal, cwd?: string) => Promise<HeldTestAttachment>;
  readonly locateConfig: (configPath: string | undefined) => string;
  readonly loadConfig: (configPath: string, graph: string) => Promise<LoadedConfig>;
  readonly loadEngineConfig: (session: EngineSession) => Promise<ResolvedRunConfig>;
  readonly trackWork?: ((work: Promise<unknown>) => void) | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly headed: boolean;
  readonly defaultTarget?: string | undefined;
  readonly log: (level: 'info' | 'warning' | 'error', message: string) => void;
  readonly idleMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly maxSessions?: number | undefined;
  readonly gateway?: SessionGateway | undefined;
  readonly onSessionEnd?: ((summary: McpSessionSummary) => void) | undefined;
  readonly onEmpty?: (() => void) | undefined;
}

export class SessionHost {
  private readonly sessions: SessionRegistry<Session>;
  private readonly hints: SessionHints;
  private readonly services = new ServicePool();
  private readonly shutdown = new AbortController();

  constructor(private readonly options: SessionHostOptions) {
    this.hints = sessionHints(options.gateway ?? 'mcp');
    this.sessions = new SessionRegistry(this.maxSessions, this.hints.gateway);
  }

  get isOpen(): boolean {
    return this.sessions.hasLive;
  }

  sessionIdentity(session: string | undefined): Pick<SessionInfo, 'id' | 'kind'> {
    const { id, kind } = this.sessions.resolve(session);
    return { id, kind };
  }

  get hasAny(): boolean {
    return this.sessions.hasAny;
  }

  list(): readonly SessionInfo[] {
    return this.sessions.list().map((live) => ({
      id: live.id,
      kind: live.kind,
      target: live.target.name,
      platform: live.kind === 'standalone' ? live.target.platform : live.platform,
      engine: live.kind === 'standalone' ? { name: live.target.engine.name, version: live.target.engine.version } : live.engine,
      headed: live.headed,
      actions: live.actions,
      openedAt: live.openedAt,
      lastActivityAt: live.lastActivityAt,
      ...(live.kind === 'standalone' ? { outputDir: live.outputDir } : {}),
    }));
  }

  private get maxSessions(): number {
    return this.options.maxSessions ?? SESSION_BOUNDS.default;
  }

  private log(level: 'info' | 'warning' | 'error', message: string): void {
    this.options.log(level, processSecrets.redact(message));
  }

  open(options: OpenSessionOptions, signal?: AbortSignal): Promise<OpenSessionResult> {
    const { attach } = options;
    const headed = attach === undefined ? options.headed ?? this.options.headed : false;
    const usage = new SessionUsage(this.sessions.liveCount, headed, attach !== undefined);

    let opening: Promise<OpenSessionResult>;
    try {
      validateOpenSessionOptions(options, this.hints);
      opening = this.sessions.admit<OpenSessionResult>(async (id) =>
        attach === undefined
          ? await this.openSession(id, options, headed, usage, signal)
          : await this.openAttachment(id, attach, options.cwd, usage, signal),
      );
    } catch (cause) {
      opening = Promise.reject(cause);
    }

    return opening.catch((cause: unknown) => {
      this.options.onSessionEnd?.(usage.openFailed(classifyError(cause).code));
      if (!this.sessions.hasAny) this.options.onEmpty?.();
      throw cause;
    });
  }

  async close(reason: string, session?: string, endedBy: SessionEndedBy = 'agent'): Promise<SessionClose> {
    if (session === undefined && !this.sessions.hasLive) return { closed: false, text: NOTHING_OPEN };
    try {
      return { closed: true, text: await this.sessions.close(session, reason, (live) => this.teardown(live, reason, endedBy)) };
    } finally {
      if (!this.sessions.hasAny) this.options.onEmpty?.();
    }
  }

  async closeAll(reason: string, endedBy: SessionEndedBy = 'server'): Promise<string | undefined> {
    this.shutdown.abort();
    try {
      const summaries = await this.sessions.closeAll(reason, (live) => this.teardown(live, reason, endedBy).catch((cause: unknown) =>
        processSecrets.redact(`Session ${live.id} did not close cleanly (${reason}): ${errorMessage(cause)}`),
      ));
      return summaries.length === 0 ? undefined : summaries.join('\n');
    } finally {
      await this.services.drained();
    }
  }

  private async teardown(live: Session, reason: string, endedBy: SessionEndedBy): Promise<string> {
    const reportEnd = (): void => {
      if (live.telemetryAllowed) this.options.onSessionEnd?.(live.usage.closed(endedBy));
    };
    if (live.kind === 'attached') {
      const recording = await live.attachment.detach().finally(reportEnd);
      const summary = `Session ${live.id} closed (${reason}).`;

      return processSecrets.redact(recording === undefined ? summary : `${summary}\n${recording}`);
    }

    if (live.idleTimer !== undefined) clearTimeout(live.idleTimer);

    let saved: string | undefined;
    let ended: unknown;
    let cleanupErrors;
    try {
      await live.commands.close();
      saved = await live.recorder?.saveOnClose().catch((cause: unknown) =>
        `The running recording could not be saved: ${errorMessage(cause)}`,
      );
      ended = live.commands.signal.reason;
    } finally {
      cleanupErrors = await live.owner.close().finally(reportEnd);
    }
    const lines = [`Session ${live.id} closed (${reason}); ${live.actions} tool calls ran.`];
    if (saved !== undefined) lines.push(saved);
    if (ended !== undefined) lines.push(`The session ended with: ${errorMessage(ended)}`);
    for (const error of cleanupErrors) {
      const hook = error.phase === 'afterEach' || error.phase === 'afterAll' ? ` (${error.phase})` : '';
      lines.push(`Cleanup${hook}: ${error.code}: ${error.message}`);
    }
    return processSecrets.redact(lines.join('\n'));
  }

  catalog(session: string | undefined, tool: string | undefined): CatalogInfo | Promise<CatalogInfo> {
    const live = this.sessions.resolve(session);
    if (live.kind === 'attached') {
      return attachedCatalogInfo({ id: live.id, targetName: live.target.name, attachment: live.attachment }, this.hints, tool);
    }
    return standaloneCatalogInfo(
      {
        id: live.id,
        targetName: live.target.name,
        catalog: live.catalog,
        redact: live.owner.automation.agentRuntime.redact,
      },
      this.hints,
      tool,
    );
  }

  call(
    session: string | undefined,
    name: string,
    args: Record<string, unknown>,
    extra: McpToolCallExtra,
  ): Promise<CallResultWithMeta> {
    const live = this.sessions.resolve(session);
    if (live.kind === 'attached') {
      live.actions += 1;
      live.lastActivityAt = new Date().toISOString();
      live.usage.called(name, live.attachment.opening.projectTools.includes(name));

      return live.attachment.call(name, args, extra.signal).then(
        ({ tool, errorCode, errorCategory, ...result }) => {
          if (result.isError === true || errorCode !== undefined) {
            live.usage.failed(errorCode);
          }

          return {
            sessionId: live.id,
            result,
            ...(tool === undefined ? {} : { tool }),
            ...(errorCode === undefined ? {} : { errorCode }),
            ...(errorCategory === undefined ? {} : { errorCategory }),
          };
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
      const error = unavailableSessionTool(live.target.name, live.catalog, name, this.hints.gateway);
      live.usage.failed(error.code);
      throw error;
    }
    const redact = live.owner.automation.agentRuntime.redact;
    let recordedFailure: CallFailureRecord | undefined;
    return this.run(
      live,
      name,
      async (activeSignal) => {
        live.lastFailure = undefined;
        try {
          return await invokeTool(name, tool, args, { signal: activeSignal }, this.hints.gateway);
        } finally {
          recordedFailure = live.lastFailure;
          live.lastFailure = undefined;
        }
      },
      extra.signal,
    ).then(
      (raw) => {
        const result = actionResult(name, raw, recordedFailure !== undefined);
        const failed = result.isError === true;
        const errorInfo = failed ? callFailure(recordedFailure, extra.signal) : undefined;
        if (failed) live.usage.failed(errorInfo?.code);
        return {
          sessionId: live.id,
          outputDir: live.outputDir,
          result: redactResult(result, redact),
          ...(errorInfo === undefined ? {} : { errorCode: errorInfo.code, errorCategory: errorInfo.category }),
        };
      },
      (cause: unknown) => {
        const classified = classifyError(cause);
        live.usage.failed(classified.code);
        return {
          sessionId: live.id,
          outputDir: live.outputDir,
          result: redactResult(errorResult(cause), redact),
          errorCode: classified.code,
          errorCategory: classified.category,
        };
      },
    );
  }

  private async openAttachment(
    id: string,
    attach: string,
    attachCwd: string | undefined,
    usage: SessionUsage,
    request?: AbortSignal,
  ): Promise<OpenSessionResult> {
    const opening = request === undefined ? this.shutdown.signal : AbortSignal.any([this.shutdown.signal, request]);
    const connect = this.options.connectAttachment;
    if (connect === undefined) {
      throw new ConfigurationError('NO_SESSION', NO_HELD_TEST);
    }

    const attachment = await connect(attach, id, opening, attachCwd);

    if (opening.aborted || attachment.signal.aborted) {
      await attachment.detach();
      throw abortError(opening.aborted ? opening : attachment.signal, cancelledError);
    }

    const { target, platform, engine, headed, telemetryEnabled, summary, catalog, observation } = attachment.opening;
    usage.resolved(platform, engine, headed);
    const now = new Date().toISOString();

    const attachedSession: AttachedSession = {
      kind: 'attached',
      id,
      target: { name: target },
      platform,
      engine,
      headed,
      openedAt: now,
      lastActivityAt: now,
      actions: 0,
      attachment,
      telemetryAllowed: telemetryEnabled !== false,
      usage,
    };
    this.sessions.activate(attachedSession);
    attachment.signal.addEventListener(
      'abort',
      () => this.endOnItsOwn(attachedSession, errorMessage(attachment.signal.reason), 'step'),
      { once: true },
    );

    const text = [
      `Session ${id} open on target "${target}". ${summary}`,
      this.hints.detachHint,
      this.hints.passSession(id),
      `Run a tool with ${this.hints.callSyntax}. Use ${this.hints.toolDetailExample()} to see its arguments.`,
      ...catalog,
      this.hints.writingGuide,
      '',
      observation,
    ].join('\n');

    return { id, target, platform, engine, headed, text };
  }

  private async openSession(
    id: string,
    options: OpenSessionOptions,
    headed: boolean,
    usage: SessionUsage,
    request: AbortSignal | undefined,
  ): Promise<OpenSessionResult> {
    const opening = AbortSignal.any([this.shutdown.signal, ...(request === undefined ? [] : [request])]);
    await loadAiSdkIfInstalled();
    const source = this.configSource(options);
    this.sessions.claimConfig(id, 'file' in source ? `config ${source.file}` : ENGINE_DEFAULTS);
    const graph = `${this.hints.gateway}-${id}`;
    const config = 'file' in source ? await this.options.loadConfig(source.file, graph) : await this.options.loadEngineConfig(source.engine);
    registerStaticSecrets(config.allSecrets);
    if (opening.aborted) throw abortError(opening, cancelledError);
    const named = 'file' in source ? (options.target ?? this.options.defaultTarget) : undefined;
    const target = selectSessionTarget(config, named, this.hints.targetHint);
    usage.resolved(target.platform, target.engine, headed, configuredBrowser(target.engine));
    this.sessions.claimEngine(id, target.name, target.engine);
    const test = options.test === undefined ? undefined : await selectStandaloneTest(config, target, options.test, graph);
    if (opening.aborted) throw abortError(opening, cancelledError);
    const ttlMs = this.options.ttlMs ?? SESSION_TTL_MS;
    const abort = new AbortController();
    const cancel = (): void => abort.abort();
    if (opening.aborted) cancel();
    else opening.addEventListener('abort', cancel, { once: true });
    let owner: StandaloneSession | undefined;
    let commands: LiveSession['commands'] | undefined;
    const opened: string[] = [];
    let openingApp = false;

    try {
      owner = await openStandaloneSession({
        config,
        target: { ...target, video: { mode: 'off', source: 'default' } },
        headed,
        env: this.options.env,
        signal: abort.signal,
        timeoutMs: ttlMs + CLOSE_GRACE_MS,
        ...('file' in source && { services: { file: source.file, pool: this.services } }),
        notice: (scope, message, level = 'info') => {
          if (openingApp && scope === target.name) opened.push(message);
          this.log(level, `${scope}: ${message}`);
        },
        test,
      });
      const { automation: attempt } = owner;
      usage.resolvedBrowser(attempt.session.environment.read(attempt.agentRuntime.redact)?.['browser']);
      let openedApp = false;
      if (test === undefined && attempt.session.baseUrl === undefined && options.path !== undefined) {
        if (!attempt.session.verbs.has('navigate')) {
          throw new ConfigurationError('INVALID_ARGUMENT', `${this.hints.openName}: path opens a page by navigating, and target "${target.name}"'s engine has no navigate`);
        }
        openingApp = true;
        try {
          openedApp = await openInitialApp(attempt.client.app);
        } finally {
          openingApp = false;
        }
      }
      const ran = await owner.test?.run();
      commands = openInteractiveSession(
        attempt.agentRuntime,
        sessionSecretParams(config),
        ttlMs,
        {
          runId: attempt.runId,
          attemptId: attempt.attemptId,
          deadline: attempt.budget.deadline,
          reopenHint: this.hints.reopenHint,
          onWork: this.options.trackWork,
        },
      );
      const screen = sessionScreen();
      const recorder = this.recorder(id, config, attempt);
      let liveRef: LiveSession | undefined;
      const recordFailure = (code: string, category: ErrorCategory): void => {
        if (liveRef !== undefined) liveRef.lastFailure = { code, category };
      };
      const catalog = createSessionCatalog({
        gateway: this.hints.gateway,
        context: commands.context,
        screen,
        session: attempt.session,
        tools: attempt.agentRuntime.withEngineTools(resolveAgentTools(config.agent.tools, attempt.client.services, `agents.${config.agentNames[0]}`), `agents.${config.agentNames[0]}`),
        redact: attempt.agentRuntime.redact,
        projectRoot: config.projectRoot,
        attemptDir: attempt.artifacts.dir,
        recorder,
        appBase: attempt.session.baseUrl,
        fills: sessionFills(config),
        testRan: test === undefined ? undefined : testLocation(test.pair.test),
        hasAgent: config.agent.model !== undefined || config.agent.executor !== undefined,
        locator: commands.locator,
        warn: (message) => this.log('warning', message),
        onActionFailed: (cause) => {
          const { code, category } = classifyError(cause);
          recordFailure(code, category);
        },
        onRunCodeFailed: (code, cause) => {
          recordFailure(code, cause === undefined ? 'test' : classifyError(cause).category);
        },
        runCode: { attempt: () => attempt, outsideAttempt: true },
      });
      const now = new Date().toISOString();
      const live: LiveSession = {
        kind: 'standalone',
        id,
        target,
        origin: 'file' in source ? this.hints.originConfig(source.file) : this.hints.originEngine(source.engine.package),
        headed,
        outputDir: config.output,
        openedAt: now,
        lastActivityAt: now,
        owner,
        commands,
        screen,
        catalog,
        recorder,
        opened,
        openedApp,
        lastFailure: undefined,
        idleTimer: undefined,
        actions: 0,
        telemetryAllowed: config.telemetry !== false,
        usage,
      };
      liveRef = live;
      const outcome = test === undefined || ran === undefined ? undefined : attempt.agentRuntime.redact(describeTestOutcome(test, ran, config.projectRoot, this.hints.gateway));
      const screenLine = await this.firstScreen(live, outcome === undefined, options.path, (active) => {
        openingApp = active;
      });
      const text = this.openingText(live, config, screenLine, outcome);
      if (abort.signal.aborted) throw new InfrastructureError('CANCELLED', `opening session ${id} was cancelled`);
      commands.signal.throwIfAborted();
      opening.removeEventListener('abort', cancel);
      this.sessions.activate(live);
      const { signal } = commands;
      signal.addEventListener('abort', () => this.endOnItsOwn(live, errorMessage(signal.reason), 'step'), { once: true });
      this.touch(live);
      return {
        id,
        target: target.name,
        platform: target.platform,
        engine: { name: target.engine.name, version: target.engine.version },
        headed,
        outputDir: config.output,
        text,
      };
    } catch (cause) {
      opening.removeEventListener('abort', cancel);

      await commands?.close().catch((error: unknown) => this.log('warning', errorMessage(error)));
      for (const error of await owner?.close() ?? []) {
        this.log('warning', `cleanup after a failed open: ${error.code}: ${error.message}`);
      }

      throw cause;
    }
  }

  private configSource(options: OpenSessionOptions): ConfigSource {
    const { engine } = options;
    if (engine === undefined) return { file: this.options.locateConfig(options.config) };
    return { engine: typeof engine === 'string' ? { package: engine } : engine };
  }

  private endOnItsOwn(live: Session, why: string, endedBy: SessionEndedBy): void {
    if (!this.sessions.isLive(live.id)) return;
    this.log('warning', `session ${live.id} ended: ${why}`);
    this.close(why, live.id, endedBy).catch((cause: unknown) => this.log('error', `closing session ${live.id} failed: ${errorMessage(cause)}`));
  }

  private recorder(id: string, config: ResolvedConfig, attempt: AutomationSession): SessionRecorder | undefined {
    const { startVideo, stopVideo } = attempt.session.artifacts;
    if (startVideo === undefined || stopVideo === undefined) return undefined;
    return new SessionRecorder({
      startVideo,
      stopVideo,
      attemptDir: attempt.artifacts.dir,
      outDir: outputLayout(config.output).videos(id),
      operation: (timeoutMs) => ({
        signal: AbortSignal.timeout(timeoutMs),
        timeoutMs,
        runId: attempt.runId,
        attemptId: attempt.attemptId,
        origin: 'test',
      }),
      timeoutMs: config.cleanupTimeout,
      closeName: this.hints.closeName,
    });
  }

  private async firstScreen(
    live: LiveSession,
    open: boolean,
    path: string | undefined,
    setOpening: (opening: boolean) => void,
  ): Promise<string> {
    if (!open) {
      try {
        return firstScreenLine(live.screen, await live.commands.run('observe', () => live.catalog.context.observe()), this.hints.gateway);
      } catch (cause) {
        return `No screen to show: ${errorMessage(cause)}`;
      }
    }
    const base = live.owner.automation.session.baseUrl?.href;
    if (path !== undefined) {
      if (!live.commands.context.target.verbs.has('navigate')) {
        throw new ConfigurationError('INVALID_ARGUMENT', `${this.hints.openName}: path opens a page by navigating, and target "${live.target.name}"'s engine has no navigate`);
      }
      try {
        await live.commands.run('navigate', () => live.commands.context.actions.navigate(path));
      } catch (cause) {
        const rawLabel = navigationLabel(path, base);
        const shown = rawLabel || 'the app';
        const trimmedUrl = path.trim();
        const replaceUrlSpan = (text: string, needle: string, replacement: string): string => {
          let out = '';
          let cursor = 0;
          while (cursor < text.length) {
            const idx = text.indexOf(needle, cursor);
            if (idx === -1) break;
            let end = idx + needle.length;
            while (end < text.length && !/[\s"<>]/.test(text[end]!)) end += 1;
            while (end > idx + needle.length && /[),.;:!?'`\]}]/.test(text[end - 1]!)) end -= 1;
            out += text.slice(cursor, idx) + replacement;
            cursor = end;
          }
          return cursor === 0 ? text : out + text.slice(cursor);
        };
        const scrub = (text: string): string => {
          let cleaned = text;
          if (trimmedUrl.length > 1 && rawLabel !== trimmedUrl) cleaned = replaceUrlSpan(cleaned, trimmedUrl, shown);
          if (path.length > 1 && path !== trimmedUrl && rawLabel !== path) cleaned = replaceUrlSpan(cleaned, path, shown);
          return redactUrlsInText(cleaned);
        };
        const refusal = isAgentError(cause) && cause.cause !== undefined ? cause.cause : cause;
        if (base === undefined && classifyError(refusal).category === 'configuration') {
          const rawMessage = errorMessage(refusal);
          const cleanMessage = scrub(rawMessage);
          if (cleanMessage === rawMessage) throw refusal;
          const { category, code, retryable } = classifyError(refusal);
          throw new E2EError(category, code, cleanMessage, { retryable });
        }
        return `Opening ${shown} failed: ${scrub(errorMessage(cause))}\nUse navigate once the app is reachable.`;
      }
      live.catalog.lines.opened(path);
    } else {
      let opened: boolean;
      setOpening(true);
      const canNavigate = live.commands.context.target.verbs.has('navigate');
      try {
        opened = await openInitialApp(live.owner.automation.client.app);
      } catch (cause) {
        if (base === undefined || !canNavigate) throw cause;
        const shownBase = navigationLabel(base, base) || 'the app';
        return `Opening ${shownBase} failed: ${redactUrlsInText(errorMessage(cause))}\nUse navigate once the app is reachable.`;
      } finally {
        setOpening(false);
      }
      if (!opened) {
        return `No screen to show: target "${live.target.name}" has no base URL and its engine launches no pinned app, so nothing is open yet.`;
      }
      live.openedApp = true;
      live.catalog.lines.opened(canNavigate ? base : undefined);
    }
    const observation = await live.commands.run('observe', () => live.catalog.context.observe());
    return firstScreenLine(live.screen, observation, this.hints.gateway);
  }

  private openingText(live: LiveSession, config: ResolvedRunConfig, screen: string, outcome: string | undefined): string {
    const engine = live.target.engine;
    const lines = [
      ...(outcome === undefined ? [] : [outcome, '']),
      `Session ${live.id} open on target "${live.target.name}" (platform ${live.target.platform}, engine ${engine.name} ${engine.version}), ${live.headed ? 'headed' : 'headless'}; ${live.origin}`,
    ];
    const redact = live.owner.automation.agentRuntime.redact;
    lines.push(...appLines(live.target, live.owner.automation, config.services, outcome !== undefined, live.opened, live.openedApp).map((line) => redact(line)));
    lines.push(...sessionSecretLines(config));
    lines.push(this.hints.passSession(live.id));
    const entries = Object.entries(live.catalog.tools);
    const isAction = (name: string): boolean => isGrammarVerb(name) && name !== 'observe';
    const actions = entries.filter(([name]) => isAction(name));
    lines.push(
      `Tools (run one with ${this.hints.callSyntax}; ${this.hints.toolDetailExample()} shows a tool's arguments):`,
      ...entries.filter(([name]) => !isAction(name) && name !== 'run_code').map(([name, tool]) => catalogLine(name, tool, live.catalog.readOnly.has(name), redact)),
      ...(actions.length === 0 ? [] : [`- Single actions, each on a node id (target) or a point of the latest screenshot (x, y); ${this.hints.toolsName} lists what each does: ${actions.map(([name, tool]) => toolSignature(name, tool)).join('; ')}.`]),
    );
    const runCode = live.catalog.tools['run_code'];
    if (runCode !== undefined) {
      lines.push(`- ${toolSignature('run_code', runCode)}: JavaScript with loops, variables, and return values. Use it for most of the work: one call that reads, computes, acts, and asserts, in place of many single actions. A read's value shows in the result unless the code returns or logs. Its API:`, ...runCodeApi({ attempt: () => live.owner.automation }, this.hints.gateway).map((line) => `  ${line}`));
    }
    lines.push(
      `Node ids ("n42") come from the newest observation; an older id works only when exactly one node on the newest screen reads like its node. Every action prints the test line that repeats it. ${this.hints.closeWhenDone}`,
      this.hints.writingGuide,
    );
    return `${lines.join('\n')}\n\n${screen}`;
  }

  private touch(live: LiveSession): void {
    live.lastActivityAt = new Date().toISOString();
    if (live.idleTimer !== undefined) clearTimeout(live.idleTimer);
    const idleMs = this.options.idleMs ?? SESSION_IDLE_MS;
    live.idleTimer = setTimeout(() => this.endOnItsOwn(live, `idle for ${Math.round(idleMs / 60_000)} minutes`, 'idle'), idleMs);
    live.idleTimer.unref();
  }

  private run<T>(live: LiveSession, name: string, body: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.touch(live);
    live.actions += 1;
    return live.commands.run(name, body, signal);
  }
}

function selectSessionTarget(config: ResolvedConfig, name: string | undefined, hint: string): ResolvedTarget {
  const names = config.targets.map((target) => `"${target.name}"`).join(', ');
  if (name !== undefined) {
    const target = config.targets.find((candidate) => candidate.name === name);
    if (target === undefined) throw new ConfigurationError('UNKNOWN_TARGET', `unknown target "${name}"; the config declares ${names}`);
    return target;
  }
  const [only] = config.targets;
  if (only === undefined) throw new ConfigurationError('INVALID_CONFIG', 'the config declares no targets');
  if (config.targets.length > 1) {
    throw new ConfigurationError('TARGET_REQUIRED', `the config declares several targets (${names}); ${hint}`);
  }
  return only;
}
