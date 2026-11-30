import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  forcedToolChoiceRefusal,
  isForcedToolCallSkipped,
  prefersAutoToolChoice,
  rememberAutoToolChoice,
} from '@e2e-dev/core/lib/agent/model/tool-choice';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { createEngineSession } from '@e2e-dev/core/lib/engine/session';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { createFixtures } from '@e2e-dev/core/lib/run/fixtures';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { WorkerModels } from '@e2e-dev/core/lib/run/worker-models';
import type { E2EConfig } from '../../src/run-types.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel, loopCalls, type LoopResponder } from '../helpers/fake-loop-model.ts';
import { snapshot } from '../helpers/snapshot.ts';

runAgentStepsOnFakeTime();

/** A real fixture graph with an in-memory engine and no runner process or model provider. */
function runtime(overrides: Partial<E2EConfig> = {}) {
  const engine = defineEngine({ name: 'fake', version: '1', spiVersion: 1, observe: async () => snapshot([]) });
  const config = resolveConfig(
    { targets: [{ name: 'fake', platform: 'custom', engine }], cache: 'off', ...overrides },
    { projectRoot: process.cwd(), env: {} },
  );
  const signal = new AbortController().signal;
  const steps = new StepRecorder('attempt');
  const { fixtures } = createFixtures({
    config,
    target: config.targets[0]!,
    session: createEngineSession({ engine, targetName: 'fake' }),
    steps,
    budget: new AttemptBudget(signal, new Deadline(10_000)),
    runId: 'run',
    attemptId: 'attempt',
    attempt: { testId: 'test', attemptId: 'attempt', titlePath: [], index: 0, signal, memory: new Map() },
    artifacts: { dir: '/tmp', register: () => 'artifact', link: () => 'artifact' },
    priorSteps: () => steps.completed(),
    agentContext: undefined,
    saveSession: undefined,
    models: new WorkerModels(() => {}),
  });
  return { fixtures, steps };
}

/** What Anthropic answers, and the gateway forwards, when a model does not take a forced tool choice. */
const REJECTION = Object.assign(new Error('tool_choice: type "tool" and "any" are not supported for this model.'), {
  statusCode: 400,
});

/** A read-only project tool, so a turn can do something other than conclude. */
const peek = defineTool({ inputSchema: z.object({}), execute: async () => 'looked' }, { mutates: false });

const conclude = { toolName: 'complete_step', input: { status: 'passed', summary: 'done' } };

/** A model that refuses every forced choice and otherwise follows the script. */
function refusingForcedChoice(respond: LoopResponder): LoopResponder {
  return (call) => {
    if (call.toolChoice !== 'auto') throw REJECTION;
    return respond(call);
  };
}

describe('tool loop forced tool choice', () => {
  it('retries with auto, under the same instructions, when the model rejects a forced choice', async () => {
    const model = installFakeLoopModel(
      refusingForcedChoice(({ turn }) => (turn === 2 ? [{ toolName: 'peek', input: {} }] : [conclude])),
    );
    const { fixtures, steps } = runtime({ agents: { default: { tools: { peek }, model } } });

    await fixtures.agent.act('look around');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto', 'auto']);
    // The retried request is the refused one, sent again: the tool-calls-only
    // rule was in the instructions from the start, so the switch changes
    // nothing a provider binds reasoning to.
    expect(loopCalls[1]!.prompt).toBe(loopCalls[0]!.prompt);
    expect(loopCalls[0]!.system).toContain('Reply with tool calls only');
    expect(loopCalls.map((call) => call.system)).toEqual([loopCalls[0]!.system, loopCalls[0]!.system, loopCalls[0]!.system]);
    const step = steps.all()[0]!;
    expect(step.status).toBe('passed');
    // The refused request never answered, so it is not a model call the step paid for.
    expect(step.metrics?.modelCalls).toBe(2);
  });

  it.each([
    { maxModelCalls: 10, forcedChoice: 'required' },
    { maxModelCalls: 1, forcedChoice: 'tool:complete_step' },
  ])('retries Anthropic manual thinking with auto after $forcedChoice is rejected', async ({ maxModelCalls, forcedChoice }) => {
    const thinking = { anthropic: { thinking: { type: 'enabled', budgetTokens: 2048 } } };
    const model = installFakeLoopModel(({ toolChoice }) => {
      if (toolChoice !== 'auto') {
        throw Object.assign(new Error('Bad Request'), {
          statusCode: 400,
          responseBody: JSON.stringify({
            error: { message: 'Thinking may not be enabled when tool_choice forces tool use.' },
          }),
        });
      }
      return [conclude];
    });
    const { fixtures, steps } = runtime({
      agents: { default: { model, maxModelCalls, providerOptions: thinking } },
    });

    await expect(fixtures.agent.act('do the thing')).resolves.toMatchObject({ summary: 'done' });

    expect(loopCalls.map((call) => call.toolChoice)).toEqual([forcedChoice, 'auto']);
    expect(loopCalls.map((call) => call.providerOptions)).toEqual([thinking, thinking]);
    expect(steps.all()[0]).toMatchObject({ status: 'passed', metrics: { modelCalls: 1 } });
  });

  it('scopes a manual-thinking refusal to matching providerOptions when agents share a model', async () => {
    const thinking = { anthropic: { thinking: { type: 'enabled', budgetTokens: 2048 } } };
    const model = installFakeLoopModel(({ toolChoice, providerOptions }) => {
      const manualThinking =
        (providerOptions?.['anthropic'] as { thinking?: { type?: string } } | undefined)?.thinking?.type === 'enabled';
      if (manualThinking && toolChoice !== 'auto') {
        throw Object.assign(new Error('Thinking may not be enabled when tool_choice forces tool use.'), {
          statusCode: 400,
        });
      }
      if (!manualThinking && toolChoice === 'auto') {
        return { text: 'Looks ready.' };
      }
      return [conclude];
    });
    const { fixtures } = runtime({
      agents: {
        default: { model, maxModelCalls: 1 },
        deep: { model, providerOptions: thinking },
      },
    });

    await expect(fixtures.agent.act('first deep step', { agent: 'deep' })).resolves.toMatchObject({ summary: 'done' });
    await expect(fixtures.agent.act('second deep step', { agent: 'deep' })).resolves.toMatchObject({ summary: 'done' });
    await expect(fixtures.agent.act('fast non-thinking step')).resolves.toMatchObject({ summary: 'done' });

    expect(loopCalls.map((call) => call.toolChoice)).toEqual([
      'required',
      'auto',
      'auto',
      'tool:complete_step',
    ]);
  });

  it('keeps forced tool calls for an agent that turns off thinking the shared model enables by default', async () => {
    const off = { anthropic: { thinking: { type: 'disabled' } } };
    // Thinking comes from the model itself here, as with AI SDK `defaultSettingsMiddleware`,
    // so the agent that inherits it sends no providerOptions.
    const model = installFakeLoopModel(({ toolChoice, providerOptions }) => {
      const thinkingOff =
        (providerOptions?.['anthropic'] as { thinking?: { type?: string } } | undefined)?.thinking?.type === 'disabled';
      if (!thinkingOff && toolChoice !== 'auto') {
        throw Object.assign(new Error('Thinking may not be enabled when tool_choice forces tool use.'), {
          statusCode: 400,
        });
      }
      if (thinkingOff && toolChoice === 'auto') {
        return { text: 'Looks ready.' };
      }
      return [conclude];
    });
    const { fixtures } = runtime({
      agents: {
        default: { model },
        lean: { model, maxModelCalls: 1, providerOptions: off },
      },
    });

    await expect(fixtures.agent.act('default-thinking step')).resolves.toMatchObject({ summary: 'done' });
    await expect(fixtures.agent.act('lean step', { agent: 'lean' })).resolves.toMatchObject({ summary: 'done' });

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto', 'tool:complete_step']);
  });

  it('remembers a refusal under providerOptions whose own fields hold a bigint that toJSON writes as text', async () => {
    /** A 64-bit id: its own field is a bigint, its JSON form a decimal string. */
    const requestId = Object.assign(Object.create({ toJSON: () => '10' }) as object, { value: 10n });
    const model = installFakeLoopModel(({ toolChoice }) => {
      if (toolChoice !== 'auto') {
        throw Object.assign(new Error('Thinking may not be enabled when tool_choice forces tool use.'), {
          statusCode: 400,
        });
      }
      return [conclude];
    });
    const { fixtures } = runtime({
      agents: { default: { model, providerOptions: { anthropic: { thinking: { type: 'enabled' } }, tracing: { requestId } } } },
    });

    await expect(fixtures.agent.act('first')).resolves.toMatchObject({ summary: 'done' });
    await expect(fixtures.agent.act('second')).resolves.toMatchObject({ summary: 'done' });

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto', 'auto']);
  });

  it('scopes a refusal by the JSON form of providerOptions, toJSON applied', async () => {
    /** A setting whose own fields are equal for every type: only its `toJSON` tells them apart. */
    const thinking = (type: string) => ({
      anthropic: { thinking: Object.assign(Object.create({ toJSON: () => ({ type }) }) as object, { id: 1 }) },
    });
    const model = installFakeLoopModel(({ toolChoice, providerOptions }) => {
      const manualThinking = JSON.stringify(providerOptions).includes('"enabled"');
      if (manualThinking && toolChoice !== 'auto') {
        throw Object.assign(new Error('Thinking may not be enabled when tool_choice forces tool use.'), {
          statusCode: 400,
        });
      }
      return [conclude];
    });
    const { fixtures } = runtime({
      agents: {
        default: { model, providerOptions: thinking('enabled') },
        lean: { model, maxModelCalls: 1, providerOptions: thinking('disabled') },
      },
    });

    await expect(fixtures.agent.act('deep step')).resolves.toMatchObject({ summary: 'done' });
    await expect(fixtures.agent.act('lean step', { agent: 'lean' })).resolves.toMatchObject({ summary: 'done' });

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto', 'tool:complete_step']);
  });

  it('remembers a refusal that names the model for agents with other providerOptions', async () => {
    const model = installFakeLoopModel(refusingForcedChoice(() => [conclude]));
    const { fixtures } = runtime({
      agents: {
        default: { model },
        low: { model, providerOptions: { anthropic: { effort: 'low' } } },
        high: { model, providerOptions: { anthropic: { effort: 'high' } } },
      },
    });

    await fixtures.agent.act('low step', { agent: 'low' });
    await fixtures.agent.act('high step', { agent: 'high' });
    await fixtures.agent.act('default step');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto', 'auto', 'auto']);
  });

  it('remembers the refusal for later steps on the same model', async () => {
    const model = installFakeLoopModel(refusingForcedChoice(() => [conclude]));
    const { fixtures } = runtime({ agents: { default: { model } } });

    await fixtures.agent.act('first');
    await fixtures.agent.act('second');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto', 'auto']);
  });

  it('offers only complete_step under auto on the forced-conclusion turns', async () => {
    const model = installFakeLoopModel(
      refusingForcedChoice(({ toolNames }) =>
        toolNames.length === 1 && toolNames[0] === 'complete_step' ? [conclude] : [{ toolName: 'peek', input: {} }],
      ),
    );
    const { fixtures, steps } = runtime({
      agents: { default: { tools: { peek }, model, maxModelCalls: 4 } },
    });

    await fixtures.agent.act('look until told to stop');

    const last = loopCalls.at(-1)!;
    expect(last.toolNames).toEqual(['complete_step']);
    expect(last.toolChoice).toBe('auto');
    expect(steps.all()[0]!.status).toBe('passed');
  });

  it('sends the wind-down notice once when the turn that carried it is asked again', async () => {
    const model = installFakeLoopModel(refusingForcedChoice(() => [conclude]));
    const { fixtures } = runtime({ agents: { default: { model, maxModelCalls: 5 } } });

    await fixtures.agent.act('do the thing');

    expect(loopCalls).toHaveLength(2);
    // Five turns left on the first turn: the notice rides on it, and the
    // re-sent request is that same request, not one with a second notice.
    expect(loopCalls[0]!.lastPrompt).toContain('Only 5 turns remain');
    expect(loopCalls[1]!.lastPrompt).toContain('Only 5 turns remain');
    expect(loopCalls[1]!.userMessages).toBe(loopCalls[0]!.userMessages);
  });

  it('asks again when a turn comes back as prose without a tool call', async () => {
    const model = installFakeLoopModel(
      refusingForcedChoice(({ turn }) => (turn === 2 ? { text: 'I will look around first.' } : [conclude])),
    );
    const { fixtures, steps } = runtime({ agents: { default: { model } } });

    await fixtures.agent.act('do the thing');

    expect(loopCalls).toHaveLength(3);
    expect(loopCalls[2]!.lastPrompt).toContain('Your last reply had no tool call');
    expect(loopCalls[2]!.userMessages).toBe(loopCalls[1]!.userMessages + 1);
    const step = steps.all()[0]!;
    expect(step.status).toBe('passed');
    // The refused request is not a model call; the prose turn is one the step paid for.
    expect(step.metrics?.modelCalls).toBe(2);
  });

  it('fails with STEP_NO_CONCLUSION when prose replies use up the turns', async () => {
    const model = installFakeLoopModel(refusingForcedChoice(() => ({ text: 'Thinking about it.' })));
    const { fixtures } = runtime({ agents: { default: { model, maxModelCalls: 3 } } });

    await expect(fixtures.agent.act('do the thing')).rejects.toMatchObject({ code: 'STEP_NO_CONCLUSION' });
    // One refusal, then three prose turns: the budget, not the loop, ends it.
    expect(loopCalls).toHaveLength(4);
  });

  it('leaves a 400 about anything else to the ordinary error translation', async () => {
    const model = installFakeLoopModel(() => {
      throw Object.assign(new Error('Invalid API key provided'), { statusCode: 400 });
    });
    const { fixtures } = runtime({ agents: { default: { model } } });

    await expect(fixtures.agent.act('do the thing')).rejects.toMatchObject({ code: 'MODEL_PROVIDER_FAILED' });
    expect(loopCalls).toHaveLength(1);
  });
});

/** The warning the AI SDK's Anthropic provider attaches when it sends `auto` in place of a forced choice. */
const DOWNGRADE = {
  type: 'unsupported',
  feature: 'toolChoice',
  details: "toolChoice 'required' is not supported by this model because it rejects forced tool use. Using 'auto' instead.",
} as const;

/** A provider that rewrites every forced choice to `auto` and says so only as a call warning. */
function downgradingForcedChoice(respond: LoopResponder): LoopResponder {
  return (call) => {
    if (call.toolChoice === 'auto') return respond(call);
    const answer = respond(call);
    return Array.isArray(answer) ? { toolCalls: answer, warnings: [DOWNGRADE] } : { ...answer, warnings: [DOWNGRADE] };
  };
}

describe('tool loop downgraded tool choice', () => {
  beforeAll(() => {
    (globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
  });
  afterAll(() => {
    delete (globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS;
  });

  it('continues the step with auto, under the same instructions, once the provider reports a downgrade', async () => {
    const model = installFakeLoopModel(
      downgradingForcedChoice(({ turn }) => (turn === 1 ? [{ toolName: 'peek', input: {} }] : [conclude])),
    );
    const { fixtures, steps } = runtime({ agents: { default: { tools: { peek }, model } } });

    await fixtures.agent.act('look around');

    // The downgraded turn succeeded, so nothing is sent again, and the next
    // request keeps the system prompt its reasoning is bound to.
    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto']);
    expect(loopCalls[0]!.system).toContain('Reply with tool calls only');
    expect(loopCalls[1]!.system).toBe(loopCalls[0]!.system);
    const step = steps.all()[0]!;
    expect(step.status).toBe('passed');
    expect(step.metrics?.modelCalls).toBe(2);
  });

  it('retries with auto when a downgraded turn answers in prose', async () => {
    const model = installFakeLoopModel(
      downgradingForcedChoice(({ turn }) => (turn === 1 ? { text: 'Let me look around first.' } : [conclude])),
    );
    const { fixtures, steps } = runtime({ agents: { default: { model } } });

    await fixtures.agent.act('look around');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto']);
    expect(loopCalls[1]!.prompt).toBe(loopCalls[0]!.prompt);
    expect(loopCalls[1]!.system).toBe(loopCalls[0]!.system);
    const step = steps.all()[0]!;
    expect(step.status).toBe('passed');
    // The prose reply was answered and billed before the SDK threw on it.
    expect(step.metrics?.modelCalls).toBe(2);
  });

  it('starts later steps on the same model in auto', async () => {
    const model = installFakeLoopModel(downgradingForcedChoice(() => [conclude]));
    const { fixtures } = runtime({ agents: { default: { model } } });

    await fixtures.agent.act('first');
    await fixtures.agent.act('second');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto']);
    expect(loopCalls[1]!.system).toBe(loopCalls[0]!.system);
  });

  it('remembers a downgrade only for the providerOptions it came with', async () => {
    const thinking = { anthropic: { thinking: { type: 'enabled', budgetTokens: 2048 } } };
    // The Anthropic provider downgrades a forced choice under manual thinking and says only `toolChoice`.
    const model = installFakeLoopModel(({ toolChoice, providerOptions }) =>
      providerOptions !== undefined && toolChoice !== 'auto' ? { toolCalls: [conclude], warnings: [DOWNGRADE] } : [conclude],
    );
    const { fixtures } = runtime({
      agents: {
        default: { model, providerOptions: thinking },
        lean: { model, maxModelCalls: 1 },
      },
    });

    await fixtures.agent.act('thinking step');
    await fixtures.agent.act('lean step', { agent: 'lean' });
    await fixtures.agent.act('second thinking step');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'tool:complete_step', 'auto']);
  });

  it('remembers a prose reply under a forced choice only for the providerOptions it came with', async () => {
    const thinking = { anthropic: { thinking: { type: 'enabled', budgetTokens: 2048 } } };
    const model = installFakeLoopModel(({ toolChoice, providerOptions }) =>
      providerOptions !== undefined && toolChoice !== 'auto' ? { text: 'Let me look around first.' } : [conclude],
    );
    const { fixtures } = runtime({
      agents: {
        default: { model, providerOptions: thinking },
        lean: { model, maxModelCalls: 1 },
      },
    });

    await fixtures.agent.act('thinking step');
    await fixtures.agent.act('lean step', { agent: 'lean' });
    await fixtures.agent.act('second thinking step');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto', 'tool:complete_step', 'auto']);
  });

  it('ignores warnings about other features', async () => {
    const model = installFakeLoopModel(() => ({
      toolCalls: [conclude],
      warnings: [{ type: 'unsupported', feature: 'temperature' }],
    }));
    const { fixtures } = runtime({ agents: { default: { model } } });

    await fixtures.agent.act('first');
    await fixtures.agent.act('second');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'required']);
  });
});

describe('tool loop warnings the AI SDK logs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The messages the AI SDK's default logger emitted, which prints through `process.emitWarning`. */
  function emittedWarnings(): string[] {
    const emitted: string[] = [];
    vi.spyOn(process, 'emitWarning').mockImplementation((warning: string | Error) => {
      emitted.push(String(warning));
    });
    return emitted;
  }

  it('does not print the forced-choice downgrade the loop handles, and still switches to auto', async () => {
    const emitted = emittedWarnings();
    const model = installFakeLoopModel(
      downgradingForcedChoice(({ turn }) => (turn === 1 ? [{ toolName: 'peek', input: {} }] : [conclude])),
    );
    const { fixtures } = runtime({ agents: { default: { tools: { peek }, model } } });

    await fixtures.agent.act('look around');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'auto']);
    expect(emitted.filter((message) => message.includes('toolChoice'))).toEqual([]);
  });

  it('still prints every other warning', async () => {
    const emitted = emittedWarnings();
    const model = installFakeLoopModel(() => ({
      toolCalls: [conclude],
      warnings: [DOWNGRADE, { type: 'unsupported', feature: 'temperature' }],
    }));
    const { fixtures } = runtime({ agents: { default: { model } } });

    await fixtures.agent.act('look around');

    expect(emitted.some((message) => message.includes('temperature'))).toBe(true);
    expect(emitted.filter((message) => message.includes('toolChoice'))).toEqual([]);
  });
});

describe('tool loop conclusion', () => {
  it('ends the step on the first verdict of a turn that sends two', async () => {
    const model = installFakeLoopModel(() => [
      { toolName: 'complete_step', input: { status: 'failed', summary: 'the total is wrong', errorCode: 'ASSERTION_FAILED' } },
      conclude,
    ]);
    const { fixtures, steps } = runtime({ agents: { default: { model } } });

    await expect(fixtures.agent.act('check the total')).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });

    expect(loopCalls).toHaveLength(1);
    expect(steps.all()[0]!.status).toBe('failed');
  });
});

describe('tool loop forced conclusion answered with another tool', () => {
  it('sends the call back as an error and asks again on the same turn budget', async () => {
    const signed = { google: { thoughtSignature: 'sig-2' } };
    const model = installFakeLoopModel(({ turn }) =>
      turn === 3 ? [conclude] : [{ toolName: 'peek', input: {}, ...(turn === 2 ? { providerMetadata: signed } : {}) }],
    );
    const { fixtures, steps } = runtime({ agents: { default: { tools: { peek }, model, maxModelCalls: 3 } } });

    await fixtures.agent.act('look until told to stop');

    expect(loopCalls.map((call) => call.toolChoice)).toEqual(['required', 'tool:complete_step', 'tool:complete_step']);
    expect(loopCalls[2]!.toolResults).toEqual(['looked', expect.stringContaining('peek did not run')]);
    // The refused call goes back with its provider metadata, as the SDK's own history keeps it.
    expect(loopCalls[2]!.toolCallOptions).toEqual([undefined, signed]);
    const step = steps.all()[0]!;
    expect(step.status).toBe('passed');
    // The wrong-tool reply was answered and billed before the SDK threw on it.
    expect(step.metrics?.modelCalls).toBe(3);
  });

  it('fails with STEP_NO_CONCLUSION when the model never calls complete_step', async () => {
    const model = installFakeLoopModel(() => [{ toolName: 'peek', input: {} }]);
    const { fixtures } = runtime({ agents: { default: { tools: { peek }, model, maxModelCalls: 3 } } });

    await expect(fixtures.agent.act('look forever')).rejects.toMatchObject({ code: 'STEP_NO_CONCLUSION' });
    expect(loopCalls).toHaveLength(3);
  });
});

describe('forcedToolChoiceRefusal', () => {
  it('reads the provider message through a gateway wrapper and a spent retry chain', () => {
    expect(forcedToolChoiceRefusal(REJECTION)).toBe('model');
    expect(forcedToolChoiceRefusal(new Error('wrapped', { cause: REJECTION }))).toBe('model');
    expect(forcedToolChoiceRefusal({ message: 'retries spent', lastError: REJECTION })).toBe('model');
    expect(
      forcedToolChoiceRefusal({ statusCode: 400, message: 'Bad Request', responseBody: '{"error":{"message":"tool_choice is not supported"}}' }),
    ).toBe('options');
  });

  it("reads DeepSeek's refusal in thinking mode, its default", () => {
    expect(
      forcedToolChoiceRefusal({
        statusCode: 400,
        message: 'Bad Request',
        responseBody:
          '{"error":{"message":"Thinking mode does not support this tool_choice (request_id: 73b8c958)","type":"invalid_request_error","param":null,"code":"invalid_request_error"}}',
      }),
    ).toBe('options');
  });

  it("reads Meta Muse Spark's auto-only refusal, as the gateway and OpenCode Console forward it", () => {
    const message =
      'only `"auto"` is supported for `tool_choice`. `"none"`, `"required"`, and named function choices are not currently supported';
    expect(forcedToolChoiceRefusal(Object.assign(new Error(message), { statusCode: 400 }))).toBe('model');
    expect(
      forcedToolChoiceRefusal({ statusCode: 400, message: 'Bad Request', responseBody: JSON.stringify({ error: { message } }) }),
    ).toBe('model');
    expect(
      forcedToolChoiceRefusal(Object.assign(new Error('only auto is supported for tool_choice'), { statusCode: 400 })),
    ).toBe('model');
  });

  it("reads Anthropic's manual-thinking refusal across gateway wrappers and ignores 5xx RetryErrors or unrelated thinking 400s", () => {
    const message = 'Thinking may not be enabled when tool_choice forces tool use.';
    expect(forcedToolChoiceRefusal(Object.assign(new Error(`${message} [gen_1]`), { statusCode: 400 }))).toBe('options');
    expect(forcedToolChoiceRefusal(Object.assign(new Error(message.toLowerCase()), { statusCode: 400 }))).toBe('options');
    expect(
      forcedToolChoiceRefusal({
        name: 'AI_RetryError',
        message: `Failed after 6 attempts. Last error: ${message}`,
        lastError: Object.assign(new Error(message), { statusCode: 502 }),
      }),
    ).toBeUndefined();
    expect(
      forcedToolChoiceRefusal(
        Object.assign(new Error('thinking.budget_tokens: Input should be greater than or equal to 1024'), {
          statusCode: 400,
        }),
      ),
    ).toBeUndefined();
  });

  it('ignores server failures and unrelated messages that mention tools', () => {
    expect(forcedToolChoiceRefusal(Object.assign(new Error('tool_choice is not supported'), { statusCode: 502 }))).toBeUndefined();
    expect(forcedToolChoiceRefusal(new Error('tool_choice must name a defined tool'))).toBeUndefined();
    expect(forcedToolChoiceRefusal(new Error('Rate limit reached'))).toBeUndefined();
    expect(forcedToolChoiceRefusal(undefined)).toBeUndefined();
  });
});

describe('isForcedToolCallSkipped', () => {
  const violation = (finishReason: string) =>
    Object.assign(new Error('Model response did not contain a tool call even though tool choice was required.'), {
      name: 'AI_ToolChoiceViolationError',
      finishReason,
      content: [{ type: 'text', text: 'Let me look first.' }],
    });

  it('matches a finished prose reply by the SDK error name', () => {
    expect(isForcedToolCallSkipped(violation('stop'))).toBe(true);
  });

  it('ignores a reply cut off or filtered, and anything not named as the violation', () => {
    expect(isForcedToolCallSkipped(violation('length'))).toBe(false);
    expect(isForcedToolCallSkipped(violation('content-filter'))).toBe(false);
    expect(isForcedToolCallSkipped(Object.assign(new Error('x'), { finishReason: 'stop' }))).toBe(false);
    expect(isForcedToolCallSkipped(undefined)).toBe(false);
  });
});

describe('rememberAutoToolChoice', () => {
  it('skips providerOptions with no JSON form, which an executor can pass, instead of throwing', () => {
    const model = {};
    const traced = { tracing: { requestId: 10n } };

    expect(() => rememberAutoToolChoice(model, traced, 'options')).not.toThrow();
    expect(prefersAutoToolChoice(model, traced)).toBe(false);

    rememberAutoToolChoice(model, traced, 'model');
    expect(prefersAutoToolChoice(model, traced)).toBe(true);
  });
});
