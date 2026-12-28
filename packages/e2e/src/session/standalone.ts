import path from 'node:path';
import { checkAgentTools } from '@e2e-dev/core/lib/config/agent';
import { classifyError, serializeError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { localArtifacts } from '@e2e-dev/core/lib/run/artifacts';
import { launchSession, type AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { startHost, type StandaloneHost, type StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import { holdSecretRegistry } from '@e2e-dev/core/lib/secrets';
import type { ResolvedTarget } from '../config/project.ts';
import type { ResolvedRunConfig } from '../config/resolve-run.ts';
import { createAttemptArtifacts } from '../run/artifacts.ts';
import { AttemptGuestSessions } from '../run/guests.ts';
import { outputLayout } from '../run/output.ts';
import { NO_SERVICES, serviceCopies, servicesToStart, targetServiceViews } from '../run/services.ts';
import { createStandaloneTestRun, type StandaloneTest, type StandaloneTestRun } from '../run/standalone-test.ts';
import type { ServicePool } from './service-pool.ts';

interface SessionOptions {
  readonly config: ResolvedRunConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly services?: { file: string; pool: ServicePool };
  readonly notice?: StandaloneHostOptions['notice'];
  readonly test?: StandaloneTest | undefined;
}

export interface StandaloneSession {
  readonly automation: AutomationSession;
  readonly test: StandaloneTestRun | undefined;
  close(): Promise<readonly SerializedError[]>;
}

export async function openStandaloneSession(options: SessionOptions): Promise<StandaloneSession> {
  const { config, target, test, signal, headed, notice } = options;
  let releaseRegistry: (() => void) | undefined;
  let services = NO_SERVICES;
  let host: StandaloneHost | undefined;
  let automation: AutomationSession | undefined;
  let guests: AttemptGuestSessions | undefined;
  let testRun: StandaloneTestRun | undefined;
  const errors: SerializedError[] = [];
  const failure = (cause: unknown) => errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  const finish = async () => {
    try { if (testRun) errors.push(...await testRun.teardown()); } catch (cause) { failure(cause); }
    try { if (guests) for (const cause of await guests.settle('passed')) failure(cause); } catch (cause) { failure(cause); }
    try { if (automation) errors.push(...await automation.close()); } catch (cause) { failure(cause); }
    try { if (host) errors.push(...await host.close()); } catch (cause) { failure(cause); }
    try { await services.stop(failure); } catch (cause) { failure(cause); }
    guests?.[Symbol.dispose]();
    releaseRegistry?.();
    return errors;
  };
  let closing: Promise<readonly SerializedError[]> | undefined;
  const close = () => closing ??= finish();
  try {
    const shared = options.services;
    const starting = servicesToStart(config.services, target.needs);
    if (shared) services = await shared.pool.start(shared.file, starting, options, failure);
    const views = targetServiceViews(config, starting, services);
    const servicesForTarget = serviceCopies((name) => views.get(name));
    const values = servicesForTarget(target.name);
    checkAgentTools(config.agents, values);
    releaseRegistry = holdSecretRegistry(config);
    host = await startHost({
      config, target, headed, signal, services: values,
      ...(notice && { notice }),
    });
    const testId = test?.pair.test.id ?? `session:${target.name}`;
    const { runId } = host;
    automation = await launchSession(host, {
      signal, timeoutMs: options.timeoutMs, agent: test?.pair.agent,
      test: { testId, titlePath: [], index: 0 },
      output: ({ id: attemptId, steps }) => {
        const artifactsRoot = outputLayout(config.output).results;
        const segments = ['mcp', `${target.name}-${attemptId}`];
        if (!test && !config.artifactStore) return localArtifacts(path.join(artifactsRoot, ...segments), attemptId);
        const artifacts = createAttemptArtifacts({
          artifactsRoot, segments,
          attemptId, identity: { runId, testId }, currentStepId: () => steps.currentStepId,
          ...(config.artifactStore && { store: config.artifactStore }),
        });
        if (test) guests = new AttemptGuestSessions(steps, artifacts, { keep: undefined, trace: undefined, filePrefix: '', cleanupTimeout: config.cleanupTimeout });
        return artifacts;
      },
    });
    if (test && guests) {
      testRun = createStandaloneTestRun(automation, test, {
        config, target, headed, engine: host.engine, guests, servicesForTarget,
        onLaunchCleanup: (error) => errors.push(error),
        notice: (message) => notice?.(target.name, message),
      });
    }
    return { automation, test: testRun, close };
  } catch (cause) {
    for (const error of await close()) notice?.(target.name, error.message, 'warning');
    throw cause;
  }
}
