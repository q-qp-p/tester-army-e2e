import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createToolLoopExecutor } from '@e2e-dev/core/lib/agent/tool-loop';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { installFakeLoopModel, loopCalls, nodeIdFor } from '../helpers/fake-loop-model.ts';
import { cacheConfig, readEntries } from '../helpers/trace-cache.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';

function counterSuite(count: number): string {
  return `import { test, expect } from 'e2e';

test('increments the counter', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('tap Increment once');
  await expect(screen.getByRole('status')).toHaveText('${String(count)}');
});
`;
}

const COUNTER_SUITE = counterSuite(1);

const DEAD_END_SUITE = `import { test } from 'e2e';

test('taps the dead end button', async ({ screen, agent }) => {
  await screen.navigate('/delayed');
  await agent.act('tap the dead end button');
});
`;

const CONTINUE_SUITE = `import { test, expect } from 'e2e';

test('taps through to the second view', async ({ agent, screen }) => {
  await screen.navigate('/delayed');
  await agent.act('tap the dead end button, then tap Continue');
  await expect(screen.getByRole('heading', { name: 'Second view' })).toBeVisible();
});
`;

const PASSED = { status: 'passed', summary: 'tapped it' } as const;

const TOOL_SUITE = `import { test } from 'e2e';

test('runs the check', async ({ app, agent }) => {
  await app.open();
  await agent.act('run the check');
});
`;

function checkExecutor(check: ToolSet[string]) {
  return createToolLoopExecutor({ name: 'check-only', buildPrompt: (ctx) => ctx.step.instruction, tools: () => ({ check }) });
}

async function* outputs(values: readonly string[], error?: Error): AsyncGenerator<string> {
  for (const value of values) yield value;
  if (error !== undefined) throw error;
}

describe('a verdict sent in the same turn as the last action', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('runs the action first and ends the step in one model call', async () => {
    const model = installFakeLoopModel((call) => {
      if (call.turn > 1) throw new Error(`unexpected turn ${String(call.turn)}: ${call.lastToolResult}`);
      return [
        { toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Increment"/) } },
        { toolName: 'complete_step', input: PASSED },
      ];
    });
    const { outcome, project } = await runProject(
      { 'tests/counter.e2e.ts': COUNTER_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'off', agents: { default: { model } } } },
    );
    try {
      const result = resultByTitle(outcome, 'increments the counter');
      expect(result.attempts.at(-1)!.error?.message ?? '').toBe('');
      expect(result.status).toBe('passed');
      const step = result.attempts.at(-1)!.steps.find((candidate) => candidate.api === 'agent.act')!;
      expect(step.status).toBe('passed');
      expect(step.metrics!.actionSteps).toBe(1);
      expect(step.metrics!.modelCalls).toBe(1);
      expect(loopCalls).toHaveLength(1);
      expect(loopCalls[0]!.system).toContain('send that action and then complete_step with status "passed" in one reply');
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('rejects a wrong result and records a corrected node check without repeating the tap', async () => {
    let node = '';
    const model = installFakeLoopModel((call) => {
      if (call.turn === 1) return [{ toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Increment"/) } }];
      if (call.turn === 2) node = nodeIdFor(call.lastToolResult, /status/);
      const expected = call.turn === 2 ? '2' : '1';
      return [{ toolName: 'complete_step', input: { ...PASSED, verify: [{ node, check: 'exact', expected }] } }];
    });
    const { outcome, project } = await runProject(
      { 'tests/counter.e2e.ts': COUNTER_SUITE },
      { appUrl: app.url, config: cacheConfig(model) },
    );
    try {
      const result = resultByTitle(outcome, 'increments the counter');
      expect(result.attempts.at(-1)!.error?.message ?? '').toBe('');
      expect(loopCalls[2]?.lastToolResult).toContain('Rejected: check 1 (exact) failed');
      expect(loopCalls[2]?.toolNames).toEqual(['complete_step', 'observe', 'screenshot']);
      expect(loopCalls).toHaveLength(3);
      const [recording] = await readEntries(project);
      expect(recording?.entry.payload.actions).toHaveLength(1);
      expect(recording?.entry.payload.verify).toMatchObject([{ check: 'exact', expected: '1' }]);
      expect(recording?.entry.payload.verify[0]).not.toHaveProperty('node');
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('does not cache a guessed result even when the guess happens to match', async () => {
    const model = installFakeLoopModel((call) => [
      { toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Increment"/) } },
      { toolName: 'complete_step', input: { ...PASSED, verify: [{ role: 'status', check: 'exact', expected: '1' }] } },
    ]);
    const { outcome, project } = await runProject(
      { 'tests/counter.e2e.ts': COUNTER_SUITE },
      { appUrl: app.url, config: cacheConfig(model) },
    );
    try {
      expect(resultByTitle(outcome, 'increments the counter').status).toBe('passed');
      expect(loopCalls).toHaveLength(1);
      expect(await readEntries(project)).toEqual([]);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('is refused when the action had no visible effect, and the model concludes again', async () => {
    const model = installFakeLoopModel((call) => {
      if (call.turn === 1) {
        return [
          { toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Dead end"/) } },
          { toolName: 'complete_step', input: PASSED },
        ];
      }
      return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'the dead end button did nothing', errorCode: 'ACTION_FAILED' } }];
    });
    const { outcome, project } = await runProject(
      { 'tests/dead-end.e2e.ts': DEAD_END_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'off', agents: { default: { model } } } },
    );
    try {
      const result = resultByTitle(outcome, 'taps the dead end button');
      expect(result.status).toBe('failed');
      expect(result.attempts.at(-1)!.error?.message).toContain('the dead end button did nothing');
      const [tap, verdict] = loopCalls[1]!.toolResults;
      expect(tap).toContain('No listed node changed within the wait after this action');
      expect(verdict).toContain('Rejected: tap had no visible effect in this turn');
      const step = result.attempts.at(-1)!.steps.find((candidate) => candidate.api === 'agent.act')!;
      expect(step.metrics!.modelCalls).toBe(2);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('is taken when only an earlier action of the turn changed nothing', async () => {
    const model = installFakeLoopModel((call) => {
      if (call.turn > 1) throw new Error(`unexpected turn ${String(call.turn)}: ${call.lastToolResult}`);
      return [
        { toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Dead end"/) } },
        { toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Continue"/) } },
        { toolName: 'complete_step', input: PASSED },
      ];
    });
    const { outcome, project } = await runProject(
      { 'tests/continue.e2e.ts': CONTINUE_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'off', agents: { default: { model } } } },
    );
    try {
      const result = resultByTitle(outcome, 'taps through to the second view');
      expect(result.attempts.at(-1)!.error?.message ?? '').toBe('');
      expect(result.status).toBe('passed');
      const step = result.attempts.at(-1)!.steps.find((candidate) => candidate.api === 'agent.act')!;
      expect(step.metrics!.actionSteps).toBe(2);
      expect(step.metrics!.modelCalls).toBe(1);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('is refused when the action failed', async () => {
    const model = installFakeLoopModel((call) => {
      if (call.turn === 1) {
        return [
          { toolName: 'tap', input: { target: 'n99999' } },
          { toolName: 'complete_step', input: PASSED },
        ];
      }
      return [
        { toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Increment"/) } },
        { toolName: 'complete_step', input: PASSED },
      ];
    });
    const { outcome, project } = await runProject(
      { 'tests/counter.e2e.ts': COUNTER_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'off', agents: { default: { model } } } },
    );
    try {
      const result = resultByTitle(outcome, 'increments the counter');
      expect(result.attempts.at(-1)!.error?.message ?? '').toBe('');
      expect(result.status).toBe('passed');
      const [tap, verdict] = loopCalls[1]!.toolResults;
      expect(tap).toMatch(/^tap #?n99999 failed: /);
      expect(verdict).toContain('Rejected: tap failed in this turn');
      const step = result.attempts.at(-1)!.steps.find((candidate) => candidate.api === 'agent.act')!;
      expect(step.metrics!.modelCalls).toBe(2);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('is refused when the SDK turned the action away before it ran', async () => {
    const model = installFakeLoopModel((call) => {
      if (call.turn === 1) {
        return [
          { toolName: 'tap', input: { target: 42 } },
          { toolName: 'complete_step', input: PASSED },
        ];
      }
      return [
        { toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Increment"/) } },
        { toolName: 'complete_step', input: PASSED },
      ];
    });
    const { outcome, project } = await runProject(
      { 'tests/counter.e2e.ts': COUNTER_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'off', agents: { default: { model } } } },
    );
    try {
      const result = resultByTitle(outcome, 'increments the counter');
      expect(result.attempts.at(-1)!.error?.message ?? '').toBe('');
      expect(result.status).toBe('passed');
      expect(loopCalls[1]!.toolResults.at(-1)).toContain('Rejected: tap did not run in this turn');
      const step = result.attempts.at(-1)!.steps.find((candidate) => candidate.api === 'agent.act')!;
      expect(step.metrics!.actionSteps).toBe(1);
      expect(step.metrics!.modelCalls).toBe(2);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('runs nothing the model sent after it', async () => {
    const model = installFakeLoopModel((call) => {
      if (call.turn > 1) throw new Error(`unexpected turn ${String(call.turn)}: ${call.lastToolResult}`);
      return [
        { toolName: 'complete_step', input: PASSED },
        { toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Increment"/) } },
      ];
    });
    const { outcome, project } = await runProject(
      { 'tests/counter.e2e.ts': counterSuite(0) },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'off', agents: { default: { model } } } },
    );
    try {
      const result = resultByTitle(outcome, 'increments the counter');
      expect(result.attempts.at(-1)!.error?.message ?? '').toBe('');
      expect(result.status).toBe('passed');
      const step = result.attempts.at(-1)!.steps.find((candidate) => candidate.api === 'agent.act')!;
      expect(step.metrics!.actionSteps).toBe(0);
      expect(step.metrics!.modelCalls).toBe(1);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  it('answers a call sent after it without that tool\'s own renderer', async () => {
    let ran = 0;
    const model = installFakeLoopModel((call) => {
      if (call.turn > 1) throw new Error(`unexpected turn ${String(call.turn)}: ${call.lastToolResult}`);
      return [{ toolName: 'complete_step', input: PASSED }, { toolName: 'check', input: {} }];
    });
    const executor = checkExecutor(tool({
      description: 'Run the check',
      inputSchema: z.object({}),
      execute: () => {
        ran += 1;
        return { rows: ['a', 'b'] };
      },
      toModelOutput: ({ output }) => ({ type: 'text', value: `${String(output.rows.length)} rows` }),
    }));
    const { outcome, project } = await runProject(
      { 'tests/check.e2e.ts': TOOL_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'off', agents: { default: { model, executor } } } },
    );
    try {
      const result = resultByTitle(outcome, 'runs the check');
      expect(result.attempts.at(-1)!.error?.message ?? '').toBe('');
      expect(result.status).toBe('passed');
      expect(ran).toBe(0);
    } finally {
      project.cleanup();
    }
  }, 120_000);

  describe('after a project tool that is not a promise', () => {
    const verdictAfterCheck = () =>
      installFakeLoopModel((call) => {
        if (call.turn === 1) return [{ toolName: 'check', input: {} }, { toolName: 'complete_step', input: PASSED }];
        return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'the check failed', errorCode: 'ACTION_FAILED' } }];
      });

    it.each([
      ['a failure it returns at once', () => 'Tool "check" failed: no rows'],
      ['an iterable that throws', () => outputs(['checking'], new Error('no rows'))],
      ['an iterable whose last output is a failure', () => outputs(['checking', 'Tool "check" failed: no rows'])],
    ])('refuses the verdict after %s', async (_, execute) => {
      const model = verdictAfterCheck();
      const executor = checkExecutor(tool({ description: 'Run the check', inputSchema: z.object({}), execute }));
      const { outcome, project } = await runProject(
        { 'tests/check.e2e.ts': TOOL_SUITE },
        { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'off', agents: { default: { model, executor } } } },
      );
      try {
        const result = resultByTitle(outcome, 'runs the check');
        expect(result.status).toBe('failed');
        expect(result.attempts.at(-1)!.error?.message).toContain('the check failed');
        expect(loopCalls[1]!.toolResults.at(-1)).toContain('Rejected: check failed in this turn');
      } finally {
        project.cleanup();
      }
    }, 120_000);

    it.each([
      ['an iterable that ends well', tool({
        description: 'Run the check',
        inputSchema: z.object({}),
        execute: () => outputs(['checking', 'all rows present']),
      })],
      ['an image result with no text', tool({
        description: 'Check the screenshot',
        inputSchema: z.object({}),
        execute: () => ({ text: undefined, pixels: { data: new Uint8Array([0]) } }),
        toModelOutput: () => ({ type: 'text', value: '1 image' }),
      })],
    ] as const)('takes the verdict after %s without another model call', async (_, check) => {
      const model = installFakeLoopModel((call) => {
        if (call.turn > 1) throw new Error(`unexpected turn ${String(call.turn)}: ${call.lastToolResult}`);
        return [{ toolName: 'check', input: {} }, { toolName: 'complete_step', input: PASSED }];
      });
      const executor = checkExecutor(check);
      const { outcome, project } = await runProject(
        { 'tests/check.e2e.ts': TOOL_SUITE },
        { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'off', agents: { default: { model, executor } } } },
      );
      try {
        const result = resultByTitle(outcome, 'runs the check');
        expect(result.attempts.at(-1)!.error?.message ?? '').toBe('');
        expect(result.status).toBe('passed');
        expect(loopCalls).toHaveLength(1);
      } finally {
        project.cleanup();
      }
    }, 120_000);
  });
});
