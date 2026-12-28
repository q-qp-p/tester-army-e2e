import path from 'node:path';
import { createActionSession } from '@e2e-dev/core/lib/agent/action-session';
import { loadAiSdkIfInstalled } from '@e2e-dev/core/lib/agent/ai-sdk';
import type { AgentContext } from '@e2e-dev/core/lib/agent/invocation';
import { OperationQueue } from '@e2e-dev/core/lib/internal/operation-queue';
import type { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { resolveAgentTools } from '@e2e-dev/core/lib/config/agent';
import type { ResolvedTarget } from '../../config/project.ts';
import { classifyError, ConfigurationError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { abortError, cancelledError, Deadline, withAbort, withTimeout } from '@e2e-dev/core/lib/internal/time';
import { LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import { localArtifacts, writeScreenshot } from '@e2e-dev/core/lib/run/artifacts';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { createEngineMembers, type ArtifactSink } from '@e2e-dev/core/lib/run/client';
import { outputLayout } from '../output.ts';
import { sessionRecordings } from '@e2e-dev/core/lib/run/recordings';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import type { SessionCatalog } from '../../session-tools/catalog.ts';
import type { SessionRecorder } from '../../session-tools/recording.ts';
import { sessionHints, type SessionGateway } from '../../session-tools/surface.ts';
import { actionResult, catalogLine, catalogTool, describeToolDetail, errorResult, firstScreenLine, invokeTool, redactResult, sessionScreen, toolContract, unavailableSessionTool } from '../../session-tools/tools.ts';
import { sessionFills, sessionSecretLines, sessionSecretParams } from '../../session-tools/secrets.ts';
import { heldTestToolCallScope } from './held-test-tool-scope.ts';
import type { StepAttachmentRequest, StepAttachmentResponse, StepHoldMessage } from './protocol.ts';

type Attachment = {
  readonly id: string;
  readonly gateway: SessionGateway;
  catalog: SessionCatalog | undefined;
  readonly signal: AbortSignal;
  readonly controller: AbortController;
  readonly queue: OperationQueue;
  readonly requests: Map<string, AbortController>;
  recorder: SessionRecorder | undefined;
  running: boolean;
};

type HeldTestToolsOptions = {
  readonly output: string;
  readonly runtime: AgentContext;
  readonly runId: string;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  readonly runRecordsVideo: boolean;
  readonly notice: ((message: string) => void) | undefined;
  readonly services: Readonly<Record<string, unknown>>;
};

type RecordingSave = {
  readonly text?: string | undefined;
  readonly error?: unknown;
};

export class HeldTestTools {
  private attachment: Attachment | undefined;
  private readonly saves: Promise<RecordingSave>[] = [];

  constructor(private readonly options: HeldTestToolsOptions) {}

  get attemptId(): string {
    return this.options.runtime.attempt.attemptId;
  }

  get attachmentLabels(): StepHoldMessage['attachmentLabels'] {
    const { redact, attempt, target } = this.options.runtime;

    return {
      title: redact(attempt.titlePath.join(' › ')),
      target: redact(target.name),
    };
  }

  get runningCall(): boolean {
    return this.attachment?.running === true;
  }

  async request(requestId: string, request: StepAttachmentRequest): Promise<StepAttachmentResponse> {
    const { redact } = this.options.runtime;

    try {
      switch (request.kind) {
        case 'attach':
          return await this.attach(requestId, request.attachId, request.sessionId, request.gateway);

        case 'detach':
          if (this.attachment?.id === request.attachmentId) {
            const saved = await this.end(new ConfigurationError('NO_SESSION', 'the attachment was detached'));
            const recording = saved?.text;

            return recording === undefined ? { kind: 'detach' } : { kind: 'detach', recording };
          }

          return { kind: 'detach' };

        case 'detail': {
          const { attachment, catalog } = this.catalogFor(request.attachmentId);

          if (attachment.signal.aborted) {
            throw abortError(attachment.signal, cancelledError);
          }

          const tool = this.tool(attachment, catalog, request.name);
          const readOnly = catalog.readOnly.has(request.name);
          const detail = describeToolDetail(request.name, tool, readOnly);

          return {
            kind: 'detail',
            text: redact(detail),
            tool: toolContract(request.name, tool, readOnly, catalog.project.has(request.name), redact),
          };
        }

        case 'call': {
          const { attachment, catalog } = this.catalogFor(request.attachmentId);

          try {
            return await this.run(requestId, attachment, async (signal) => {
              const result = await invokeTool(request.name, this.tool(attachment, catalog, request.name), request.args, { signal }, attachment.gateway);
              const store = heldTestToolCallScope.getStore();
              const output = actionResult(request.name, result, store?.errorCode !== undefined);

              return {
                kind: 'call',
                tool: redact(request.name),
                result: redactResult(output, redact),
                errorCode: store?.errorCode,
                ...(store?.errorCategory === undefined ? {} : { errorCategory: store.errorCategory }),
              };
            });
          } catch (cause) {
            const classified = classifyError(cause);
            return {
              kind: 'call',
              tool: redact(request.name),
              result: redactResult(errorResult(cause), redact),
              errorCode: redact(classified.code),
              errorCategory: classified.category,
            };
          }
        }
      }
    } catch (cause) {
      const { category, code, message } = classifyError(cause);

      return { kind: 'error', error: { category, code: redact(code), message: redact(message) } };
    }
  }

  private async attach(
    requestId: string,
    attachId: string,
    sessionId: string,
    gateway: SessionGateway,
  ): Promise<Extract<StepAttachmentResponse, { kind: 'attach' }>> {
    if (this.attachment !== undefined) {
      throw new ConfigurationError('INVALID_ARGUMENT', 'this test already has an attachment');
    }

    const { attempt, redact, target } = this.options.runtime;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, attempt.signal]);
    const screen = sessionScreen();

    const attachment: Attachment = {
      id: requestId,
      gateway,
      catalog: undefined,
      signal,
      controller,
      queue: new OperationQueue(),
      requests: new Map(),
      recorder: undefined,
      running: false,
    };

    this.attachment = attachment;

    try {
      const { catalog, observation } = await this.run(requestId, attachment, async (callSignal) => {
        const openedCatalog = await this.createCatalog(callSignal, attachment, sessionId, screen);
        attachment.catalog = openedCatalog;

        try {
          const firstScreen = firstScreenLine(screen, await openedCatalog.context.observe(), gateway);

          return { catalog: openedCatalog, observation: firstScreen };
        } catch (cause) {
          return { catalog: openedCatalog, observation: `No screen to show: ${errorMessage(cause)}` };
        }
      });

      const title = attempt.titlePath.join(' › ');
      const summary = [
        `Attached to ${attachId}, "${title}" on target "${target.name}".`,
        ...sessionSecretLines(this.options.runtime.config),
      ].join('\n');
      const engine = this.options.target.engine;

      return {
        kind: 'attach',
        opening: {
          target: redact(target.name),
          platform: redact(target.platform),
          engine: {
            name: redact(engine.name),
            version: redact(engine.version),
          },
          headed: this.options.headed,
          projectTools: [...catalog.project].map(redact),
          summary: redact(summary),
          catalog: Object.entries(catalog.tools).map(([name, tool]) =>
            catalogLine(name, tool, catalog.readOnly.has(name), redact),
          ),
          tools: Object.entries(catalog.tools).map(([name, tool]) =>
            toolContract(name, tool, catalog.readOnly.has(name), catalog.project.has(name), redact),
          ),
          observation: redact(observation),
        },
      };
    } catch (cause) {
      if (this.attachment === attachment) {
        await this.end(classifyError(cause));
      }

      throw cause;
    }
  }

  private catalogFor(attachmentId: string) {
    const attachment = this.attachment;

    if (attachment?.id !== attachmentId || attachment.catalog === undefined) {
      throw new ConfigurationError('NO_SESSION', 'the test resumed');
    }

    return { attachment, catalog: attachment.catalog };
  }

  cancel(requestId: string): void {
    this.attachment?.requests.get(requestId)?.abort();
  }

  end(reason: Error): Promise<RecordingSave> | undefined {
    const attachment = this.attachment;

    if (attachment === undefined) {
      return undefined;
    }

    this.attachment = undefined;
    attachment.controller.abort(reason);

    if (attachment.recorder === undefined) {
      return undefined;
    }

    const { config, redact } = this.options.runtime;
    const saving = withTimeout(
      attachment.recorder.saveOnClose(),
      config.cleanupTimeout,
      () => new InfrastructureError('CLEANUP_TIMEOUT', 'stopping the attached recording timed out'),
    ).then(
      (recording): RecordingSave => {
        const text = recording === undefined ? undefined : redact(recording);

        if (text !== undefined) {
          this.options.notice?.(text);
        }

        return { text };
      },
      (cause: unknown): RecordingSave => {
        const text = redact(`The running recording could not be saved: ${errorMessage(cause)}`);
        this.options.notice?.(text);

        return { text, error: cause };
      },
    );
    this.saves.push(saving);

    return saving;
  }

  async settleRecordings(): Promise<unknown[]> {
    const saves = await Promise.all(this.saves);

    return saves.flatMap((save) => 'error' in save ? [save.error] : []);
  }

  private tool(attachment: Attachment, catalog: SessionCatalog, name: string): SessionCatalog['tools'][string] {
    const tool = catalogTool(catalog, name);

    if (tool !== undefined) {
      return tool;
    }

    throw unavailableSessionTool(this.options.runtime.target.name, catalog, name, attachment.gateway);
  }

  private async run<T>(requestId: string, attachment: Attachment, body: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const request = new AbortController();
    attachment.requests.set(requestId, request);
    const signal = AbortSignal.any([attachment.signal, request.signal]);

    try {
      const queued = attachment.queue.run(async () => {
        if (signal.aborted) throw abortError(signal, cancelledError);
        const call = {
          signal,
          running: true,
          errorCode: undefined,
          errorCategory: undefined,
        };
        attachment.running = true;

        try {
          return await heldTestToolCallScope.run(call, () => body(signal));
        } finally {
          call.running = false;
          attachment.running = false;
        }
      });
      return await withAbort(queued, signal, cancelledError);
    } finally {
      attachment.requests.delete(requestId);
    }
  }

  private async createCatalog(
    callSignal: AbortSignal,
    attachment: Attachment,
    sessionId: string,
    screen: ScreenPresenter,
  ): Promise<SessionCatalog> {
    const [{ createSessionCatalog }, { SessionRecorder }] = await Promise.all([
      import('../../session-tools/catalog.ts'),
      import('../../session-tools/recording.ts'),
      loadAiSdkIfInstalled(),
    ]);

    if (callSignal.aborted) {
      throw abortError(callSignal, cancelledError);
    }

    const { artifacts, config, redact } = this.options.runtime;
    const { signal } = attachment;
    const budget = {
      get signal() {
        return heldTestToolCallScope.getStore()?.signal ?? signal;
      },
      deadline: new Deadline(Number.POSITIVE_INFINITY),
    };

    const session = this.options.runtime.engine.session;
    const { startVideo, stopVideo } = session.artifacts;

    if (startVideo !== undefined && stopVideo !== undefined) {
      attachment.recorder = new SessionRecorder({
        beforeStart: () => {
          if (budget.signal.aborted) {
            throw abortError(budget.signal, cancelledError);
          }

          if (this.options.runRecordsVideo) {
            throw new ConfigurationError(
              'UNSUPPORTED_CAPABILITY',
              `The run already records this test. Run video is written to ${path.join(artifacts.dir, 'video')}.`,
            );
          }

          if (sessionRecordings(session, this.options.target.name).spanRunning) {
            throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'The test already has a recording started by screen.startRecording().');
          }
        },
        startVideo,
        stopVideo,
        attemptDir: artifacts.dir,
        outDir: outputLayout(this.options.output).videos(sessionId),
        operation: (timeoutMs) => ({
          signal: AbortSignal.timeout(timeoutMs),
          timeoutMs,
          runId: this.options.runId,
          attemptId: this.attemptId,
          origin: 'test',
        }),
        timeoutMs: config.cleanupTimeout,
        closeName: sessionHints(attachment.gateway).closeName,
      });
    }

    const engine = this.locator(budget);
    const { debug: _debug, ...runtime } = {
      ...this.options.runtime,
      engine,
      steps: new StepRecorder(this.attemptId, { redact }),
    };
    let screenshots: ArtifactSink | undefined;
    const statementBudget = new AttemptBudget(signal, new Deadline(Number.POSITIVE_INFINITY));
    const buildCodeAttempt = () => {
      const steps = new StepRecorder(this.attemptId, { redact, appLogs: this.options.runtime.steps.appLogs });
      const target = this.options.target;
      const runId = this.options.runId;
      const attemptId = this.attemptId;
      const members = createEngineMembers({ config, target, session, steps, budget: statementBudget, runId, attemptId, artifacts });
      return {
        agentRuntime: { ...runtime, engine: members.engine, steps },
        budget: statementBudget,
        signal,
        session,
        client: { app: members.app, screen: members.context.screen, services: this.options.services, context: members.context },
      };
    };
    let codeAttempt: ReturnType<typeof buildCodeAttempt> | undefined;
    const { context, accounting } = createActionSession(runtime, {
      params: sessionSecretParams(config),
      timeoutMs: 0,
      callSignal: () => budget.signal,
      attachScreenshot: async (pixels, label) => {
        screenshots ??= localArtifacts(path.join(outputLayout(this.options.output).results, 'mcp', sessionId), sessionId).sink;
        const name = await writeScreenshot(screenshots.dir, label, pixels.data);
        const id = screenshots.register('screenshot', name);
        runtime.steps.attachArtifact(id);

        return id;
      },
    });
    signal.addEventListener('abort', () => accounting.close(), { once: true });

    return createSessionCatalog({
      gateway: attachment.gateway,
      context,
      screen,
      locator: engine,
      session,
      tools: runtime.withEngineTools(resolveAgentTools(config.agent.tools, this.options.services, `agents.${config.agentNames[0]}`), `agents.${config.agentNames[0]}`),
      redact,
      projectRoot: config.projectRoot,
      attemptDir: runtime.artifacts.dir,
      recorder: attachment.recorder,
      fills: sessionFills(config),
      attached: true,
      onActionFailed: (cause) => {
        const call = heldTestToolCallScope.getStore();

        if (call !== undefined) {
          const classified = classifyError(cause);
          call.errorCode = redact(classified.code);
          call.errorCategory = classified.category;
        }
      },
      onRunCodeFailed: (code, cause) => {
        const call = heldTestToolCallScope.getStore();

        if (call !== undefined) {
          call.errorCode = redact(code);
          call.errorCategory = cause === undefined ? 'test' : classifyError(cause).category;
        }
      },
      runCode: {
        attempt: (requestSignal) => {
          statementBudget.enter(requestSignal ?? signal, Number.POSITIVE_INFINITY);
          codeAttempt ??= buildCodeAttempt();
          return codeAttempt;
        },
      },
      warn: () => undefined,
      appBase: session.baseUrl,
    });
  }

  private locator(budget: Pick<AttemptBudget, 'signal' | 'deadline'>): LocatorEngine {
    const { config, redact } = this.options.runtime;

    return LocatorEngine.create({
      session: this.options.runtime.engine.session,
      budget,
      redact,
      runId: this.options.runId,
      attemptId: this.attemptId,
      actionTimeout: config.actionTimeout,
      assertionTimeout: config.assertionTimeout,
    });
  }
}
