import { createRequire } from 'node:module';
import type { ModelAdapter } from '../agent/model/adapter.ts';
import type * as ExecutorJudgeMod from '../agent/model/executor-judge.ts';
import type * as SdkMod from '../agent/model/sdk.ts';
import type { ExecutorAttempt } from '../agent/executor.ts';
import type { ResolvedAgentConfig, ResolvedModel } from '../config/agent.ts';
import { classifyError, type E2EError } from '../internal/errors.ts';

const ownRequire = createRequire(import.meta.url);
let executorJudgeMod: typeof ExecutorJudgeMod | undefined;
let sdkMod: typeof SdkMod | undefined;

export async function preloadModelAdaptersIfNeeded(): Promise<void> {
  if (process.features.require_module !== false && !('__vitest_worker__' in globalThis)) return;
  if (executorJudgeMod === undefined || sdkMod === undefined) {
    [executorJudgeMod, sdkMod] = await Promise.all([
      import('../agent/model/executor-judge.ts'),
      import('../agent/model/sdk.ts'),
    ]);
  }
}

function loadExecutorJudge(): typeof ExecutorJudgeMod {
  executorJudgeMod ??= ownRequire('@e2e-dev/core/lib/agent/model/executor-judge') as typeof ExecutorJudgeMod;
  return executorJudgeMod;
}

function loadSdk(): typeof SdkMod {
  sdkMod ??= ownRequire('@e2e-dev/core/lib/agent/model/sdk') as typeof SdkMod;
  return sdkMod;
}

export class ModelAdapters {
  private readonly adapters = new Map<unknown, ModelAdapter>();
  private readonly checked = new Set<ResolvedAgentConfig>();
  private failure: E2EError | undefined;

  constructor(private readonly onFailure?: (error: E2EError) => void) {}

  readonly preflight = (agent: ResolvedAgentConfig, name: string, canReplay = false): void => {
    if (this.failure !== undefined) throw this.failure;
    if (this.checked.has(agent)) return;
    if (agent.model === undefined && (canReplay || agent.executor !== undefined)) return;
    try {
      this.build(agent.model, name);
      this.build(agent.judge, name);
      this.checked.add(agent);
    } catch (cause) {
      const failure = classifyError(cause);
      this.unservedModel(failure);
      throw failure;
    }
  };

  readonly unservedModel = (error: E2EError): void => {
    if (this.failure !== undefined || this.onFailure === undefined) return;
    this.failure = error;
    this.onFailure(error);
  };

  readonly judge = (agent: ResolvedAgentConfig, name: string, attempt: ExecutorAttempt): ModelAdapter => {
    const { answeringExecutor, createExecutorJudge } = loadExecutorJudge();
    const executor = answeringExecutor(agent);
    return executor === undefined ? this.build(agent.judge, name) : createExecutorJudge(executor, attempt);
  };

  readonly build = (model: ResolvedModel | undefined, name: string): ModelAdapter => {
    const { createModelAdapter } = loadSdk();
    if (model === undefined) return createModelAdapter(model, name);
    const key = model.model;
    let adapter = this.adapters.get(key);
    if (adapter === undefined) {
      adapter = createModelAdapter(model);
      this.adapters.set(key, adapter);
    }
    return adapter;
  };
}
