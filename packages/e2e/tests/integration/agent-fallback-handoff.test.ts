import { decodeSync, encodeSync } from '@swc/anyfiles-image';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineEngine, EngineError, type EngineObserveOptions, type EngineSnapshot } from '@e2e-dev/core/lib/engine/index';
import { buildTraceEntry, type RecordedAction } from '@e2e-dev/core/lib/cache/trace';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { fakeCalls, installFakeModel, judgment } from '../helpers/fake-model.ts';
import { resultByTitle, runProject, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { startWith } from '../helpers/fake-engine.ts';

const SUITE = `import { test } from 'e2e';
test('fallback', async ({ agent }) => { await agent.act('inspect the current result', { timeout: 1500 }); });`;
const VIEWPORT = { width: 2, height: 2 };

function markedPng(value: number): Uint8Array {
  const rgba = new Uint8Array(VIEWPORT.width * VIEWPORT.height * 4).fill(255);
  for (let at = 0; at < rgba.length; at += 4) rgba[at] = value;
  return new Uint8Array(encodeSync({ ...VIEWPORT, data: rgba }, { format: 'png' }));
}

function marker(data: Uint8Array | undefined): number | undefined {
  return data === undefined ? undefined : decodeSync(data, { formats: ['png'] }).data[0];
}

function pixelSnapshot(value = 1): EngineSnapshot {
  return {
    root: { ref: { id: 'root', revision: '' } },
    location: 'fixture:result',
    viewport: VIEWPORT,
    treeUnavailable: true,
    pixels: { data: markedPng(value), mediaType: 'image/png', scale: 1 },
  };
}

describe('semantic fallback handoff', () => {
  it.each([true, undefined])('requests pixels=%s after a semantic cache probe', async (pixels) => {
    const captures: boolean[] = [];
    const engine = defineEngine({
      name: 'requested-pixels-fixture', version: '1', platform: 'fixture', appIdentity: () => 'requested-pixels-fixture', start: startWith({ observe: async (options) => {
        captures.push(options?.pixels === true);
        return {
          root: { ref: { id: 'root', revision: '' }, children: [{ ref: { id: 'save', revision: '' }, role: 'button', name: 'Save' }] },
          viewport: VIEWPORT,
          ...(options?.pixels === true ? { pixels: pixelSnapshot().pixels! } : {}),
        };
      } }),
    });
    const executor: StepExecutor = {
      name: 'requested-pixels-executor',
      async runStep(context) {
        expect(captures).toEqual([false, false]);
        const observation = await context.observe(pixels === undefined ? {} : { pixels });
        expect(observation.text).toContain('Save');
        expect(observation.treeUnavailable).toBeUndefined();
        expect(captures).toEqual(pixels === true ? [false, false, true, true] : [false, false]);
        expect(observation.pixels).toEqual(pixels === true ? { ...pixelSnapshot().pixels, ...VIEWPORT } : undefined);
        return { status: 'passed', summary: 'read the requested evidence' };
      },
    };
    const { project, outcome } = await runProject({ 'tests/fallback.e2e.ts': SUITE }, {
      appUrl: 'https://fixture.test',
      config: { tests: 'tests/**/*.e2e.ts', cache: 'read-write', targets: [{ name: 'fixture', engine }], agents: { default: { executor } } },
    });
    try {
      expect(outcome.report.run.errors).toEqual([]);
      expect(outcome.report.run.results[0]?.attempts[0]?.error).toBeUndefined();
      expect(outcome.report.run.results[0]?.status).toBe('passed');
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('takes no cache capture on a read-only miss, and the first look settles', async () => {
    let captures = 0;
    const engine = defineEngine({
      name: 'loading-fixture', version: '1', platform: 'fixture', appIdentity: () => 'loading-fixture', start: startWith({ observe: async () => {
        captures += 1;
        const name = captures <= 3 ? `Loading ${captures}` : 'Save';
        return { root: { ref: { id: 'root', revision: '' }, children: [{ ref: { id: 'n', revision: '' }, role: 'button', name }] }, viewport: VIEWPORT };
      } }),
    });
    const executor: StepExecutor = {
      name: 'first-look-executor',
      async runStep(context) {
        expect(captures).toBe(0);
        const observation = await context.observe();
        expect(observation.text).toContain('Save');
        expect(observation.text).not.toContain('Loading');
        return { status: 'passed', summary: 'read the settled screen' };
      },
    };
    const { project, outcome } = await runProject({ 'tests/fallback.e2e.ts': SUITE }, {
      appUrl: 'https://fixture.test',
      config: { tests: 'tests/**/*.e2e.ts', cache: 'read-only', targets: [{ name: 'fixture', engine }], agents: { default: { executor } } },
    });
    try {
      expect(outcome.report.run.errors).toEqual([]);
      expect(outcome.report.run.results[0]?.attempts[0]?.error).toBeUndefined();
      expect(outcome.report.run.results[0]?.status).toBe('passed');
      expect(outcome.report.run.results[0]?.attempts[0]?.steps.find((step) => step.api === 'agent.act')?.cache).toMatchObject({ mode: 'missed' });
    } finally {
      project.cleanup();
    }
  });

  it('types at a point from the opening fallback screenshot', async () => {
    let captures = 0;
    const dispatched: unknown[] = [];
    const engine = defineEngine({
      name: 'fallback-keyboard-fixture', version: '1', platform: 'fixture', appIdentity: () => 'fallback-keyboard-fixture', start: startWith({ actions: { kinds: ['fill', 'press'] }, perform: async () => { throw new Error('fallback must use pointer and keyboard input'); }, observe: async () => { captures += 1; return pixelSnapshot(captures); }, performAt: async (point, action) => { dispatched.push([action.kind, point]); }, pointerActions: { kinds: ['tap'] }, keyboard: {
        type: async ({ text, replace }) => { dispatched.push(['type', text, { replace }]); },
        press: async () => undefined,
      } }),
    });
    const model = installFakeLoopModel((call) => call.turn === 1
      ? [{ toolName: 'type_at', input: { x: 1, y: 1, value: 'hello', replace: true } }]
      : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'typed into the drawn field' } }]);
    const { project, outcome } = await runProject({ 'tests/fallback.e2e.ts': SUITE }, {
      appUrl: 'https://fixture.test',
      config: { tests: 'tests/**/*.e2e.ts', cache: 'read-write', targets: [{ name: 'fixture', engine }], agents: { default: { model } } },
    });
    try {
      expect(outcome.report.run.errors).toEqual([]);
      expect(outcome.report.run.results[0]?.attempts[0]?.error).toBeUndefined();
      expect(outcome.report.run.results[0]?.status).toBe('passed');
      expect(dispatched).toEqual([['tap', { x: 1, y: 1 }], ['type', 'hello', { replace: true }]]);
      expect(captures).toBe(2);
      expect(loopCalls).toHaveLength(2);
      expect(loopCalls[0]?.imageParts).toBe(1);
      expect(loopCalls[0]?.toolNames).toContain('type_at');
      expect(loopCalls[0]?.prompt).toContain('semantic capture unavailable');
      expect(loopCalls[1]?.lastToolResult).toContain('semantic capture unavailable');
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('uses a completed fallback directly with the default read-write cache', async () => {
    const captures: boolean[] = [];
    const engine = defineEngine({
      name: 'fallback-fixture', version: '1', platform: 'fixture', appIdentity: () => 'fallback-fixture', start: startWith({ observe: async (options, call) => {
        const permitted = options?.pixelFallback === true;
        captures.push(permitted);
        await new Promise((resolve) => setTimeout(resolve, Math.min(permitted ? 350 : call.timeoutMs, call.timeoutMs)));
        if (!permitted || call.timeoutMs < 350 || call.signal.aborted) {
          throw new EngineError('OPERATION_TIMEOUT', 'semantic capture timed out', { retryable: false });
        }
        return pixelSnapshot();
      } }),
    });
    const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read screenshot' } }]);
    const { project, outcome } = await runProject({ 'tests/fallback.e2e.ts': SUITE }, {
      appUrl: 'https://fixture.test',
      config: { tests: 'tests/**/*.e2e.ts', cache: 'read-write', actionTimeout: 1000, targets: [{ name: 'fixture', engine }], agents: { default: { model } } },
    });
    try {
      expect(outcome.report.run.errors).toEqual([]);
      expect(outcome.report.run.results[0]?.status).toBe('passed');
      expect(captures).toEqual([true]);
      expect(loopCalls).toHaveLength(1);
      expect(loopCalls[0]?.imageParts).toBe(1);
      expect(loopCalls[0]?.prompt).toContain('Screenshot attached: 2 by 2');
      expect(loopCalls[0]?.prompt).toContain('semantic capture unavailable');
      expect(loopCalls[0]?.prompt).toContain('never infer absence');
      expect(outcome.report.run.results[0]!.attempts[0]!.steps.find((step) => step.api === 'agent.act')?.visionInput).toBe(true);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('shows unavailable evidence and recovered semantics without reusing old node assurances', async () => {
    let phase: 'initial' | 'pixels' | 'recovered' = 'initial';
    const engine = defineEngine({
      name: 'transition-fixture', version: '1', platform: 'fixture', appIdentity: () => 'transition-fixture', start: startWith({ actions: { kinds: ['tap'] }, perform: async () => { phase = 'pixels'; }, observe: async () => {
        if (phase === 'pixels') {
          phase = 'recovered';
          return pixelSnapshot();
        }
        return {
          root: { ref: { id: 'root', revision: '' }, children: [{ ref: { id: 'save', revision: '' }, role: 'button', name: 'Save' }] },
          viewport: VIEWPORT,
        };
      } }),
    });
    const model = installFakeLoopModel((call) => {
      if (call.turn === 1) return [{ toolName: 'tap', input: { target: 'save' } }];
      if (call.turn === 2) return [{ toolName: 'observe', input: {} }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read recovered screen' } }];
    });
    const { project, outcome } = await runProject({ 'tests/fallback.e2e.ts': SUITE }, {
      appUrl: 'https://fixture.test',
      config: { tests: 'tests/**/*.e2e.ts', cache: 'off', targets: [{ name: 'fixture', engine }], agents: { default: { model } } },
    });
    try {
      expect(outcome.report.run.errors).toEqual([]);
      expect(outcome.report.run.results[0]?.status).toBe('passed');
      expect(loopCalls).toHaveLength(3);
      expect(loopCalls[1]?.lastToolResult).toContain('previous node ids are no longer valid');
      expect(loopCalls[1]?.lastToolResult).toContain('never infer absence');
      expect(loopCalls[1]?.lastToolResult).not.toContain('keeps the id');
      expect(loopCalls[2]?.lastToolResult).toContain('Current screen');
      expect(loopCalls[2]?.lastToolResult).not.toContain('Screen changes');
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  const tapSave: RecordedAction = { name: 'tap', target: { role: 'button', name: 'Save' }, summary: 'saved' };
  const scrollDown: RecordedAction = { name: 'scroll', direction: 'down', summary: 'scrolled' };

  const handOffs = {
    'zero-actions': {
      recorded: [{ ...tapSave, target: { role: 'button', name: 'Submit' }, summary: 'submitted' }],
      failure: 'pixels',
      prefix: undefined,
      cache: { mode: 'missed', reason: 'target-not-found', replayedActions: 0, totalActions: 1 },
    },
    'failed-capture': {
      recorded: [scrollDown, tapSave],
      failure: 'throw',
      prefix: ['scrolled'],
      cache: { mode: 'agent-concluded', reason: 'action-failed', replayedActions: 1, totalActions: 2 },
    },
    'replayed-action': {
      recorded: [scrollDown, tapSave],
      failure: 'pixels',
      prefix: ['scrolled'],
      cache: { mode: 'agent-concluded', reason: 'target-not-found', replayedActions: 1, totalActions: 2 },
    },
  } as const;

  it.each(Object.keys(handOffs) as (keyof typeof handOffs)[])('hands off current evidence after replay with %s', async (scenario) => {
    const expected = handOffs[scenario];
    let captures = 0;
    let actions = 0;
    const engine = defineEngine({
      name: 'replay-fixture', version: '1', platform: 'fixture', appIdentity: () => 'replay-fixture', start: startWith({ actions: { kinds: ['tap', 'swipe'] }, perform: async () => { actions += 1; }, observe: async () => {
        captures += 1;
        if (captures <= 2) {
          return {
            root: { ref: { id: 'root', revision: '' }, children: [{ ref: { id: 'save', revision: '' }, role: 'button', name: 'Save' }] },
            location: 'https://fixture.test/start', viewport: VIEWPORT,
          };
        }
        if (captures === 3 && expected.failure === 'throw') {
          throw new EngineError('OPERATION_TIMEOUT', 'replay observation failed', { retryable: false });
        }
        return pixelSnapshot(captures);
      } }),
    });
    const entry = buildTraceEntry({ verify: [{ role: 'status', name: 'Saved', check: 'visible' }], actions: [...expected.recorded], startPath: 'https://fixture.test/start', summary: 'saved', executor: { name: 'fixture' } });
    const executor: StepExecutor = {
      name: 'replay-executor',
      async runStep(context) {
        expect(captures).toBe(3);
        expect(actions).toBe(expected.prefix === undefined ? 0 : 1);
        expect(context.replayedPrefix?.replayedActions).toEqual(expected.prefix);
        const current = await context.observe({ tree: true });
        const expectedCaptures = scenario === 'zero-actions' ? 3 : 4;
        expect(captures).toBe(expectedCaptures);
        expect(current.treeUnavailable).toBe(true);
        expect(current.tree).toBeUndefined();
        expect(marker(current.pixels?.data)).toBe(expectedCaptures);
        await expect(context.actions.tap({ id: 'save' })).rejects.toThrow('previous node ids are no longer valid');
        return { status: 'passed', summary: 'read current evidence after replay' };
      },
    };
    const { project, outcome } = await runProject({ 'tests/fallback.e2e.ts': SUITE }, {
      appUrl: 'https://fixture.test',
      config: {
        tests: 'tests/**/*.e2e.ts', targets: [{ name: 'fixture', engine }], agents: { default: { executor } },
        cache: { mode: 'read-write', store: { writable: true, read: async () => ({ status: 'hit', entry, bytes: 1 }), write: async () => undefined } },
      },
    });
    try {
      expect(outcome.report.run.errors).toEqual([]);
      const attempt = outcome.report.run.results[0]?.attempts[0];
      expect(attempt?.error).toBeUndefined();
      expect(outcome.report.run.results[0]?.status).toBe('passed');
      expect(attempt?.steps.find((step) => step.api === 'agent.act')?.cache).toMatchObject(expected.cache);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it.each(['none', 'scroll', 'failed-scroll'] as const)('reuses the cache capture once, unless an intervening action is %s', async (action) => {
    let captures = 0;
    let value = 1;
    const engine = defineEngine({
      name: 'reuse-fixture', version: '1', platform: 'fixture', appIdentity: () => 'reuse-fixture', start: startWith({ actions: { kinds: ['swipe'] }, observe: async () => { captures += 1; return pixelSnapshot(value); }, perform: async () => {
        value = 9;
        if (action === 'failed-scroll') throw new EngineError('OPERATION_TIMEOUT', 'scroll timed out', { retryable: false });
      } }),
    });
    const executor: StepExecutor = {
      name: 'reuse-executor',
      async runStep(context) {
        expect(captures).toBe(1);
        if (action !== 'none') {
          await context.actions.scroll('down').catch(() => undefined);
        }
        const first = await context.observe({ tree: true });
        expect(first.treeUnavailable).toBe(true);
        expect(first.tree).toBeUndefined();
        expect(marker(first.pixels?.data)).toBe(value);
        expect(captures).toBe(action === 'none' ? 1 : 2);
        const second = await context.observe();
        expect(second.revision).not.toBe(first.revision);
        expect(captures).toBe(action === 'none' ? 2 : 3);
        return { status: 'passed', summary: 'observations remained current' };
      },
    };
    const { project, outcome } = await runProject({ 'tests/fallback.e2e.ts': SUITE }, {
      appUrl: 'https://fixture.test',
      config: { tests: 'tests/**/*.e2e.ts', cache: 'read-write', targets: [{ name: 'fixture', engine }], agents: { default: { executor } } },
    });
    try {
      expect(outcome.report.run.errors).toEqual([]);
      expect(outcome.report.run.results[0]?.attempts[0]?.error).toBeUndefined();
      expect(outcome.report.run.results[0]?.status).toBe('passed');
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });
});

const SEMANTIC_SUITE = `import { test, credentials } from 'e2e';
test('vision judgment receives fallback', async ({ agent }) => {
  await agent.assert('the screenshot shows the result', { vision: true });
});
test('tree-only judgment cannot infer absence', async ({ agent }) => {
  await agent.assert('nothing is visible', { vision: false });
});
test('act reads fallback pixels after a secret fill', async ({ agent, screen }) => {
  await screen.getByRole('textbox').fill(credentials.user('member').password);
  await agent.act('read the screenshot');
});
test('judgment reads fallback pixels after a secret fill', async ({ agent, screen }) => {
  await screen.getByRole('textbox').fill(credentials.user('member').password);
  await agent.assert('the screenshot shows the result', { vision: true });
});`;

describe('agent semantic fallback through the engine contract', () => {
  let project: FixtureProject;
  let outcome: RunOutcome;
  const captures: { filled: boolean; options: EngineObserveOptions | undefined }[] = [];

  beforeAll(async () => {
    let filled = false;
    const engine = defineEngine({
      name: 'masked-fixture', version: '1', platform: 'fixture', appIdentity: () => 'masked-fixture',
      start: async () => ({
        launch: async () => {
          filled = false;
          return {
            actions: { kinds: ['fill'] },
            locate: async () => [{ ref: { id: 'password', revision: '' }, role: 'textbox', inputPurpose: 'password', states: { secure: true } }],
            perform: async () => { filled = true; },
            observe: async (options) => {
              captures.push({ filled, options });
              if (options?.pixelFallback !== true) {
                throw new EngineError('OPERATION_TIMEOUT', 'semantic capture timed out', { retryable: false });
              }
              return {
                root: { ref: { id: 'root', revision: '' } },
                location: 'fixture:result',
                viewport: { width: 2, height: 2 },
                treeUnavailable: true,
                pixels: { data: markedPng(1), mediaType: 'image/png', scale: 1 },
              };
            },
            dispose: async () => undefined,
          };
        },
        dispose: async () => undefined,
      }),
    });
    const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read pixels' } }]);
    const judge = installFakeModel(() => judgment(true, 'visible in the screenshot'));
    const result = await runProject({ 'tests/fallback.e2e.ts': SEMANTIC_SUITE }, {
      appUrl: 'https://fixture.test',
      config: {
        tests: 'tests/**/*.e2e.ts',
        targets: [{ name: 'fixture', engine }],
        agents: { default: { model, judge } },
        credentials: { member: { username: 'member', password: 'fixture-secret-value' } },
      },
    });
    project = result.project;
    outcome = result.outcome;
    expect(outcome.report.run.errors).toEqual([]);
  });

  afterAll(() => project?.cleanup());

  it('judges the current screenshot with vision enabled, a secret filled or not', () => {
    for (const title of ['vision judgment receives fallback', 'judgment reads fallback pixels after a secret fill']) {
      expect(resultByTitle(outcome, title).status).toBe('passed');
    }
    expect(fakeCalls).toHaveLength(2);
    for (const call of fakeCalls) {
      expect(call.images).toEqual([{ mediaType: 'image/png', bytes: markedPng(1).byteLength }]);
      expect(call.observation).toContain('semantic capture unavailable');
    }
  });

  it('acts on the fallback screenshot after a secret fill', () => {
    expect(resultByTitle(outcome, 'act reads fallback pixels after a secret fill').status).toBe('passed');
    expect(captures.some((capture) => capture.filled && capture.options?.pixelFallback === true)).toBe(true);
    expect(loopCalls[0]?.imageParts).toBe(1);
  });

  it('stops tree-only judgments before a model call', () => {
    const result = resultByTitle(outcome, 'tree-only judgment cannot infer absence');
    expect(result.status).toBe('failed');
    expect(result.attempts[0]!.error?.message).toContain('timed out');
    assertValidReport(outcome.report);
  });
});
