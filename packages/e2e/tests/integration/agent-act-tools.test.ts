/** Tools passed to one `agent.act` call reach that call's model, and no other. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { createGrammarTools } from '@e2e-dev/core/lib/agent/primitives';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { createToolLoopExecutor } from '@e2e-dev/core/lib/agent/tool-loop';
import { installFakeLoopModel, loopCalls, nodeIdFor } from '../helpers/fake-loop-model.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { createProject, resultByTitle, runExisting, runProject } from '../helpers/run-project.ts';

const TOOLS_SOURCE = `
  import { defineTool } from 'e2e/agent';
  import { z } from 'zod';
  const text = (value: string) => defineTool({ inputSchema: z.object({}), execute: async () => value }, { mutates: false });
`;

describe('agent.act tools', () => {
  let app: FixtureApp;
  beforeAll(async () => { app = await startFixtureApp(); });
  afterAll(async () => { await app.close(); });

  it('offers a tool to its own call, over a configured one of the same name', async () => {
    const model = installFakeLoopModel(({ prompt, lastToolResult }) => lastToolResult === '' && !prompt.includes('test step: finish')
      ? [{ toolName: 'lookup', input: {} }]
      : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }]);
    const configured = defineTool({ inputSchema: z.object({}), execute: async () => 'from config' }, { mutates: false });
    const { project, outcome } = await runProject({ 'tests/tools.e2e.ts': `
      import { test } from 'e2e';
      ${TOOLS_SOURCE}
      test('passes tools per call', async ({ app, agent }) => {
        await app.open();
        await agent.act('find the order', { tools: { lookup: text('from the call'), skipped: undefined } });
        await agent.act('seed the order', { tools: { seed: text('seeded') } });
        await agent.act('finish');
      });
    ` }, { appUrl: app.url, config: { cache: 'off', agents: { default: { model, tools: { lookup: configured } } } } });
    try {
      expect(outcome.exitCode).toBe(0);
      const byStep = (instruction: string) => loopCalls.filter((call) => call.prompt.includes(`test step: ${instruction}`));
      expect(byStep('find the order').at(-1)?.lastToolResult).toContain('from the call');
      expect(byStep('seed the order').at(-1)?.lastToolResult).toContain('from config');
      expect(byStep('seed the order')[0]?.toolNames).toContain('seed');
      const last = byStep('finish')[0]?.toolNames;
      expect(last).toContain('lookup');
      expect(last).not.toContain('seed');
      expect(last).not.toContain('skipped');
    } finally { project.cleanup(); }
  });

  // Structured results, read as the model reads them: a value spelled by toJSON, and an id that is a key.
  it.each([
    ['a value', '({ issued: { toJSON: () => ticket } })'],
    ['a key', "({ [ticket]: 'open' })"],
    ['an error', "{ throw new Error('quota reached after ' + ticket); }"],
  ])('never replays %s a tool returned: the next run types its own', async (_shape, result) => {
    const model = installFakeLoopModel(({ prompt, toolResults }) => {
      const ticket = /TICKET-[A-Z0-9]+/u.exec(toolResults.join(' '))?.[0];
      if (ticket === undefined) return [{ toolName: 'next_ticket', input: {} }];
      if (toolResults.length === 1) return [{ toolName: 'type', input: { target: nodeIdFor(prompt, /textbox "Focus target"/), value: ticket } }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'typed the ticket' } }];
    });
    const project = createProject({ 'tests/ticket.e2e.ts': `
      import { test, expect } from 'e2e';
      ${TOOLS_SOURCE}
      test('types the ticket a tool issued', async ({ app, agent, screen }) => {
        await app.open();
        // Digits always: a key is noted only when it has one.
        const ticket = 'TICKET-' + String(Date.now());
        await agent.act('type the next ticket into the focus target field', {
          tools: { next_ticket: defineTool({ inputSchema: z.object({}), execute: async () => ${result} }, { mutates: false }) },
        });
        await expect(screen.getByLabel('Focus target')).toHaveValue(ticket);
      });
    ` });
    const options = { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'read-write' as const, agents: { default: { model } } } };
    try {
      expect((await runExisting(project, options)).exitCode).toBe(0);
      const second = await runExisting(project, options);
      expect(second.exitCode).toBe(0);
      const step = resultByTitle(second, 'types the ticket a tool issued').attempts.at(-1)!.steps.find((entry) => entry.api === 'agent.act')!;
      expect(step.cache).toMatchObject({ mode: 'missed', reason: 'gap', derived: 'tool-output' });
    } finally { project.cleanup(); }
  }, 120_000);

  it.each([
    ['a value', (ticket: string): string => ticket],
    ['an error', (ticket: string): string => { throw new Error(`quota reached after ${ticket}`); }],
    ['a rejection', (ticket: string): Promise<string> => Promise.reject(new Error(`quota reached after ${ticket}`))],
    ['a streamed value', async function* (ticket: string): AsyncGenerator<string> { yield 'issuing'; yield ticket; }],
    ['a converted value', (ticket: string): { readonly held: string } => ({ held: ticket.replace('TICKET-', '') })],
  ])('never replays %s from a tool an executor added to its own loop', async (_shape, answer) => {
    let issued = 0;
    const executor = createToolLoopExecutor({
      name: 'with-tickets',
      system: 'Type the next ticket.',
      buildPrompt: (ctx) => ctx.step.instruction,
      tools: (ctx, { guard }) => ({
        ...createGrammarTools(ctx, { guard }),
        next_ticket: { description: 'Issues a ticket.', inputSchema: z.object({}), execute: () => answer(`TICKET-${String(Date.now())}${String((issued += 1))}`),
          toModelOutput: ({ output }: { output: unknown }) => ({ type: 'text' as const, value: typeof output === 'object' && output !== null && 'held' in output ? `TICKET-${String(output.held)}` : String(output) }),
        },
      }),
    });
    const model = installFakeLoopModel(({ toolResults, lastToolResult }) => {
      const ticket = /TICKET-\d+/u.exec(toolResults.join(' '))?.[0];
      if (ticket === undefined) return [{ toolName: 'next_ticket', input: {} }];
      if (toolResults.length === 1) return [{ toolName: 'observe', input: {} }];
      if (toolResults.length === 2) return [{ toolName: 'type', input: { target: nodeIdFor(lastToolResult, /textbox "Focus target"/), value: ticket } }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'typed the ticket' } }];
    });
    const project = createProject({ 'tests/raw.e2e.ts': `
      import { test, expect } from 'e2e';
      test('types the ticket a loop tool issued', async ({ app, agent, screen }) => {
        await app.open();
        await agent.act('type the next ticket into the focus target field');
        await expect(screen.getByLabel('Focus target')).toHaveValue(/^TICKET-\\d+$/);
      });
    ` });
    const options = { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'read-write' as const, agents: { default: { executor, model } } } };
    try {
      expect((await runExisting(project, options)).exitCode).toBe(0);
      const second = await runExisting(project, options);
      expect(second.exitCode).toBe(0);
      expect(issued).toBe(2);
      const step = resultByTitle(second, 'types the ticket a loop tool issued').attempts.at(-1)!.steps.find((entry) => entry.api === 'agent.act')!;
      expect(step.cache).toMatchObject({ mode: 'missed', reason: 'gap', derived: 'tool-output' });
    } finally { project.cleanup(); }
  }, 120_000);

  // The loop and budgets.runTool both note a project tool's result: counted once, 600 values stay under the cap.
  it('still replays a composed value after a tool returned a large result', async () => {
    const model = installFakeLoopModel(({ prompt, toolResults }) => {
      if (toolResults.length === 0) return [{ toolName: 'list_rows', input: {} }];
      if (toolResults.length === 1) return [{ toolName: 'type', input: { target: nodeIdFor(prompt, /textbox "Focus target"/), value: 'Jane Merchant' } }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'typed a name' } }];
    });
    const project = createProject({ 'tests/rows.e2e.ts': `
      import { test, expect } from 'e2e';
      import { defineTool } from 'e2e/agent';
      import { z } from 'zod';
      test('types a made-up name', async ({ app, agent, screen }) => {
        await app.open();
        await agent.act('type a plausible name into the focus target field', {
          tools: { list_rows: defineTool({ inputSchema: z.object({}), execute: async () => Array.from({ length: 600 }, (_, i) => 'row-' + String(i)) }, { mutates: false }) },
        });
        await expect(screen.getByLabel('Focus target')).toHaveValue('Jane Merchant');
      });
    ` });
    const options = { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', cache: 'read-write' as const, agents: { default: { model } } } };
    try {
      expect((await runExisting(project, options)).exitCode).toBe(0);
      const second = await runExisting(project, options);
      expect(second.exitCode).toBe(0);
      const step = resultByTitle(second, 'types a made-up name').attempts.at(-1)!.steps.find((entry) => entry.api === 'agent.act')!;
      expect(step.cache?.mode).not.toBe('missed');
      expect(step.cache).not.toHaveProperty('derived');
    } finally { project.cleanup(); }
  }, 120_000);

  it('hands the tools to a custom executor that declares tools: true', async () => {
    const taking: StepExecutor = {
      name: 'takes-tools',
      tools: true,
      runStep: async (ctx) => ({ status: 'passed', summary: `got ${Object.keys(ctx.step.tools ?? {}).join(',')}` }),
    };
    const { project, outcome } = await runProject({ 'tests/taking.e2e.ts': `
      import { test, expect } from 'e2e';
      ${TOOLS_SOURCE}
      test('custom executor takes tools', async ({ agent }) => {
        const result = await agent.act('go', { tools: { lookup: text('x'), skipped: undefined } });
        expect(result.summary).toBe('got lookup');
      });
    ` }, { appUrl: app.url, config: { cache: 'off', agents: { default: { executor: taking } } } });
    try {
      expect(resultByTitle(outcome, 'custom executor takes tools').attempts[0]?.error).toBeUndefined();
      expect(outcome.exitCode).toBe(0);
    } finally { project.cleanup(); }
  });

  it('refuses a tool defineTool did not make, and an executor that takes none', async () => {
    const own: StepExecutor = { name: 'own-tools', runStep: async () => ({ status: 'passed', summary: 'done' }) };
    const { project, outcome } = await runProject({ 'tests/refused.e2e.ts': `
      import { test } from 'e2e';
      ${TOOLS_SOURCE}
      test('bare tool', async ({ agent }) => {
        await agent.act('go', { tools: { bare: { execute: async () => 'x' } as never } });
      });
      test('proto name', async ({ agent }) => {
        await agent.act('go', { tools: { ['__proto__']: text('x') } });
      });
      test('reserved name', async ({ agent }) => {
        await agent.act('go', { tools: { tap: text('x') } });
      });
      test('custom executor', async ({ agent }) => {
        await agent.act('go', { agent: 'own', tools: { lookup: text('x') } });
      });
    ` }, { appUrl: app.url, config: { cache: 'off', agents: { default: { model: installFakeLoopModel(() => []) }, own: { executor: own } } } });
    try {
      const error = (title: string) => resultByTitle(outcome, title).attempts[0]?.error;
      expect(error('bare tool')).toMatchObject({
        code: 'INVALID_ARGUMENT',
        message: 'agent.act options.tools.bare was not created with defineTool; undeclared semantics are not trusted',
      });
      expect(error('proto name')).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('__proto__') });
      expect(error('reserved name')).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('options.tools.tap: the tap tool name is reserved') });
      expect(error('custom executor')).toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: 'agent.act tools (options.tools) are not supported with the executor "own-tools": an executor takes them by declaring tools: true',
      });
    } finally { project.cleanup(); }
  });
});
