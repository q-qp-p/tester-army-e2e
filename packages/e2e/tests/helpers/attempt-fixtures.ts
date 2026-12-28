import type { AgentCacheContext } from '@e2e-dev/core/lib/cache/context';
import type { Engine } from '@e2e-dev/core/lib/engine/index';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { preloadAgentIfNeeded, type ArtifactSink } from '@e2e-dev/core/lib/run/client';
import { createFixtures } from '../../src/run/fixtures.ts';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { ModelAdapters } from '@e2e-dev/core/lib/run/model-adapters';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import type { E2EConfig } from '../../src/run-types.ts';
import { openEngineSession } from './engine-session.ts';

export const ATTEMPT_TARGET = 'fake';

export interface AttemptFixturesOptions {
  readonly config?: Partial<E2EConfig>;
  readonly signal?: AbortSignal;
  readonly titlePath?: readonly string[];
  readonly agentContext?: string;
  readonly budgetMs?: number;
  readonly artifacts?: ArtifactSink;
  readonly cache?: AgentCacheContext;
  readonly redact?: (text: string) => string;
}

export interface AttemptFixturesResult extends ReturnType<typeof createFixtures> {
  readonly steps: StepRecorder;
  readonly config: ReturnType<typeof resolveConfig>;
  readonly session: TargetSession;
}

export async function attemptFixtures(
  engine: Engine,
  options: AttemptFixturesOptions = {},
): Promise<AttemptFixturesResult> {
  await preloadAgentIfNeeded();
  const target = { name: ATTEMPT_TARGET, engine };
  const config = resolveConfig({ targets: [target], cache: 'off', ...options.config }, { projectRoot: process.cwd(), env: {} });
  const signal = options.signal ?? new AbortController().signal;
  const steps = new StepRecorder('attempt', options.redact === undefined ? {} : { redact: options.redact });
  const artifacts: ArtifactSink = options.artifacts ?? { dir: '/tmp', register: () => 'artifact', link: () => 'artifact' };
  const session = await openEngineSession(engine, { targetName: ATTEMPT_TARGET, signal, artifactsDir: artifacts.dir });
  const client = createFixtures({
    config,
    target: config.targets[0]!,
    session,
    steps,
    budget: new AttemptBudget(signal, new Deadline(options.budgetMs ?? 10_000)),
    runId: 'run',
    attemptId: 'attempt',
    attempt: { testId: 'test', attemptId: 'attempt', titlePath: options.titlePath ?? [], index: 0, signal, memory: new Map() },
    artifacts,
    priorSteps: () => steps.completed(),
    agentContext: options.agentContext,
    saveSession: undefined,
    models: new ModelAdapters(() => {}),
    ...(options.cache === undefined ? {} : { cache: options.cache }),
  });
  return { ...client, steps, config, session };
}
