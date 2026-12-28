import type { ModelMessage, ToolSet } from 'ai';
import { z } from 'zod';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { aiSdk, loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { isFailedResult, waitingToolNames } from '@e2e-dev/core/lib/agent/loop-guards';
import { GRAMMAR_TOOL_NAMES } from '@e2e-dev/core/lib/agent/action-names';
import { createGrammarTools, createVerdictTool, grammarTools } from '@e2e-dev/core/lib/agent/primitives';
import { createBuiltInAgent, createProjectTools } from '@e2e-dev/core/lib/agent/default-agent';
import { createToolLoopExecutor } from '@e2e-dev/core/lib/agent/tool-loop';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import type { StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { fakeExecutorContext, wholeVocabularyContexts } from '../helpers/fake-executor-context.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';

it('does not repeat a static assertion opening to request pixels it cannot use', async () => {
  const { context } = fakeExecutorContext({ verbs: [], secrets: [] });
  const observe = vi.fn(async () => ({
    revision: '1', text: '#n1 text "Static content"', truncated: false,
    viewport: { width: 800, height: 600 },
  }));
  const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read static content' } }]);
  await expect(createBuiltInAgent().runStep({
    ...context, step: { ...context.step, kind: 'assert', vision: false }, model, observe,
  })).resolves.toMatchObject({ status: 'passed' });
  expect(observe).toHaveBeenCalledExactlyOnceWith({ pixels: false });
});

const ACCEPTED: Readonly<Record<string, Record<string, unknown>>> = {
  observe: {},
  tap: { target: 'n1' },
  double_tap: { target: 'n1' },
  long_press: { target: 'n1' },
  right_click: { target: 'n1' },
  hover: { target: 'n1' },
  type: { target: 'n1', value: 'ada' },
  type_param: { target: 'n1', param: '/title' },
  type_secret: { target: 'n1', name: 'admin' },
  press: { target: 'n1', key: 'Shift+ArrowLeft', times: 8 },
  select: { target: 'n1', value: 'Pro' },
  check: { target: 'n1', checked: false },
  scroll: { direction: 'down', times: 2 },
  scroll_to: { target: 'n1' },
  drag: { target: 'n1', to: 'n2' },
  upload: { target: 'n1', files: ['fixtures/a.txt'] },
  navigate: { url: '/about' },
  back: {},
  resize_viewport: { width: 390, height: 844 },
  switch_tab: { tab: 2 },
  close_tab: { tab: 2 },
  screenshot: {},
  tap_at: { x: 10, y: 20 },
  hover_at: { x: 10, y: 20 },
  drag_at: { x: 10, y: 20, to_x: 30, to_y: 40 },
  swipe_at: { x: 10, y: 20, to_x: 30, to_y: 40 },
  type_at: { x: 10, y: 20, value: 'ada', replace: true },
  press_at: { x: 10, y: 20, key: 'Enter' },
  select_at: { x: 10, y: 20, value: 'Pro' },
  dismiss_keyboard: {},
};

const NO_INPUT = new Set(['observe', 'back', 'dismiss_keyboard', 'screenshot']);

function schemaOf(tools: ToolSet, name: string): z.ZodType {
  const tool = tools[name];
  if (tool?.inputSchema === undefined) throw new Error(`no schema on ${name}`);
  return tool.inputSchema as z.ZodType;
}

function expectClosed(schema: z.ZodType, accepted: Record<string, unknown>, name: string): void {
  expect(schema.safeParse(accepted).success, `${name} accepts ${JSON.stringify(accepted)}`).toBe(true);
  const decorated = schema.safeParse({ ...accepted, force: true, selector: '#x' });
  expect(decorated.success, `${name} refuses undeclared fields`).toBe(false);
  if (decorated.success) return;
  expect(decorated.error.issues.map((issue) => issue.code)).toEqual(['unrecognized_keys']);
  expect(decorated.error.issues[0]!.message).toBe('Unrecognized keys: "force", "selector"');
}

describe('the grammar tools have closed schemas', () => {
  it('offers the whole vocabulary over the full grammar; a tool with fields refuses one it does not declare, and a tool with none drops it', () => {
    const tools = Object.assign({}, ...wholeVocabularyContexts().map((context) => createGrammarTools({
      ...context, step: { ...context.step, inputParams: ['/title'] },
    }))) as ToolSet;
    expect(Object.keys(createGrammarTools(fakeExecutorContext().context))).not.toContain('swipe_at');
    expect(Object.keys(tools).toSorted()).toEqual([...GRAMMAR_TOOL_NAMES].toSorted());
    for (const name of Object.keys(tools)) {
      const schema = schemaOf(tools, name);
      const accepted = ACCEPTED[name]!;
      if (!NO_INPUT.has(name)) {
        expectClosed(schema, accepted, name);
        continue;
      }
      expect(schema.safeParse(accepted).success, `${name} accepts ${JSON.stringify(accepted)}`).toBe(true);
      expect(schema.safeParse({ force: true, selector: '#x' }), `${name} drops undeclared fields`).toEqual({ success: true, data: {} });
    }
  });

  it('keeps screenshot strict once saveScreenshot adds a path field', () => {
    const schema = schemaOf(grammarTools(fakeExecutorContext().context, { saveScreenshot: async (file) => file }), 'screenshot');
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ path: 'screenshots/home.png' }).success).toBe(true);
    const padded = schema.safeParse({ path: 'screenshots/home.png', description: 'check' });
    expect(padded.success).toBe(false);
    if (padded.success) return;
    expect(padded.error.issues.map((issue) => issue.code)).toEqual(['unrecognized_keys']);
  });

  it('scroll_to takes a listed node, a text to reach, or a text with the list to page, never nothing; a device gets the text form alone', () => {
    const full = schemaOf(createGrammarTools(fakeExecutorContext().context), 'scroll_to');
    expect(full.safeParse({ text: 'Row 4322', direction: 'down', target: 'n6' }).success).toBe(true);
    expect(full.safeParse({ text: 'Row 4322' }).success).toBe(true);
    expect(full.safeParse({ text: 'x'.repeat(201) }).success).toBe(false);
    expect(full.safeParse({ text: 'Row 4322', list: 'n6' }).success).toBe(false);
    expectClosed(full, { text: 'Row 4322' }, 'scroll_to');

    const device = createGrammarTools(fakeExecutorContext({ verbs: ['tap', 'scroll', 'scrollUntil'] }).context);
    const byText = schemaOf(device, 'scroll_to');
    expect(byText.safeParse({ text: 'Row 0512' }).success).toBe(true);
    expect(byText.safeParse({ text: 'Row 0512', target: 'n3' }).success).toBe(true);
    expect(byText.safeParse({ target: 'n1' }).success).toBe(false);
    expectClosed(byText, { text: 'Row 0512', direction: 'down' }, 'scroll_to');

    const byNode = schemaOf(createGrammarTools(fakeExecutorContext({ verbs: ['tap', 'scrollTo'] }).context), 'scroll_to');
    expect(byNode.safeParse({ text: 'Row 0512' }).success).toBe(false);
    expectClosed(byNode, { target: 'n1' }, 'scroll_to');
  });

  it('closes the keyboard-only shapes too: type and press without a target, scroll without one', () => {
    const tools = createGrammarTools(fakeExecutorContext({ verbs: ['typeText', 'pressKey', 'scroll'] }).context);
    expect(Object.keys(tools).toSorted()).toEqual(['observe', 'press', 'press_at', 'screenshot', 'scroll', 'type', 'type_at']);
    expectClosed(schemaOf(tools, 'type'), { value: 'ada', replace: true }, 'type');
    expectClosed(schemaOf(tools, 'press'), { key: 'Enter' }, 'press');
    expectClosed(schemaOf(tools, 'scroll'), { direction: 'down' }, 'scroll');
    expect(schemaOf(tools, 'type').safeParse({ target: 'n1', value: 'ada' }).success).toBe(false);
    expect(schemaOf(tools, 'press').safeParse({ target: 'n1', key: 'Enter' }).success).toBe(false);
    const typeJson = z.toJSONSchema(schemaOf(tools, 'type')) as { properties?: Record<string, unknown> };
    const pressJson = z.toJSONSchema(schemaOf(tools, 'press')) as { properties?: Record<string, unknown> };
    expect(typeJson.properties).not.toHaveProperty('target');
    expect(pressJson.properties).not.toHaveProperty('target');
  });

  it('offers resize_viewport only with the resize verb, in whole pixels within the bounds', () => {
    expect(Object.keys(createGrammarTools(fakeExecutorContext({ verbs: ['tap', 'back'] }).context))).not.toContain('resize_viewport');
    const resize = schemaOf(createGrammarTools(fakeExecutorContext({ verbs: ['resize'] }).context), 'resize_viewport');
    expect(resize.safeParse({ width: 1440, height: 900 }).success).toBe(true);
    expect(resize.safeParse({ width: 390.5, height: 844 }).success).toBe(false);
    expect(resize.safeParse({ width: 100, height: 844 }).success).toBe(false);
    expect(resize.safeParse({ width: 390, height: 5000 }).success).toBe(false);
  });

  it.each([
    ['switch_tab', 'switchTab', 'closeTab'],
    ['close_tab', 'closeTab', 'switchTab'],
  ] as const)('offers %s only with the %s verb, by a whole tab number from 1', (name, verb, other) => {
    expect(Object.keys(createGrammarTools(fakeExecutorContext({ verbs: [other] }).context))).not.toContain(name);
    const schema = schemaOf(createGrammarTools(fakeExecutorContext({ verbs: [verb] }).context), name);
    expectClosed(schema, { tab: 2 }, name);
    expect(schema.safeParse({ tab: 0 }).success).toBe(false);
    expect(schema.safeParse({ tab: 1.5 }).success).toBe(false);
  });

  it('accepts a passed verdict beside an error code: the body records the pass without the code and says what it dropped', async () => {
    const passed = createVerdictTool();
    const schema = schemaOf({ complete_step: passed.tool }, 'complete_step');
    const contradictory = { status: 'passed', summary: 'done', errorCode: 'ACTION_FAILED' };
    expect(schema.safeParse(contradictory).success).toBe(true);
    const options = { toolCallId: 'verdict', messages: [], context: undefined };
    expect(await passed.tool.execute!(contradictory, options)).toBe('Step concluded as passed; the errorCode ACTION_FAILED you sent does not apply to a passed verdict and was ignored.');
    expect(passed.verdict()).toEqual({ status: 'passed', summary: 'done' });
    const failed = createVerdictTool();
    expect(await failed.tool.execute!({ status: 'failed', summary: 'done', errorCode: 'ACTION_FAILED' }, options)).toBe('Step concluded.');
    expect(failed.verdict()).toEqual({ status: 'failed', summary: 'done', errorCode: 'ACTION_FAILED' });
    expect(schema.safeParse({ status: 'blocked', summary: 'done', errorCode: 'ENVIRONMENT_UNAVAILABLE' }).success).toBe(true);
  });

  it('offers verify only on a recorded step and refuses unknown fields that could drop a constraint', () => {
    const verify = [{ testId: 'status', check: 'visible' }];
    const recorded = schemaOf({ complete_step: createVerdictTool('act', { checks: true }).tool }, 'complete_step');
    expect(recorded.parse({ status: 'passed', summary: 'done', verify })).toEqual({ status: 'passed', summary: 'done', verify });
    expect(recorded.safeParse({ status: 'passed', summary: 'done', verify: [{ ...verify[0], withIn: 'invoice' }] }).success).toBe(false);
    expect(schemaOf({ complete_step: createVerdictTool('act').tool }, 'complete_step').safeParse({ status: 'passed', summary: 'done', verify }).success).toBe(false);
  });

  it('keeps the first verdict: a later complete_step in the same turn cannot turn a failure into a pass', async () => {
    const conclusion = createVerdictTool();
    const options = { toolCallId: 'verdict', messages: [], context: undefined };
    expect(await conclusion.tool.execute!({ status: 'failed', summary: 'total is wrong', errorCode: 'ASSERTION_FAILED' }, options)).toBe('Step concluded.');
    expect(await conclusion.tool.execute!({ status: 'passed', summary: 'looks fine' }, options)).toBe('The step already concluded.');
    expect(conclusion.verdict()).toEqual({ status: 'failed', summary: 'total is wrong', errorCode: 'ASSERTION_FAILED' });
  });

  it('refuses a blocked verdict without a blocking error code and leaves the step open for a real one', async () => {
    const conclusion = createVerdictTool();
    const options = { toolCallId: 'verdict', messages: [], context: undefined };
    expect(await conclusion.tool.execute!({ status: 'blocked', summary: 'could not tell' }, options)).toMatch(/^Rejected: a blocked verdict requires errorCode/);
    expect(await conclusion.tool.execute!({ status: 'blocked', summary: 'the total is wrong', errorCode: 'ASSERTION_FAILED' }, options)).toMatch(/^Rejected: /);
    expect(conclusion.concluded()).toBe(false);
    expect(await conclusion.tool.execute!({ status: 'blocked', summary: 'no login', errorCode: 'AUTH_CREDENTIAL_UNAVAILABLE' }, options)).toBe('Step concluded.');
    expect(conclusion.verdict()).toEqual({ status: 'blocked', summary: 'no login', errorCode: 'AUTH_CREDENTIAL_UNAVAILABLE' });
  });
});

describe('the schema a provider receives', () => {
  beforeAll(() => loadAiSdk());

  const sent = (schema: z.ZodType) => aiSdk().asSchema(schema).jsonSchema as { additionalProperties?: unknown };
  const emitted = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) as { additionalProperties?: unknown };

  it('carries additionalProperties: false for every grammar tool and complete_step, from the schema itself', () => {
    const tools = { ...createGrammarTools(fakeExecutorContext().context), complete_step: createVerdictTool().tool };
    for (const [name, tool] of Object.entries(tools)) {
      const schema = tool.inputSchema as z.ZodType;
      expect(sent(schema).additionalProperties, `${name} as sent`).toBe(false);
      expect(emitted(schema).additionalProperties, `${name} from zod`).toBe(false);
    }
  });

  it('sends complete_step as the plain object: the errorCode rule is its description, never a keyword or a refinement', () => {
    const schema = createVerdictTool().tool.inputSchema as z.ZodType;
    expect(Object.keys(sent(schema)).toSorted()).toEqual(['$schema', 'additionalProperties', 'properties', 'required', 'type']);
    expect(Object.keys(emitted(schema)).toSorted()).toEqual(['$schema', 'additionalProperties', 'properties', 'required', 'type']);
  });
});

it('offers only viewport exploration tools to assertion steps', () => {
  const { context } = fakeExecutorContext();
  const tools = createGrammarTools({ ...context, step: { ...context.step, kind: 'assert' } });
  expect(Object.keys(tools).toSorted()).toEqual(['observe', 'screenshot', 'scroll', 'scroll_to']);
});

it('offers read-only project tools alongside assertion exploration', () => {
  const { context } = fakeExecutorContext();
  const tool = { inputSchema: z.object({}), execute: async () => 'read' };
  const tools = {
    read_status: defineTool(tool, { mutates: false }),
    write_status: defineTool(tool, { mutates: true }),
  };
  expect(Object.keys(createProjectTools({ ...context, step: { ...context.step, kind: 'assert' } }, tools))).toEqual(['read_status']);
  expect(Object.keys(createProjectTools(context, tools))).toEqual(['read_status', 'write_status']);
});

it('offers a verify-only step its looks and read-only project tools, and tells it not to act even when no action was replayed', async () => {
  await loadAiSdk();
  const { context } = fakeExecutorContext({ secrets: [] });
  const tool = { inputSchema: z.object({}), execute: async () => 'read' };
  const tools = { read_status: defineTool(tool, { mutates: false }), write_status: defineTool(tool, { mutates: true }) };
  const observe = async () => ({ revision: '1', text: '#n1 status "Counter" "1"', truncated: false, viewport: { width: 800, height: 600 } });
  const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'the counter shows 1' } }]);
  await expect(createBuiltInAgent({ tools }).runStep({ ...context, model, observe, verifyOnly: true })).resolves.toMatchObject({ status: 'passed' });
  expect(loopCalls[0]!.toolNames).toEqual(['complete_step', 'observe', 'read_status', 'screenshot']);
  expect(loopCalls[0]!.prompt).toContain('Judge, without acting, whether this test step took effect');
  expect(loopCalls[0]!.prompt).toContain('Do not act');
});

describe('a same-turn pass on a step recorded for replay', () => {
  beforeAll(() => loadAiSdk());

  const viewport = { width: 800, height: 600 };
  const guessed = [{ role: 'status', name: 'Counter', check: 'exact', expected: '5' }];

  const counter = (budgets: Partial<StepExecutorContext['budgets']> = {}) => {
    const { context } = fakeExecutorContext({ secrets: [] });
    let count = 0;
    const observe = async () => ({ revision: String(count), text: `#n1 button "Increment"\n#n2 status "Counter" "${String(count)}"`, truncated: false, viewport });
    const tap = async () => {
      count += 1;
    };
    const step = { ...context, observe, actions: { ...context.actions, tap }, budgets: { ...context.budgets, ...budgets }, recordChecks: () => 'not observed' };
    return { step, taps: () => count };
  };
  const tapAndPass = [
    { toolName: 'tap', input: { target: 'n1' } },
    { toolName: 'complete_step', input: { status: 'passed', summary: 'tapped Increment', verify: guessed } },
  ];

  it('asks for observed results and discards checks sent alongside the action', async () => {
    const { step, taps } = counter();
    const model = installFakeLoopModel(() => tapAndPass);
    await expect(createBuiltInAgent().runStep({ ...step, model })).resolves.toEqual({ status: 'passed', summary: 'tapped Increment' });
    expect(taps()).toBe(1);
    expect(loopCalls).toHaveLength(1);
    expect(loopCalls[0]!.system).toContain('Read the result of the last action');
    expect(loopCalls[0]!.system).not.toContain('conclude before seeing');
  });
});

it('offers type_param only for a fresh field and keeps its reference separate from literal text', () => {
  const { context } = fakeExecutorContext();
  expect(createGrammarTools(context)).not.toHaveProperty('type_param');
  const tools = createGrammarTools({ ...context, step: { ...context.step, inputParams: ['/title'] } });
  expect(tools['type_param']?.description).toContain('/title');
  const mixed = { target: 'n1', value: 'Daily', param: '/title' };
  expect(schemaOf(tools, 'type').safeParse(mixed).success).toBe(false);
  expect(schemaOf(tools, 'type_param').safeParse(mixed).success).toBe(false);
});

describe('type_secret leaves the act tool set the same across steps', () => {
  it('describes it the same with the secrets listed by the caller, and fails a call on a step that declares none', async () => {
    const bare = fakeExecutorContext({ secrets: [] });
    const declared = fakeExecutorContext();
    const without = grammarTools(bare.context, { secretsListedByCaller: true })['type_secret'];
    const listed = grammarTools(declared.context, { secretsListedByCaller: true })['type_secret'];
    expect(without?.description).toBe(listed?.description);
    expect(listed?.description).not.toContain('admin');
    expect(createGrammarTools(bare.context)).not.toHaveProperty('type_secret');
    expect(createGrammarTools(declared.context)['type_secret']?.description).toContain('"admin" (password)');
  });

  it('sends a call on a step that declares no secrets to the dispatcher, whose refusal reads as a failed action', async () => {
    const { context } = fakeExecutorContext({ secrets: [] });
    const typeSecret = vi.fn(async () => {
      throw new AgentError('POLICY_DENIED', 'secret "admin" was not declared in this step\'s params; only declared secrets can be filled');
    });
    const observe = async () => ({ revision: '1', text: '#n1 textbox "Password"', truncated: false, viewport: { width: 800, height: 600 } });
    const tool = grammarTools({ ...context, observe, actions: { ...context.actions, typeSecret } }, { secretsListedByCaller: true })['type_secret'];
    const result = await tool!.execute!({ target: 'n1', name: 'admin' }, { toolCallId: 'fill', messages: [], context: undefined });
    const text = typeof result === 'string' ? result : result.text;
    expect(typeSecret).toHaveBeenCalledExactlyOnceWith({ id: 'n1' }, 'admin');
    expect(text).toMatch(/^type_secret "admin" into #n1 failed: POLICY_DENIED: secret "admin" was not declared/u);
    expect(isFailedResult('type_secret', text)).toBe(true);
  });

  it('offers the built-in act loop the same tools with and without a secret, and lists the secret in the opening message', async () => {
    const observe = async () => ({
      revision: '1', text: '#n1 textbox "Password"', truncated: false,
      viewport: { width: 800, height: 600 },
    });
    const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }]);
    for (const secrets of [[], [{ name: 'admin', purpose: 'password' }]] as const) {
      const { context } = fakeExecutorContext({ secrets });
      await expect(createBuiltInAgent().runStep({ ...context, model, observe })).resolves.toMatchObject({ status: 'passed' });
    }
    expect(loopCalls).toHaveLength(2);
    expect(loopCalls[0]!.toolNames).toContain('type_secret');
    expect(loopCalls[1]!.toolNames).toEqual(loopCalls[0]!.toolNames);
    expect(loopCalls[0]!.prompt).not.toContain('Secrets to fill');
    expect(loopCalls[1]!.prompt).toContain('Secrets to fill with type_secret, by name: "admin" (password).');
  });
});

describe('type honors replace with and without a target', () => {
  const options = { toolCallId: 'type', messages: [], context: undefined };
  const observe = async () => ({ revision: '1', text: '#n772 textbox "Document"', truncated: false, viewport: { width: 800, height: 600 } });

  it('taps and inserts through the keyboard for target + replace: false, fills for replace: true or omitted, and preserves focused typing without target', async () => {
    const calls: unknown[] = [];
    const { context } = fakeExecutorContext();
    const tools = grammarTools({
      ...context,
      observe,
      actions: {
        ...context.actions,
        tap: vi.fn(async (target) => { calls.push(['tap', target]); }),
        type: vi.fn(async (target, value) => { calls.push(['type', target, value]); }),
        typeText: vi.fn(async (value, typing) => { calls.push(['typeText', value, { replace: typing?.replace === true }]); }),
      },
    });
    const type = tools['type']!;
    await type.execute!({ target: 'n772', value: ' + append', replace: false }, options);
    await type.execute!({ target: 'n772', value: 'replaced', replace: true }, options);
    await type.execute!({ target: 'n772', value: 'default' }, options);
    await type.execute!({ value: 'focused-default' }, options);
    await type.execute!({ value: 'focused-false', replace: false }, options);
    await type.execute!({ value: 'focused-true', replace: true }, options);
    expect(calls).toEqual([
      ['tap', { id: 'n772' }],
      ['typeText', ' + append', { replace: false }],
      ['type', { id: 'n772' }, 'replaced'],
      ['type', { id: 'n772' }, 'default'],
      ['typeText', 'focused-default', { replace: false }],
      ['typeText', 'focused-false', { replace: false }],
      ['typeText', 'focused-true', { replace: true }],
    ]);
  });

  it('omits replace from the schema when the engine lacks typeText', () => {
    const tools = createGrammarTools(fakeExecutorContext({ verbs: ['tap', 'type'] }).context);
    const schema = schemaOf(tools, 'type');
    expect(schema.safeParse({ target: 'n1', value: 'ada' }).success).toBe(true);
    expect(schema.safeParse({ target: 'n1', value: 'ada', replace: false }).success).toBe(false);
  });
});

describe('a press with no target names only what it pressed', () => {
  it('claims no focused field whether the key goes through or fails, since focus may sit on no field or no window', async () => {
    const { context } = fakeExecutorContext({ verbs: ['pressKey'] });
    let fail = false;
    const pressKey = vi.fn(async () => {
      if (fail) throw new AgentError('APP_NOT_OPEN', 'the app shows no window');
    });
    const observe = async () => ({ revision: '1', text: '', truncated: false, viewport: { width: 800, height: 600 } });
    const tool = grammarTools({ ...context, observe, actions: { ...context.actions, pressKey } })['press'];
    const press = async (key: string) => {
      const result = await tool!.execute!({ key }, { toolCallId: 'press', messages: [], context: undefined });
      return typeof result === 'string' ? result : result.text;
    };
    expect(await press('Escape')).toMatch(/^Pressed Escape\./u);
    fail = true;
    const text = await press('Enter');
    expect(pressKey).toHaveBeenLastCalledWith('Enter');
    expect(text).toMatch(/^press Enter failed: APP_NOT_OPEN: the app shows no window/u);
    expect(isFailedResult('press', text)).toBe(true);
  });
});

describe('the loop guard waits longer on the built-in observe only', () => {
  beforeAll(() => loadAiSdk());

  const observeUntilForced = () => {
    let observed = 0;
    const model = installFakeLoopModel((call) => {
      if (call.toolNames.length === 1 && call.toolNames[0] === 'complete_step') {
        return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'still saving' } }];
      }
      observed += 1;
      return [{ toolName: 'observe', input: {} }];
    });
    return { model, observed: () => observed };
  };

  it('marks observe and the plain screenshot as waiting tools, and not the screenshot that saves a file', () => {
    const { context } = fakeExecutorContext({ secrets: [] });
    expect([...waitingToolNames(grammarTools(context, {}))].toSorted()).toEqual(['observe', 'screenshot']);
    expect([...waitingToolNames(createGrammarTools(context))].toSorted()).toEqual(['observe', 'screenshot']);
    expect([...waitingToolNames(grammarTools(context, { saveScreenshot: async (file) => file }))]).toEqual(['observe']);
  });

  it('lets the built-in act loop observe ten times while a save stays in progress', async () => {
    const { context } = fakeExecutorContext({ secrets: [] });
    const observe = async () => ({ revision: '1', text: '#n1 button "Saving" [disabled]', truncated: false, viewport: { width: 800, height: 600 } });
    const { model, observed } = observeUntilForced();
    await expect(createBuiltInAgent().runStep({ ...context, model, observe })).resolves.toMatchObject({ status: 'failed' });
    expect(observed()).toBe(10);
    const warned = loopCalls.find((call) => call.lastPrompt.includes('the screen was looked at several times in a row with no change'));
    expect(warned?.lastPrompt).toContain('Observe again only while the screen still shows the work in progress');
    expect(warned?.lastPrompt).toContain('once it is done, do what the step still asks for, then call complete_step');
    expect(warned?.lastPrompt).not.toContain('going in circles');
  });

  it('gives each notice of a wait once, however the wait alternates between ticking and standing still', async () => {
    const { context } = fakeExecutorContext({ secrets: [] });
    let looks = 0;
    const observe = async () => {
      looks += 1;
      const call = looks - 1;
      const second = call <= 12 || call >= 19 ? call : 12;
      return { revision: String(looks), text: `#n1 text "Saving ${String(second)}s"`, truncated: false, viewport: { width: 800, height: 600 } };
    };
    const model = installFakeLoopModel((call) => {
      if (call.toolNames.length === 1) return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'forced' } }];
      return [{ toolName: 'observe', input: {} }];
    });
    await createBuiltInAgent().runStep({ ...context, model, observe });
    const added = (notice: string) =>
      loopCalls.filter((call, index) => index > 0 && call.userMessages > loopCalls[index - 1]!.userMessages && call.lastPrompt.includes(notice)).length;
    expect(added('looked at many times in a row while it kept changing')).toBe(1);
    expect(added('looked at several times in a row with no change')).toBe(1);
  });

  it('keeps a recovered listing as progress after compaction elides it from the history the model reads', async () => {
    const { context } = fakeExecutorContext({ secrets: [] });
    const big = Array.from({ length: 900 }, (_, index) => `#n${String(index + 10)} text "row ${String(index)} ${'x'.repeat(40)}"`).join('\n');
    let looks = 0;
    const observe = async () => {
      looks += 1;
      if (looks === 4) return { revision: String(looks), text: big, truncated: false, viewport: { width: 800, height: 600 } };
      if (looks === 1) return { revision: '1', text: '#n1 button "Saving" [disabled]', truncated: false, viewport: { width: 800, height: 600 } };
      return { revision: String(looks), text: '[semantic capture unavailable]', truncated: true, treeUnavailable: true as const, viewport: { width: 800, height: 600 } };
    };
    let observed = 0;
    const model = installFakeLoopModel((call) => {
      if (call.toolNames.length === 1) return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'forced' } }];
      observed += 1;
      return [{ toolName: 'observe', input: {} }];
    });
    await createBuiltInAgent().runStep({ ...context, model, observe });
    expect(observed).toBe(13);
  });

  it('warns each wait in a step, not only the first', async () => {
    const { context } = fakeExecutorContext({ secrets: [] });
    let looks = 0;
    const screenAt = (look: number) => {
      if (look <= 7) return '#n1 button "Saving" [disabled]';
      if (look === 8) return '#n1 button "Saved"\n#n2 button "Send"';
      return '#n2 button "Sending" [disabled]';
    };
    const observe = async () => {
      looks += 1;
      return { revision: String(looks), text: screenAt(looks), truncated: false, viewport: { width: 800, height: 600 } };
    };
    let sent = false;
    const model = installFakeLoopModel((call) => {
      if (call.toolNames.length === 1) return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'forced' } }];
      if (!sent && call.lastToolResult.includes('"Send"')) {
        sent = true;
        return [{ toolName: 'tap', input: { target: 'n2' } }];
      }
      return [{ toolName: 'observe', input: {} }];
    });
    await createBuiltInAgent().runStep({ ...context, model, observe });
    const notice = 'the screen was looked at several times in a row with no change';
    const warned = loopCalls.filter((call, index) => index > 0 && call.userMessages > loopCalls[index - 1]!.userMessages && call.lastPrompt.includes(notice));
    expect(sent).toBe(true);
    expect(warned).toHaveLength(2);
  });

  it('lets the act loop go on to the step\'s next action when the tenth observe shows the save finished', async () => {
    const { context } = fakeExecutorContext({ secrets: [] });
    let looks = 0;
    const observe = async () => {
      looks += 1;
      const done = looks > 10;
      return { revision: String(looks), text: done ? '#n1 button "Saved"\n#n2 link "Product list"' : '#n1 button "Saving" [disabled]', truncated: false, viewport: { width: 800, height: 600 } };
    };
    const tools: string[] = [];
    const model = installFakeLoopModel((call) => {
      if (call.toolNames.length === 1) return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'forced' } }];
      if (tools.at(-1) === 'tap') return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'saved, then opened the list' } }];
      if (call.lastToolResult.includes('"Product list"')) {
        tools.push('tap');
        return [{ toolName: 'tap', input: { target: 'n2' } }];
      }
      tools.push('observe');
      return [{ toolName: 'observe', input: {} }];
    });
    await expect(createBuiltInAgent().runStep({ ...context, model, observe })).resolves.toMatchObject({ status: 'passed' });
    expect(tools).toEqual([...Array.from({ length: 10 }, () => 'observe'), 'tap']);
  });

  it('counts only the calls an executor keeps in the history it sends, not the ones its prepareMessages summarized away', async () => {
    const { context } = fakeExecutorContext({ secrets: [] });
    let rows = 5;
    const carried = Array.from({ length: 5 }, (_, index): ModelMessage[] => [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: `old${String(index)}`, toolName: 'read_row', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: `old${String(index)}`, toolName: 'read_row', output: { type: 'text', value: `row ${String(index + 1)}` } }] },
    ]).flat();
    const executor = createToolLoopExecutor({
      name: 'custom',
      system: 'Read the next row.',
      buildPrompt: () => [{ role: 'user', content: 'Rows so far:' }, ...carried, { role: 'user', content: 'Read the next row.' }],
      tools: () => ({
        read_row: { description: 'Reads the next row.', inputSchema: aiSdk().zodSchema(z.object({})), execute: async () => `row ${String((rows += 1))}` },
      }) as ToolSet,
      prepareMessages: (messages) => messages.filter((message) => message.role === 'user' || !carried.includes(message)),
    });
    const model = installFakeLoopModel((call) => {
      if (call.toolNames.length === 1 || rows >= 6) return [{ toolName: 'complete_step', input: { status: 'passed', summary: `read ${String(rows)} rows` } }];
      return [{ toolName: 'read_row', input: {} }];
    });
    await expect(executor.runStep({ ...context, model })).resolves.toMatchObject({ status: 'passed' });
    expect(rows).toBe(6);
  });

  it('tells the model which calls of a batched turn the limit skipped, in words the tool\'s own renderer never sees', async () => {
    const { context } = fakeExecutorContext({ secrets: [] });
    let reads = 0;
    const executor = createToolLoopExecutor({
      name: 'custom',
      system: 'Read the rows.',
      buildPrompt: () => 'go',
      tools: () => ({
        read_rows: {
          description: 'Reads the rows.',
          inputSchema: aiSdk().zodSchema(z.object({})),
          execute: async () => {
            reads += 1;
            return { rows: ['Ada', 'Grace', 'Linus'] };
          },
          toModelOutput: ({ output }: { output: { rows: string[] } }) => ({ type: 'text', value: `${String(output.rows.length)} rows` }),
        },
      }) as ToolSet,
    });
    const model = installFakeLoopModel((call) => call.turn === 1
      ? Array.from({ length: 13 }, () => ({ toolName: 'read_rows', input: {} }))
      : [{ toolName: 'complete_step', input: { status: 'failed', summary: 'kept reading the same rows' } }]);
    await expect(executor.runStep({ ...context, model })).resolves.toMatchObject({ status: 'failed', summary: 'kept reading the same rows' });
    expect(reads).toBe(12);
    const results = loopCalls[1]!.toolResults;
    expect(results.slice(0, 12)).toEqual(Array.from({ length: 12 }, () => '3 rows'));
    expect(results[12]).toContain('read_rows did not run');
  });

  type ExecutorOptions = Parameters<typeof createToolLoopExecutor>[0];
  const record = (write: () => void) => async () => { write(); return 'recorded'; };
  it.each<{ how: string; offer: (write: () => void) => Pick<ExecutorOptions, 'tools' | 'buildPrompt'> }>([
    {
      how: "a caller's own tool named observe",
      offer: (write) => ({
        buildPrompt: () => 'go',
        tools: () => ({ observe: { description: 'Records an observation.', inputSchema: aiSdk().zodSchema(z.object({})), execute: record(write) } }) as ToolSet,
      }),
    },
    {
      how: 'the built-in observe given a handler of its own',
      offer: (write) => ({
        buildPrompt: () => 'go',
        tools: (ctx) => {
          const builtIn = createGrammarTools(ctx)['observe']!;
          builtIn.execute = record(write);
          return { observe: builtIn };
        },
      }),
    },
    {
      how: 'the built-in observe whose handler is replaced after the tools are built',
      offer: (write) => {
        let offered: ToolSet | undefined;
        return {
          tools: (ctx) => (offered = { observe: createGrammarTools(ctx)['observe']! }),
          buildPrompt: () => {
            offered!['observe']!.execute = record(write);
            return 'go';
          },
        };
      },
    },
  ])('keeps the ordinary limit for $how, which may write', async ({ offer }) => {
    const { context } = fakeExecutorContext({ secrets: [] });
    const writes: string[] = [];
    const executor = createToolLoopExecutor({ name: 'custom', system: 'Record observations.', ...offer(() => writes.push('row')) });
    const { model, observed } = observeUntilForced();
    await expect(executor.runStep({ ...context, model })).resolves.toMatchObject({ status: 'failed' });
    expect(observed()).toBe(5);
    expect(writes).toHaveLength(5);
  });
});
