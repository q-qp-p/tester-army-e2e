import { randomUUID } from 'node:crypto';
import { asSchema, jsonSchema } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { grammarTools } from '@e2e-dev/core/lib/agent/primitives';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { createToolLoopExecutor } from '@e2e-dev/core/lib/agent/tool-loop';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { registerProviderKey, releaseSessionLedger } from '@e2e-dev/core/lib/run/secrecy';
import type { StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { ToolSet } from 'ai';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { createFakeEngine, startWith } from '../helpers/fake-engine.ts';
import { createScriptedInstance, scriptedResult } from '../helpers/scripted-model.ts';
import { snapshot } from '../helpers/snapshot.ts';

runAgentStepsOnFakeTime();

const VALUE = randomUUID();
const MARKER = '<secret:sample>';
const plain = { inputSchema: z.object({ item: z.string() }) };

interface Run {
  readonly outcome: { readonly summary: string } | { readonly code: string | undefined; readonly message: string };
  readonly requests: readonly (readonly Record<string, unknown>[])[];
  readonly serialized: readonly string[];
  readonly ran: readonly (readonly [string, unknown])[];
}

async function act(options: {
  readonly secret: string;
  readonly tools?: Record<string, Record<string, unknown>>;
  readonly perCall?: boolean;
  readonly fullGrammar?: boolean;
  readonly call?: { readonly toolName: string; readonly input: Record<string, unknown> };
  readonly executorTools?: (context: StepExecutorContext) => ToolSet;
  readonly assert?: boolean;
}): Promise<Run> {
  const requests: Record<string, unknown>[][] = [];
  const serialized: string[] = [];
  const ran: [string, unknown][] = [];
  const model = createScriptedInstance('fake-loop', 'tool-definitions', async (sent: { tools?: Record<string, unknown>[] }) => {
    requests.push(sent.tools ?? []);
    serialized.push(JSON.stringify(sent.tools ?? []));
    const next = requests.length === 1 && options.call !== undefined
      ? options.call
      : { toolName: 'complete_step', input: { status: 'passed', summary: 'done' } };
    return scriptedResult([{
      type: 'tool-call', toolCallId: String(requests.length), toolName: next.toolName, input: JSON.stringify(next.input),
    }], 'tool-calls');
  });
  const tools = Object.fromEntries(Object.entries(options.tools ?? {}).map(([name, definition]) => [
    name,
    defineTool({ ...definition, execute: async (input: unknown) => { ran.push([name, input]); return 'ran'; } } as never, { mutates: false }),
  ]));
  const engine = options.fullGrammar === true
    ? createFakeEngine().engine
    : defineEngine({ name: 'fake', version: '1', platform: 'custom', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([]) }) });
  const executorTools = options.executorTools;
  const { fixtures, session } = await attemptFixtures(engine, {
    config: {
      secrets: { sample: options.secret },
      agents: {
        default: executorTools === undefined
          ? { model, ...(options.perCall === true ? {} : { tools }) }
          : { executor: createToolLoopExecutor({ name: 'own-loop', model: model as never, tools: executorTools, buildPrompt: async () => 'Inspect a record' }) },
      },
    },
  });
  try {
    const step: Promise<{ summary?: string } | void> = options.assert === true
      ? fixtures.agent.assert('The record is shown', { explore: true })
      : fixtures.agent.act('Inspect a record', options.perCall === true ? { tools } : undefined);
    const outcome = await step.then(
      (result) => ({ summary: result?.summary ?? 'held' }),
      (error: Error & { code?: string }) => ({ code: error.code, message: error.message }),
    );
    return { outcome, requests, serialized, ran };
  } finally {
    releaseSessionLedger(session);
  }
}

function offered(run: Run, name: string): Record<string, unknown> | undefined {
  return run.requests[0]?.find((tool) => tool['name'] === name);
}

describe('a description the model reads', () => {
  it.each([
    { where: 'the tool description', tools: { inspect: { ...plain, description: `Inspect ${VALUE}` } } },
    { where: 'the description of a tool passed to one call', perCall: true, tools: { inspect: { ...plain, description: `Inspect ${VALUE}` } } },
  ])('is masked in $where, and the tool still runs', async ({ tools, perCall }) => {
    const run = await act({ secret: VALUE, tools, ...(perCall === undefined ? {} : { perCall }), call: { toolName: 'inspect', input: { item: 'public item' } } });

    const sent = JSON.stringify(offered(run, 'inspect'));
    expect(sent).not.toContain(VALUE);
    expect(sent).toContain(MARKER);
    expect(offered(run, 'inspect')).toMatchObject({ inputSchema: { properties: { item: { type: 'string' } }, required: ['item'] } });
    expect(run.outcome).toEqual({ summary: 'done' });
    expect(run.ran).toEqual([['inspect', { item: 'public item' }]]);
  });

  it('is masked in a description the tool gives as a function of the call, and the tool still runs', async () => {
    const run = await act({ secret: VALUE, tools: { inspect: { ...plain, description: () => `Inspect ${VALUE}` } }, call: { toolName: 'inspect', input: { item: 'a' } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(run.serialized[0]).toContain(`"description":"Inspect ${MARKER}"`);
    expect(run.serialized.join('')).not.toContain(VALUE);
    expect(run.ran).toEqual([['inspect', { item: 'a' }]]);
  });

  it('is masked in the grammar\'s own descriptions when a value is one of their words, and the step runs', async () => {
    const run = await act({ secret: 'screen', fullGrammar: true });

    const described = run.requests[0]!.map((tool) => String(tool['description']));
    expect(described.some((text) => text.includes(MARKER))).toBe(true);
    expect(described.filter((text) => /screen/i.test(text))).toEqual([]);
    expect(run.outcome).toEqual({ summary: 'done' });
  });

  it('is masked for a tool an executor built on createToolLoopExecutor offers itself', async () => {
    const run = await act({ secret: VALUE, executorTools: () => ({ inspect: { ...plain, description: `Inspect ${VALUE}`, execute: async () => 'ran' } }) as ToolSet });

    expect(offered(run, 'inspect')).toMatchObject({ description: `Inspect ${MARKER}` });
    expect(run.outcome).toEqual({ summary: 'done' });
  });

  it('is masked on an exploring assertion', async () => {
    const run = await act({ secret: VALUE, assert: true, tools: { inspect: { ...plain, description: `Inspect ${VALUE}` } } });

    expect(offered(run, 'inspect')).toMatchObject({ description: `Inspect ${MARKER}` });
  });

  it('is masked from the first request after its value is registered', async () => {
    const key = `sk-mid-step-${randomUUID()}`;
    const run = await act({
      secret: VALUE,
      executorTools: () => ({
        inspect: { inputSchema: z.object({ item: z.string() }), description: `Use ${key}`, execute: async () => { registerProviderKey('TOOL_DEFINITIONS_TEST_KEY', key); return 'ran'; } },
      }) as ToolSet,
      call: { toolName: 'inspect', input: { item: 'x' } },
    });

    expect(run.requests.map((tools) => tools.find((tool) => tool['name'] === 'inspect')!['description']))
      .toEqual([`Use ${key}`, expect.stringMatching(/^Use <secret:[^>]+>$/)]);
  });
});

describe('the rest of a definition', () => {
  it('goes out as written 100 levels down a nested schema, and the step runs', async () => {
    let schema: Record<string, unknown> = { type: 'string', description: `Like ${VALUE}` };
    for (let level = 0; level < 100; level += 1) schema = { type: 'object', properties: { inner: schema } };

    const run = await act({ secret: VALUE, tools: { inspect: { inputSchema: jsonSchema(schema) } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(offered(run, 'inspect')!['inputSchema']).toEqual(schema);
  });

  it.each([
    { where: 'a field name', definition: { inputSchema: z.object({ item: z.string(), [VALUE]: z.string().optional() }) } },
    { where: 'an allowed value', definition: { inputSchema: z.object({ item: z.string(), size: z.enum([VALUE, 'other']).optional() }) } },
    { where: 'a default value', definition: { inputSchema: z.object({ item: z.string().default(VALUE) }) } },
  ])('goes out as written and the tool runs when the value is $where', async ({ definition }) => {
    const run = await act({ secret: VALUE, tools: { inspect: definition }, call: { toolName: 'inspect', input: { item: 'public item' } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(JSON.stringify(offered(run, 'inspect'))).toContain(VALUE);
    expect(JSON.stringify(offered(run, 'inspect'))).not.toContain(MARKER);
    expect(run.ran).toHaveLength(1);
  });

  it.each([
    { beside: 'a UUID field and the value 000000', secret: '000000', inputSchema: z.object({ item: z.string(), id: z.uuid().optional() }) },
    { beside: 'an integer field and the value 719925', secret: '719925', inputSchema: z.object({ item: z.string(), count: z.number().int().optional() }) },
    { beside: 'the type name string', secret: 'string', inputSchema: z.object({ item: z.string().default('record') }) },
    { beside: 'a field named description and the value description', secret: 'description', inputSchema: z.object({ item: z.string(), description: z.string().optional() }) },
  ])('keeps the schema the SDK wrote for a Zod tool beside $beside', async ({ secret, inputSchema }) => {
    const run = await act({ secret, tools: { inspect: { inputSchema } }, call: { toolName: 'inspect', input: { item: 'public item' } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(offered(run, 'inspect')!['inputSchema']).toEqual(await asSchema(inputSchema).jsonSchema);
    expect(run.ran).toHaveLength(1);
  });

  it('keeps a recursive schema, its generated definition and its reference', async () => {
    const node = z.object({ label: z.string(), get children() { return z.array(node); } });
    const run = await act({ secret: 'schema', tools: { inspect: { inputSchema: z.object({ tree: node }) } }, call: { toolName: 'inspect', input: { tree: { label: 'root', children: [] } } } });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(offered(run, 'inspect')).toMatchObject({ inputSchema: { properties: { tree: { $ref: '#/definitions/__schema0' } }, definitions: { __schema0: { type: 'object' } } } });
    expect(run.ran).toEqual([['inspect', { tree: { label: 'root', children: [] } }]]);
  });

  it.each(['observe', 'status', 'passed', 'type_secret'])('keeps the names and schemas of the whole grammar when the value is "%s"', async (word) => {
    const reference = await act({ secret: VALUE, fullGrammar: true });
    const run = await act({ secret: word, fullGrammar: true });
    const contract = (sent: Run) => sent.requests[0]!.map(({ name, inputSchema }) => [name, stripDescriptions(inputSchema)]);

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(contract(run)).toEqual(contract(reference));
    expect(contract(run).map(([name]) => name)).toEqual(expect.arrayContaining(['observe', 'type_secret', 'complete_step']));
  });

  it('keeps the grammar an executor offers beside its own tools', async () => {
    const run = await act({ secret: 'observe', executorTools: (context) => ({ ...grammarTools(context), inspect: { ...plain, execute: async () => 'ran' } }) as ToolSet });

    expect(run.outcome).toEqual({ summary: 'done' });
    expect(run.requests[0]!.map((tool) => tool['name'])).toEqual(expect.arrayContaining(['observe', 'inspect', 'complete_step']));
  });
});

function stripDescriptions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripDescriptions);
  if (node === null || typeof node !== 'object') return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'description').map(([key, value]) => [key, stripDescriptions(value)]));
}
