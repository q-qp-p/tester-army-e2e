import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExecutorActions, ExecutorVerb, ExecutorModelCall, StepExecutorContext } from 'e2e';
import { afterEach, vi } from 'vitest';
import { acp } from '../src/index.ts';
import type { AcpOptions } from '../src/types.ts';

export const AGENT = fileURLToPath(new URL('./fixtures/scripted-agent.ts', import.meta.url));
export const cleanups: (() => void)[] = [];

export function eventually<T>(check: () => T): Promise<T> {
  return vi.waitFor(check, { timeout: 15_000 });
}
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

export function scripted(turns: unknown[][] | Record<string, unknown[]>, extra: Partial<AcpOptions> = {}) {
  const { env, log } = scriptedAgent(turns);
  const executor = acp({
    command: process.execPath,
    args: [AGENT],
    ...extra,
    env: { ...env, ...extra.env },
  });
  return { executor, log };
}

export function scriptedAgent(turns: unknown[][] | Record<string, unknown[]>) {
  const directory = mkdtempSync(join(tmpdir(), 'e2e-acp-test-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const logFile = join(directory, 'agent.jsonl');
  const env = { ACP_SCRIPT: JSON.stringify(turns), ACP_LOG: logFile };
  const log = (): Record<string, unknown>[] => {
    try {
      return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  };
  return { env, log };
}

export function attemptOf() {
  const controller = new AbortController();
  const attempt = { testId: 't', attemptId: 'a', index: 0, signal: controller.signal, memory: new Map<string, unknown>() };
  return { attempt, end: () => controller.abort() };
}

export function context(options: { kind?: 'act' | 'assert'; attempt?: ReturnType<typeof attemptOf>; verbs?: ExecutorVerb[] } = {}) {
  const attempt = options.attempt ?? attemptOf();
  const stepController = new AbortController();
  const signal = stepController.signal;
  const tap = vi.fn<ExecutorActions['tap']>().mockResolvedValue(undefined);
  const typeParam = vi.fn<ExecutorActions['typeParam']>().mockResolvedValue('filled');
  const type = vi.fn<ExecutorActions['type']>().mockResolvedValue(undefined);
  const hover = vi.fn<ExecutorActions['hover']>().mockResolvedValue(undefined);
  const navigate = vi.fn<ExecutorActions['navigate']>().mockResolvedValue(undefined);
  const usage: ExecutorModelCall[] = [];
  const transcripts: string[] = [];
  const ctx = {
    step: { kind: options.kind ?? 'act', index: 0, instruction: 'add a todo', params: { title: 'Buy milk' }, secrets: [] },
    attempt: attempt.attempt,
    signal,
    target: { name: 'web', platform: 'web', verbs: new Set(options.verbs ?? ['tap', 'type', 'navigate']) },
    model: undefined,
    providerOptions: undefined,
    ledger: '',
    agentContext: undefined,
    actions: { tap, type, typeParam, hover, navigate } as unknown as ExecutorActions,
    observe: vi.fn<StepExecutorContext['observe']>().mockImplementation(async (request) => ({
      revision: '1',
      text: '#n1 textbox "Title"\n#n2 button "Add"',
      truncated: false,
      viewport: { width: 800, height: 600 },
      path: '/todos',
      ...(request?.pixels === true
        ? { pixels: { data: new Uint8Array([137, 80, 78, 71]), mediaType: 'image/png' as const, width: 800, height: 600, scale: 1 } }
        : {}),
    })),
    attachTranscript: (text: string) => void transcripts.push(text),
    attachTurns: () => undefined,
    attachScreenshot: async () => 'screenshot',
    budgets: {
      maxActions: 25,
      maxModelCalls: 25,
      remainingMs: () => 60_000,
      actionsUsed: () => 0,
      recordModelCall: (call?: ExecutorModelCall) => void usage.push(call ?? {}),
      runTool: <T>(_call: unknown, body: () => Promise<T>) => body(),
    },
  } as unknown as StepExecutorContext;
  return { ctx, tap, type, typeParam, hover, navigate, usage, transcripts, end: attempt.end, abortStep: (reason: unknown) => stepController.abort(reason) };
}

export const pass = { call: 'complete_step', args: { status: 'passed', summary: 'added' } };

export function withTools(ctx: StepExecutorContext, tools: NonNullable<StepExecutorContext['step']['tools']>, instruction = ctx.step.instruction): StepExecutorContext {
  return { ...ctx, step: { ...ctx.step, instruction, tools } };
}
