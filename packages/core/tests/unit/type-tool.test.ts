import type { ToolSet } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { ActionContext, ExecutorActions, ExecutorObserveOptions, ExecutorVerb } from '../../src/agent/executor.ts';
import { isFailedResult } from '../../src/agent/loop-guards.ts';
import { grammarTools, typedThroughKeyboard } from '../../src/agent/primitives.ts';
import { reportsNoEffect } from '../../src/agent/screen-update.ts';
import { TestError } from '../../src/internal/errors.ts';

const CALL_OPTIONS = { toolCallId: 'type-test', messages: [], context: undefined };

function makeContext(options: {
  readonly verbs?: readonly ExecutorVerb[];
  readonly actions?: Partial<ExecutorActions>;
} = {}) {
  const calls: unknown[] = [];
  const unused = (name: string) => async (): Promise<never> => {
    throw new Error(`unexpected ${name} call`);
  };
  const actions: ExecutorActions = {
    tap: vi.fn(async (target) => {
      calls.push(['tap', target]);
    }),
    doubleTap: unused('doubleTap'),
    longPress: unused('longPress'),
    secondaryTap: unused('secondaryTap'),
    hover: unused('hover'),
    type: vi.fn(async (target, value) => {
      calls.push(['type', target, value]);
    }),
    typeParam: unused('typeParam'),
    typeSecret: unused('typeSecret'),
    press: unused('press'),
    select: unused('select'),
    check: unused('check'),
    drag: unused('drag'),
    scrollTo: unused('scrollTo'),
    scrollUntil: unused('scrollUntil'),
    upload: unused('upload'),
    scroll: unused('scroll'),
    navigate: unused('navigate'),
    back: unused('back'),
    resize: unused('resize'),
    switchTab: unused('switchTab'),
    closeTab: unused('closeTab'),
    tapAt: vi.fn(async (point) => {
      calls.push(['tapAt', point]);
      return { point, summary: `(${String(point.x)}, ${String(point.y)})` };
    }),
    hoverAt: unused('hoverAt'),
    dragAt: unused('dragAt'),
    swipeAt: unused('swipeAt'),
    typeText: vi.fn(async (value, typing) => {
      calls.push(['typeText', value, { replace: typing?.replace === true }]);
    }),
    pressKey: unused('pressKey'),
    dismissKeyboard: unused('dismissKeyboard'),
    hitTest: vi.fn(async (point) => ({ point, summary: 'nothing listed' })),
    ...options.actions,
  };
  const observe = async (asked: ExecutorObserveOptions = {}) => ({
    revision: '1',
    text: '#n772 textbox "Document"\n#n1 application "Pad"\n#n5 gridcell "Cell" value="abc"',
    truncated: false,
    viewport: { width: 800, height: 600 },
    ...(asked.pixels === true
      ? { pixels: { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' as const, width: 800, height: 600, scale: 1, maskedRegionCount: 0 } }
      : {}),
  });
  const context: ActionContext = {
    step: { kind: 'act', secrets: [] },
    target: {
      name: 'desktop',
      platform: 'desktop',
      verbs: new Set(options.verbs ?? ['tap', 'type', 'typeText', 'tapAt']),
      tapModifiers: false,
    },
    observe,
    actions,
    budgets: { runTool: (_call, body) => body() },
    attachScreenshot: async () => 'screenshot',
  };
  return { context, calls };
}

function textOf(result: unknown): string {
  return typeof result === 'string' ? result : (result as { readonly text: string }).text;
}

function schemaOf(tools: ToolSet, name: string): z.ZodType {
  return tools[name]!.inputSchema as z.ZodType;
}

describe('grammar type tool replace contract', () => {
  it('focuses the target and inserts at the caret when target and replace: false are passed', async () => {
    const { context, calls } = makeContext();
    const tools = grammarTools(context);
    const result = textOf(await tools['type']!.execute!({ target: 'n772', value: ' + append', replace: false }, CALL_OPTIONS));
    expect(calls).toEqual([
      ['tap', { id: 'n772' }],
      ['typeText', ' + append', { replace: false }],
    ]);
    expect(result).toMatch(/^Typed into #n772\./u);
    expect(isFailedResult('type', result)).toBe(false);
  });

  it('calls fill() when target is passed with replace: true or replace omitted', async () => {
    const { context, calls } = makeContext();
    const tools = grammarTools(context);
    await tools['type']!.execute!({ target: 'n772', value: 'fresh', replace: true }, CALL_OPTIONS);
    await tools['type']!.execute!({ target: 'n772', value: 'default' }, CALL_OPTIONS);
    expect(calls).toEqual([
      ['type', { id: 'n772' }, 'fresh'],
      ['type', { id: 'n772' }, 'default'],
    ]);
  });

  it('inserts or clears the focused field when target is omitted', async () => {
    const { context, calls } = makeContext();
    const tools = grammarTools(context);
    await tools['type']!.execute!({ value: 'omitted' }, CALL_OPTIONS);
    await tools['type']!.execute!({ value: 'false', replace: false }, CALL_OPTIONS);
    await tools['type']!.execute!({ value: 'true', replace: true }, CALL_OPTIONS);
    expect(calls).toEqual([
      ['typeText', 'omitted', { replace: false }],
      ['typeText', 'false', { replace: false }],
      ['typeText', 'true', { replace: true }],
    ]);
  });

  it('rejects replace in the schema when the engine lacks typeText', () => {
    const { context } = makeContext({ verbs: ['tap', 'type'] });
    const schema = schemaOf(grammarTools(context), 'type');
    expect(schema.safeParse({ target: 'n772', value: 'ok' }).success).toBe(true);
    const rejected = schema.safeParse({ target: 'n772', value: 'ok', replace: false });
    expect(rejected.success).toBe(false);
    expect(rejected.success ? [] : rejected.error.issues.map((issue) => issue.code)).toEqual(['unrecognized_keys']);
  });

  it('fails cleanly instead of calling fill() when target + replace: false runs on an engine without tap', async () => {
    const { context, calls } = makeContext({ verbs: ['type', 'typeText'] });
    const tools = grammarTools(context);
    const result = textOf(await tools['type']!.execute!({ target: 'n772', value: ' + append', replace: false }, CALL_OPTIONS));
    expect(calls).toEqual([]);
    expect(result).toMatch(/^type #n772 failed: UNSUPPORTED_CAPABILITY:/u);
    expect(isFailedResult('type', result)).toBe(true);
  });

  it('preserves non-fillable keyboard fallback with replace: false even when replace: true is passed', async () => {
    const { context, calls } = makeContext({
      actions: {
        type: vi.fn(async () => {
          throw new TestError('ACTION_FAILED', 'fill failed', {
            cause: Object.assign(new Error('the node is not an input'), { code: 'NOT_ACTIONABLE' }),
          });
        }),
      },
    });
    const tools = grammarTools(context);
    const omitted = textOf(await tools['type']!.execute!({ target: 'n1', value: 'a' }, CALL_OPTIONS));
    const explicitTrue = textOf(await tools['type']!.execute!({ target: 'n1', value: 'b', replace: true }, CALL_OPTIONS));
    expect(omitted).toContain('is not an input; tapped it to focus it and typed through the keyboard');
    expect(explicitTrue).toContain('is not an input; tapped it to focus it and typed through the keyboard');
    expect(calls).toEqual([
      ['tap', { id: 'n1' }],
      ['typeText', 'a', { replace: false }],
      ['tap', { id: 'n1' }],
      ['typeText', 'b', { replace: false }],
    ]);
  });

  it('keeps expectChange: false without the non-input lead for listed non-input targets and re-resolved ids', async () => {
    let screenText = '#n772 textbox "Document"\n#n1 application "Pad"\n#n5 gridcell "Cell" value="abc"';
    let rev = 1;
    const { context, calls } = makeContext();
    const tools = grammarTools({
      ...context,
      observe: async () => ({
        revision: String(rev),
        text: screenText,
        truncated: false,
        viewport: { width: 800, height: 600 },
      }),
    });
    await tools['observe']!.execute!({}, CALL_OPTIONS);
    const padResult = textOf(await tools['type']!.execute!({ target: 'n1', value: 'X', replace: false }, CALL_OPTIONS));
    const cellResult = textOf(await tools['type']!.execute!({ target: 'n5', value: 'X', replace: false }, CALL_OPTIONS));
    const inputResult = textOf(await tools['type']!.execute!({ target: 'n772', value: 'X', replace: false }, CALL_OPTIONS));
    expect(padResult).toMatch(/^Typed into #n1\./u);
    expect(typedThroughKeyboard(padResult)).toBe(false);
    expect(reportsNoEffect(padResult)).toBe(false);
    expect(cellResult).toMatch(/^Typed into #n5\./u);
    expect(typedThroughKeyboard(cellResult)).toBe(false);
    expect(reportsNoEffect(cellResult)).toBe(true);
    expect(typedThroughKeyboard(inputResult)).toBe(false);
    expect(reportsNoEffect(inputResult)).toBe(true);

    rev = 2;
    screenText = '#n772 textbox "Document"\n#n192 application "Pad"\n#n5 gridcell "Cell" value="abc"';
    await tools['observe']!.execute!({}, CALL_OPTIONS);
    const remountedResult = textOf(await tools['type']!.execute!({ target: 'n1', value: 'Y', replace: false }, CALL_OPTIONS));
    expect(remountedResult).toMatch(/^Typed into #n1\./u);
    expect(typedThroughKeyboard(remountedResult)).toBe(false);
    expect(reportsNoEffect(remountedResult)).toBe(false);
    expect(calls).toEqual([
      ['tap', { id: 'n1' }],
      ['typeText', 'X', { replace: false }],
      ['tap', { id: 'n5' }],
      ['typeText', 'X', { replace: false }],
      ['tap', { id: 'n772' }],
      ['typeText', 'X', { replace: false }],
      ['tap', { id: 'n1' }],
      ['typeText', 'Y', { replace: false }],
    ]);
  });

  it('honors replace: false for type_at on a listed control without calling fill()', async () => {
    const { context, calls } = makeContext({
      actions: {
        hitTest: vi.fn(async (point) => ({ point, control: { id: 'n772' }, summary: '#n772' })),
      },
    });
    const tools = grammarTools(context);
    await tools['screenshot']!.execute!({}, CALL_OPTIONS);
    await tools['type_at']!.execute!({ x: 10, y: 20, value: ' + append', replace: false }, CALL_OPTIONS);
    await tools['type_at']!.execute!({ x: 10, y: 20, value: 'fresh', replace: true }, CALL_OPTIONS);
    await tools['type_at']!.execute!({ x: 10, y: 20, value: 'default' }, CALL_OPTIONS);
    expect(calls).toEqual([
      ['tap', { id: 'n772' }],
      ['typeText', ' + append', { replace: false }],
      ['type', { id: 'n772' }, 'fresh'],
      ['type', { id: 'n772' }, 'default'],
    ]);
  });

  it('rethrows the original not-fillable error without calling tap when the engine lacks tap', async () => {
    const { context, calls } = makeContext({
      verbs: ['type', 'typeText'],
      actions: {
        type: vi.fn(async () => {
          throw new TestError('ACTION_FAILED', 'fill failed', {
            cause: Object.assign(new Error('the node is not an input'), { code: 'NOT_ACTIONABLE' }),
          });
        }),
      },
    });
    const tools = grammarTools(context);
    const result = textOf(await tools['type']!.execute!({ target: 'n1', value: 'a' }, CALL_OPTIONS));
    expect(calls).toEqual([]);
    expect(result).toMatch(/^type #n1 failed: ACTION_FAILED: fill failed/u);
    expect(isFailedResult('type', result)).toBe(true);
  });

  it('mentions tap_at exact caret placement only when the engine declares tapAt', () => {
    const withTapAt = grammarTools(makeContext({ verbs: ['tap', 'type', 'typeText', 'tapAt'] }).context);
    const withoutTapAt = grammarTools(makeContext({ verbs: ['tap', 'type', 'typeText'] }).context);
    expect(withTapAt['type']!.description).toContain('call tap_at then type without target for exact placement');
    expect(withoutTapAt['type']!.description).not.toContain('call tap_at then type without target');
    expect(withTapAt['type_at']!.description).toContain('use tap_at then type without target');
    expect(withoutTapAt['type_at']!.description).not.toContain('use tap_at then type without target');
  });
});
