import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createToolLoopExecutor } from '@e2e-dev/core/lib/agent/tool-loop';
import { createProjectTools } from '@e2e-dev/core/lib/agent/default-agent';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { snapshot, TINY_PIXELS } from '../helpers/snapshot.ts';
import { startWith } from '../helpers/fake-engine.ts';

runAgentStepsOnFakeTime();

const engine = () => defineEngine({ name: 'fake', version: '1', platform: 'custom', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }) });

const bigScreen = () =>
  defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    appIdentity: () => 'fake',
    start: startWith({ observe: async () =>
      snapshot(Array.from({ length: 600 }, (_, i) => ({ ref: { id: `n${String(i)}`, revision: '' }, role: 'text', name: `row ${String(i)} ${'x'.repeat(40)}` }))) }),
  });

const changingBigScreen = (variant: () => number) =>
  defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    appIdentity: () => 'fake',
    start: startWith({ observe: async (options) =>
      snapshot(
        Array.from({ length: 600 }, (_, i) => ({
          ref: { id: `n${String(i)}`, revision: '' },
          role: 'text',
          name: `v${String(variant())} row ${String(i)} ${'x'.repeat(40)}`,
        })),
        options?.pixels === true
          ? { pixels: TINY_PIXELS }
          : {},
      ) }),
  });

const OVERFLOW = 'prompt is too long: 300000 tokens > 200000 maximum';

const peek = defineTool({ inputSchema: z.object({}), execute: async () => 'looked' }, { mutates: false });

describe('tool loop context overflow', () => {
  it.each(['act', 'assert'] as const)('shrinks overflow history for a %s loop unless inconclusiveOnOverflow is set', async kind => {
    const model = installFakeLoopModel(({ turn }) => {
      if (turn === 1) return [{ toolName: 'peek', input: {} }];
      if (turn === 2) throw new Error(OVERFLOW);
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read the rows' } }];
    });
    const executor = kind === 'assert' ? createToolLoopExecutor({ name: 'custom-loop', tools: context => createProjectTools(context, { peek }), buildPrompt: async context => (await context.observe()).text }) : undefined;
    const { fixtures, steps } = await attemptFixtures(bigScreen(), { config: { agents: { default: executor === undefined ? { tools: { peek }, model } : { executor, model } } } });

    await fixtures.agent[kind]('read the big output');

    expect(loopCalls).toHaveLength(3);
    expect(loopCalls[1]!.prompt.length).toBeGreaterThan(16_384);
    expect(loopCalls[2]!.prompt.length).toBeLessThan(16_384 + 200);
    expect(loopCalls[2]!.prompt).toContain("more characters cut: the request exceeded the model's context window");
    expect(loopCalls[2]!.lastToolResult).toBe(loopCalls[1]!.lastToolResult);
    const step = steps.all()[0]!;
    expect(step.status).toBe('passed');
    expect(step.metrics?.modelCalls).toBe(2);
  });

  it('sends the wind-down notice once when the turn that carried it is shrunk and sent again', async () => {
    const model = installFakeLoopModel(({ turn }) => {
      if (turn === 1) throw new Error(OVERFLOW);
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read the rows' } }];
    });
    const { fixtures } = await attemptFixtures(bigScreen(), { config: { agents: { default: { model, maxModelCalls: 5 } } } });

    await fixtures.agent.act('read the big output');

    expect(loopCalls).toHaveLength(2);
    expect(loopCalls[0]!.lastPrompt).toContain('Only 5 turns remain');
    expect(loopCalls[1]!.lastPrompt).toContain('Only 5 turns remain');
    expect(loopCalls[1]!.userMessages).toBe(loopCalls[0]!.userMessages);
  });

  it('shrinks a pixel-mode history, where every screen rides a result with its screenshot, and retries', async () => {
    let variant = 0;
    const model = installFakeLoopModel(({ turn }) => {
      variant = turn;
      if (turn <= 2) return [{ toolName: 'screenshot', input: {} }];
      if (turn === 3) throw new Error(OVERFLOW);
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read the rows' } }];
    });
    const { fixtures, steps } = await attemptFixtures(changingBigScreen(() => variant), { config: { agents: { default: { model } } } });

    await fixtures.agent.act('read the big output');

    expect(loopCalls).toHaveLength(4);
    expect(loopCalls[2]!.prompt).toContain('[earlier screen elided');
    expect(loopCalls[2]!.toolResults[0]).toContain('[earlier screen elided');
    expect(loopCalls[2]!.toolResults[0]).toContain('"type":"file"');
    expect(loopCalls[3]!.lastToolResult).toContain("more characters cut: the request exceeded the model's context window");
    expect(loopCalls[3]!.lastToolResult).toContain('"type":"file"');
    const step = steps.all()[0]!;
    expect(step.status).toBe('passed');
    expect(step.metrics?.modelCalls).toBe(3);
  });

  it('reports CONTEXT_OVERFLOW when the shrunk request is refused again', async () => {
    const model = installFakeLoopModel(({ turn }) => {
      if (turn === 1) return [{ toolName: 'peek', input: {} }];
      throw new Error(OVERFLOW);
    });
    const { fixtures } = await attemptFixtures(bigScreen(), { config: { agents: { default: { tools: { peek }, model } } } });

    await expect(fixtures.agent.act('read the big output')).rejects.toMatchObject({
      code: 'CONTEXT_OVERFLOW',
      message: expect.stringContaining('again after the history was shrunk once'),
    });
    expect(loopCalls).toHaveLength(3);
  });

  it('does not resend a request that shrinking would not change', async () => {
    const model = installFakeLoopModel(() => {
      throw new Error(OVERFLOW);
    });
    const { fixtures } = await attemptFixtures(engine(), { config: { agents: { default: { model } } } });

    await expect(fixtures.agent.act('do the thing')).rejects.toMatchObject({
      code: 'CONTEXT_OVERFLOW',
      message: expect.stringContaining('had nothing left to shrink'),
    });
    expect(loopCalls).toHaveLength(1);
  });

  it('leaves other provider failures to the ordinary error translation', async () => {
    const model = installFakeLoopModel(({ turn }) => {
      if (turn === 1) return [{ toolName: 'peek', input: {} }];
      throw new Error('Rate limit reached for requests');
    });
    const { fixtures } = await attemptFixtures(engine(), { config: { agents: { default: { tools: { peek }, model } } } });

    await expect(fixtures.agent.act('read the big output')).rejects.toMatchObject({ code: 'MODEL_PROVIDER_FAILED' });
    expect(loopCalls).toHaveLength(2);
  });
});

it('fails an overflow as inconclusive without shrinking the history when inconclusiveOnOverflow is set', async () => {
  const model = installFakeLoopModel(() => { throw new Error(OVERFLOW); });
  const executor = createToolLoopExecutor({
    name: 'evidence-keeping-loop',
    inconclusiveOnOverflow: true,
    tools: () => ({}),
    buildPrompt: async context => (await context.observe()).text,
  });
  const { fixtures } = await attemptFixtures(bigScreen(), { config: { agents: { default: { model, executor } } } });
  await expect(fixtures.agent.assert('inspect the evidence')).rejects.toMatchObject({ code: 'ASSERTION_INCONCLUSIVE' });
  expect(loopCalls).toHaveLength(1);
});

describe('act observation budget', () => {
  async function openingScreenBytes(instruction: string, params?: Record<string, string>): Promise<number> {
    const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read the rows' } }]);
    const { fixtures, steps } = await attemptFixtures(bigScreen(), { config: { agents: { default: { model, maxInputTokens: 20_000 } } } });
    await fixtures.agent.act(instruction, params === undefined ? {} : { params });
    return steps.all()[0]!.metrics!.observationBytes;
  }

  it('cuts the screen by the step params every turn resends, as it does by the instruction', async () => {
    const filler = 'y'.repeat(6_000);
    const plain = await openingScreenBytes('read the rows');
    const longInstruction = await openingScreenBytes(`read the rows ${filler}`);
    const longParams = await openingScreenBytes('read the rows', { note: filler });

    expect(longInstruction).toBeLessThan(plain - 5_000);
    expect(Math.abs(longParams - longInstruction)).toBeLessThan(100);
  });
});
