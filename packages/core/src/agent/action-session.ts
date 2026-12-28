import type { AgentParams } from '../types.ts';
import { redactParams, validateParams } from './act-validation.ts';
import type { ActionContext } from './executor.ts';
import type { AgentContext } from './invocation.ts';
import { executorRedactors } from './redaction.ts';
import { createStepExecution } from './step-execution.ts';

interface ActionSessionOptions {
  readonly params?: AgentParams | undefined;
  readonly timeoutMs: number;
  readonly callSignal?: () => AbortSignal;
  readonly attachScreenshot?: ActionContext['attachScreenshot'];
}

export function createActionSession(runtime: AgentContext, options: ActionSessionOptions) {
  const { projected, secrets, templates } = validateParams(options.params, 'session', runtime.config);
  const params = projected === undefined ? undefined : redactParams(projected, templates, runtime.redact, 'session').params;
  const { accounting, bindings, feed } = createStepExecution(runtime, {
    accounting: {
      api: 'session',
      timeoutMs: options.timeoutMs,
      maxActions: Number.POSITIVE_INFINITY,
      maxModelCalls: 0,
      contextBytes: 0,
      ...(options.callSignal === undefined ? {} : { callSignal: options.callSignal }),
    },
    observation: {
      pixelsAllowed: true,
      maxObservationBytes: runtime.config.agent.maxObservationBytes,
      maxInputTokens: runtime.config.agent.maxInputTokens,
    },
    actions: { instruction: '', params, secrets, trace: () => undefined },
  });
  const context: ActionContext = {
    step: { kind: 'act', secrets: [...secrets.values()].map(({ name, purpose }) => ({ name, purpose })) },
    target: runtime.target,
    ...bindings,
    attachScreenshot: options.attachScreenshot ?? bindings.attachScreenshot,
  };
  executorRedactors.set(context, runtime.redact);
  return { context, accounting, feed };
}
