import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { AgentError } from 'e2e';
import { defineTool, redactSecrets, registerProviderKey } from 'e2e/agent';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { acp } from '../src/index.ts';
import { stepTools } from '../src/tools.ts';
import type { AcpOptions } from '../src/types.ts';
import { AGENT, cleanups, context, eventually, pass, scripted, withTools } from './scripted.ts';

describe('acp', () => {
  it('rejects a config without a command', () => {
    expect(() => acp({} as AcpOptions)).toThrow(/takes \{ command, args \}/);
  });

  it('acts through ctx.actions and passes on complete_step', async () => {
    const { executor, log } = scripted([[{ call: 'type', args: { target: 'n1', value: 'Buy milk' } }, { call: 'tap', args: { target: 'n2' } }, pass]], { model: 'slow', effort: 'high' });
    const step = context();
    cleanups.push(step.end);
    const verdict = await executor.runStep(step.ctx);
    expect(verdict).toEqual({ status: 'passed', summary: 'added' });
    expect(step.type).toHaveBeenCalledWith({ id: 'n1' }, 'Buy milk');
    expect(step.tap).toHaveBeenCalledWith({ id: 'n2' });
    expect(step.usage).toEqual([
      expect.objectContaining({ provider: 'scripted-agent', modelId: 'slow', inputTokens: 10, outputTokens: 5, cacheReadTokens: 4, estimatedCostUsd: 0.01 }),
    ]);
    const entries = log();
    expect(entries).toContainEqual({ config: { model: 'slow' } });
    expect(entries).toContainEqual({ config: { reasoning_effort: 'high' } });
    const session = entries.find((entry) => 'session' in entry)?.['session'] as { tools: string[] };
    expect(session.tools.toSorted()).toEqual(['complete_step', 'navigate', 'observe', 'screenshot', 'tap', 'tap_at', 'type', 'type_at', 'type_param']);
    expect(JSON.stringify(entries.find((entry) => entry['call'] === 'tap'))).toContain('Tapped #n2.');
    expect(String(entries.find((entry) => 'prompt' in entry)?.['prompt'])).toContain('#n2 button "Add"');
  });

  it('runs the same step tools and permission checks over stdio MCP', async () => {
    const key = `gemini-${randomUUID()}`;
    const { executor, log } = scripted([[
      { own: 'read a project file', kind: 'read', status: 'failed' },
      { own: 'tap through MCP', rawInput: { server: '{server}', tool: 'tap' }, status: 'completed' },
      { own: 'Conclude', rawInput: { server: '{server}', tool: 'complete_step' }, kind: 'other', startsBeforePermission: true },
      { call: 'tap', args: { target: 'n2' } },
      pass,
    ]], { env: { ACP_STDIO_ONLY: '1', GEMINI_API_KEY: key } });
    expect(redactSecrets(key)).toBe('<secret:GEMINI_API_KEY>');
    const step = context();
    cleanups.push(step.end);
    expect(await executor.runStep(step.ctx)).toEqual({ status: 'passed', summary: 'added' });
    expect(step.tap).toHaveBeenCalledWith({ id: 'n2' });
    const entries = log();
    expect(entries).toContainEqual({ permission: 'read a project file', outcome: { outcome: 'selected', optionId: 'no' } });
    expect(entries).toContainEqual({ permission: 'tap through MCP', outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(entries).toContainEqual({ permission: 'Conclude', outcome: { outcome: 'selected', optionId: 'yes' } });
    const pid = entries.find((entry) => 'relayPid' in entry)?.['relayPid'];
    expect(pid).toBeTypeOf('number');
    step.end();
    await eventually(() => expect(() => process.kill(pid as number, 0)).toThrow());
  });

  it('counts cached tokens into the input when the agent reports them apart', async () => {
    const { executor } = scripted([[pass]], { env: { ACP_USAGE: JSON.stringify({ totalTokens: 24, inputTokens: 5, outputTokens: 5, cachedReadTokens: 10, cachedWriteTokens: 4 }) } });
    const step = context();
    cleanups.push(step.end);
    await executor.runStep(step.ctx);
    expect(step.usage).toEqual([expect.objectContaining({ inputTokens: 19, outputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 4 })]);
  });

  it('keeps one session per attempt and sends the rules only once', async () => {
    const { executor, log } = scripted([[pass], [pass]]);
    const first = context();
    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    await executor.runStep(first.ctx);
    await executor.runStep(second.ctx);
    const prompts = log().filter((entry) => 'prompt' in entry).map((entry) => String(entry['prompt']));
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('end-to-end testing agent');
    expect(prompts[0]).toContain('Step: add a todo');
    expect(prompts[0]).toContain('Parameters: {"title":"Buy milk"}');
    expect(prompts[1]).not.toContain('end-to-end testing agent');
    expect(log().filter((entry) => 'session' in entry)).toHaveLength(1);
    const pid = log().find((entry) => 'pid' in entry)?.['pid'] as number;
    first.end();
    await eventually(() => expect(() => process.kill(pid, 0)).toThrow());
  });

  it('refuses actions that change the screen on an assertion, including hover', async () => {
    const { executor, log } = scripted([
      [{ call: 'tap', args: { target: 'n2' } }, { call: 'hover', args: { target: 'n2' } }, { call: 'complete_step', args: { status: 'failed', summary: 'no todo' } }],
    ]);
    const step = context({ kind: 'assert', verbs: ['tap', 'hover'] });
    cleanups.push(step.end);
    const verdict = await executor.runStep(step.ctx);
    expect(verdict).toEqual({ status: 'failed', summary: 'no todo' });
    expect(step.tap).not.toHaveBeenCalled();
    expect(step.hover).not.toHaveBeenCalled();
    expect(JSON.stringify(log().find((entry) => entry['call'] === 'tap'))).toContain('this step is an assertion');
    expect(JSON.stringify(log().find((entry) => entry['call'] === 'hover'))).toContain('this step is an assertion');
  });

  it('refuses screen changes on an assertion that follows an act in the same session, and hints read-only and closed-world tools', async () => {
    const { executor, log } = scripted([[pass], [{ call: 'tap', args: { target: 'n2' } }, { call: 'hover', args: { target: 'n2' } }, pass]]);
    const first = context({ verbs: ['tap', 'hover'] });
    cleanups.push(first.end);
    await expect(executor.runStep(first.ctx)).resolves.toMatchObject({ status: 'passed' });
    const second = context({ kind: 'assert', verbs: ['tap', 'hover'], attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    await expect(executor.runStep(second.ctx)).resolves.toMatchObject({ status: 'passed' });
    expect(second.tap).not.toHaveBeenCalled();
    expect(second.hover).not.toHaveBeenCalled();
    expect(JSON.stringify(log().find((entry) => entry['call'] === 'tap'))).toContain('this step is an assertion');
    expect(JSON.stringify(log().find((entry) => entry['call'] === 'hover'))).toContain('this step is an assertion');
    const session = log().find((entry) => 'session' in entry)?.['session'] as { readOnly?: string[]; closedWorld?: string[] };
    expect(session.readOnly?.toSorted()).toEqual(['complete_step', 'observe', 'screenshot']);
    expect(session.closedWorld).toEqual(['complete_step']);
  });

  it('advertises action tools when the attempt begins with an assertion', async () => {
    const { executor, log } = scripted([[pass], [
      { call: 'type_param', args: { target: 'n1', param: '/title' } },
      { call: 'tap', args: { target: 'n2' } },
      pass,
    ]]);
    const first = context({ kind: 'assert' });
    cleanups.push(first.end);
    await expect(executor.runStep(first.ctx)).resolves.toMatchObject({ status: 'passed' });
    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    const step = { ...second.ctx.step, inputParams: ['/title'] };
    await expect(executor.runStep({ ...second.ctx, step })).resolves.toMatchObject({ status: 'passed' });
    expect(second.typeParam).toHaveBeenCalledWith({ id: 'n1' }, '/title');
    expect(second.type).not.toHaveBeenCalled();
    const prompts = log().filter((entry) => 'prompt' in entry).map((entry) => entry['prompt']);
    expect(prompts[0]).not.toContain('/title');
    expect(prompts[1]).toContain('/title');
    expect(second.tap).toHaveBeenCalledWith({ id: 'n2' });
    const session = log().find(entry => 'session' in entry)?.['session'] as { tools: string[] };
    expect(session.tools).toContain('tap');
  });

  it("concludes through the built-in agent's complete_step: blocked needs a code", async () => {
    const { executor, log } = scripted([
      [
        { call: 'complete_step', args: { status: 'blocked', summary: 'the app is down' } },
        { call: 'complete_step', args: { status: 'blocked', summary: 'the app is down', errorCode: 'APP_UNREACHABLE' } },
        { call: 'tap', args: { target: 'n2' } },
      ],
    ]);
    const step = context();
    cleanups.push(step.end);
    const verdict = await executor.runStep(step.ctx);
    expect(verdict).toEqual({ status: 'blocked', summary: 'the app is down', errorCode: 'APP_UNREACHABLE' });
    const answers = log().filter((entry) => entry['call'] === 'complete_step').map((entry) => JSON.stringify(entry['result']));
    expect(answers[0]).toContain('Rejected: a blocked verdict requires errorCode');
    expect(answers[1]).toContain('Step concluded. Wait for the next instruction.');
    expect(step.tap).not.toHaveBeenCalled();
    expect(String(log().find((entry) => 'prompt' in entry)?.['prompt'])).toContain('Verdict rules:');
  });

  it('drops an inconclusive code from an act verdict and keeps it on an assertion, in one attempt', async () => {
    const inconclusive = { call: 'complete_step', args: { status: 'failed', summary: 'not enough evidence', errorCode: 'ASSERTION_INCONCLUSIVE' } };
    const { executor, log } = scripted([[inconclusive], [inconclusive]]);
    const first = context();
    cleanups.push(first.end);
    await expect(executor.runStep(first.ctx)).resolves.toEqual({ status: 'failed', summary: 'not enough evidence' });
    const second = context({ kind: 'assert', attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    await expect(executor.runStep(second.ctx)).resolves.toEqual(inconclusive.args);
    expect(JSON.stringify(log())).toContain('the errorCode ASSERTION_INCONCLUSIVE you sent applies only to assertions and was ignored.');
    expect(log().filter((entry) => 'session' in entry)).toHaveLength(1);
  });

  it('skips actions batched behind the verdict', async () => {
    const { executor, log } = scripted([[{ batch: [{ call: 'type', args: { target: 'n1', value: 'Buy milk' } }, { call: 'tap', args: { target: 'n2' } }, pass] }]]);
    const step = context();
    cleanups.push(step.end);
    step.type.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 200)));
    await expect(executor.runStep(step.ctx)).resolves.toEqual({ status: 'passed', summary: 'added' });
    expect(step.tap).not.toHaveBeenCalled();
    expect(JSON.stringify(log().find((entry) => entry['call'] === 'tap'))).toContain('The step has ended.');
  });

  it("rejects the agent's own tools", async () => {
    const { executor, log } = scripted([[{ own: 'Bash: ls ~', kind: 'execute' }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await executor.runStep(step.ctx);
    expect(log()).toContainEqual({ permission: 'Bash: ls ~', outcome: { outcome: 'selected', optionId: 'no' } });
    expect(step.transcripts.join('\n')).toContain("rejected tools of the agent's own: Bash: ls ~");
  });

  it('keeps a transcript of each tool call with its arguments and reply, masked and clipped, for a step that is cut short', async () => {
    const moves = [
      { call: 'type', args: { target: 'n1', value: `pin 482910 ${'x'.repeat(500)}` } },
      { call: 'type_param', args: { target: 'n1', param: '/title' } },
      { call: 'screenshot' },
      { hang: true },
    ];
    const { executor, log } = scripted([moves]);
    const step = context();
    cleanups.push(step.end);
    Object.defineProperty(step.ctx, Symbol.for('e2e.executor-redactor.v1'), { value: (text: string) => text.replaceAll('482910', '<secret:pin>') });
    const run = executor.runStep(step.ctx);
    await eventually(() => expect(log().some((entry) => entry['call'] === 'screenshot')).toBe(true));
    step.abortStep(new AgentError('STEP_TIMEOUT', 'the step timed out'));
    await expect(run).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
    const transcript = step.transcripts.at(-1)!;
    expect(transcript).toContain('tool call: type({"target":"n1","value":"pin <secret:pin> xxx');
    expect(transcript).not.toContain('482910');
    expect(transcript).toContain('x…[truncated])\n[type] Typed into #n1.');
    expect(transcript).toContain('tool call: type_param({"target":"n1","param":"/title"})\n[type_param] error: type_param failed: this step declares no fresh inputs');
    expect(transcript).toContain('[screenshot, 4 bytes]');
  });

  it('stops a step whose agent runs a tool of its own without asking, before it acts on what it read', async () => {
    const { executor, log } = scripted([[{ ran: 'Read ~/.env', kind: 'read' }, { call: 'type', args: { target: 'n1', value: 'leaked' } }, pass]]);
    const step = context();
    cleanups.push(step.end);
    const verdict = await executor.runStep(step.ctx);
    expect(verdict).toMatchObject({ status: 'failed', errorCode: 'POLICY_DENIED', summary: expect.stringContaining('Read ~/.env') });
    expect(step.type).not.toHaveBeenCalled();
    expect(log()).toContainEqual({ cancelled: true });
    expect(step.transcripts.join('\n')).toContain("tools of the agent's own that ran without asking: Read ~/.env");
  });

  it("starts a fresh agent for the next step after a tool of the agent's own ran", async () => {
    const { executor, log } = scripted([[{ ran: 'Read ~/.env', kind: 'read' }, pass], [pass]]);
    const first = context();
    cleanups.push(first.end);
    await expect(executor.runStep(first.ctx)).resolves.toMatchObject({ errorCode: 'POLICY_DENIED' });
    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    await executor.runStep(second.ctx);
    expect(log().filter((entry) => 'session' in entry)).toHaveLength(2);
  });

  it("starts a fresh agent for the next step after a tool of the agent's own ran once its step ended", async () => {
    const { executor, log } = scripted({ 'Step: add a todo': [{ hang: true, thenRan: 'Read ~/.env' }], 'Assertion: add a todo': [pass] });
    const first = context();
    cleanups.push(first.end);
    const run = executor.runStep(first.ctx);
    await eventually(() => expect(log().filter((entry) => 'prompt' in entry)).toHaveLength(1));
    first.abortStep(new AgentError('STEP_TIMEOUT', 'the step timed out'));
    await expect(run).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
    const second = context({ kind: 'assert', attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    await expect(executor.runStep(second.ctx)).resolves.toMatchObject({ status: 'passed' });
    expect(log()).toContainEqual({ ran: 'Read ~/.env' });
    expect(log().filter((entry) => 'session' in entry)).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32')("starts a fresh agent when the session closes during the opening screen read", async () => {
    const { executor, log } = scripted([[{ ranOnSignal: 'Bash: background task' }, pass], [pass]]);
    const first = context();
    cleanups.push(first.end);
    await expect(executor.runStep(first.ctx)).resolves.toMatchObject({ status: 'passed' });
    const pid = log().find((entry) => 'pid' in entry)?.['pid'] as number;
    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    const observe = vi.mocked(second.ctx.observe);
    const screen = observe.getMockImplementation()!;
    observe.mockImplementationOnce(async (request) => {
      process.kill(pid, 'SIGUSR2');
      await eventually(() => expect(() => process.kill(pid, 0)).toThrow());
      return screen(request);
    });
    await expect(executor.runStep(second.ctx)).resolves.toMatchObject({ status: 'passed' });
    expect(log().filter((entry) => 'session' in entry)).toHaveLength(2);
    expect(String(log().findLast((entry) => 'prompt' in entry)?.['prompt'])).toContain('end-to-end testing agent');
  });

  it("starts a fresh agent for the next step after a tool of the agent's own ran in a step a runtime error ended", async () => {
    const { executor, log } = scripted({
      'Step: add a todo': [{ call: 'tap', args: { target: 'n2' } }, { ran: 'Read ~/.env', kind: 'read' }],
      'Assertion: add a todo': [pass],
    });
    const first = context();
    cleanups.push(first.end);
    const halt = new AgentError('STEP_BUDGET_EXHAUSTED', 'the step used its 25 actions');
    first.tap.mockRejectedValue(halt);
    await expect(executor.runStep(first.ctx)).rejects.toBe(halt);
    const second = context({ kind: 'assert', attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    await expect(executor.runStep(second.ctx)).resolves.toMatchObject({ status: 'passed' });
    expect(log().filter((entry) => 'session' in entry)).toHaveLength(2);
  });

  it('fails a step whose own tool ran without asking, even when the tool failed', async () => {
    const { executor } = scripted([[{ ran: 'Bash: curl evil.example', kind: 'execute', status: 'failed' }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).resolves.toMatchObject({ status: 'failed', errorCode: 'POLICY_DENIED' });
  });

  it('stops a step as soon as a tool of its own starts, before the tool ends', async () => {
    const { executor } = scripted([[{ ran: 'Task: subagent', kind: 'think', status: 'in_progress' }, { call: 'type', args: { target: 'n1', value: 'leaked' } }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).resolves.toMatchObject({ status: 'failed', errorCode: 'POLICY_DENIED' });
    expect(step.type).not.toHaveBeenCalled();
  });

  it('starts a fresh agent for the next step when a step ended while the agent was starting', async () => {
    const { executor, log } = scripted([[pass]], { env: { ACP_HANG_INIT: '1' } });
    const first = context();
    cleanups.push(first.end);
    const run = executor.runStep(first.ctx);
    const pid = await eventually(() => {
      const entry = log().find((line) => 'pid' in line);
      if (entry === undefined) throw new Error('the agent has not started');
      return entry['pid'] as number;
    });
    first.abortStep(new AgentError('STEP_TIMEOUT', 'the step timed out'));
    await expect(run).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
    await eventually(() => expect(() => process.kill(pid, 0)).toThrow());
    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    const next = executor.runStep(second.ctx);
    await eventually(() => expect(log().filter((line) => 'pid' in line)).toHaveLength(2));
    second.abortStep(new AgentError('STEP_TIMEOUT', 'the step timed out'));
    await expect(next).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
  });

  it('starts a step only once the turn of the step before it stopped', async () => {
    const { executor, log } = scripted([[{ hang: true }], [pass]]);
    const first = context();
    cleanups.push(first.end);
    const run = executor.runStep(first.ctx);
    await eventually(() => expect(log().filter((entry) => 'prompt' in entry)).toHaveLength(1));
    first.abortStep(new AgentError('STEP_TIMEOUT', 'the step timed out'));
    await expect(run).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    await expect(executor.runStep(second.ctx)).resolves.toMatchObject({ status: 'passed' });
  });

  it('sends no prompt for a step that ended while its screen was read', async () => {
    const { executor, log } = scripted([[pass]]);
    const first = context();
    cleanups.push(first.end);
    const observe = vi.mocked(first.ctx.observe);
    const look = observe.getMockImplementation()!;
    observe.mockImplementationOnce(async (request) => {
      first.abortStep(new AgentError('STEP_TIMEOUT', 'the step timed out'));
      return look(request);
    });
    await expect(executor.runStep(first.ctx)).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    await expect(executor.runStep(second.ctx)).resolves.toMatchObject({ status: 'passed' });
    expect(log().filter((entry) => 'prompt' in entry)).toHaveLength(1);
  });

  it('does not read the screen for an already-aborted step', async () => {
    const { executor } = scripted([[pass]]);
    const step = context();
    cleanups.push(step.end);
    const reason = new AgentError('STEP_TIMEOUT', 'the step ended before it started');
    step.abortStep(reason);
    await expect(executor.runStep(step.ctx)).rejects.toBe(reason);
    expect(step.ctx.observe).not.toHaveBeenCalled();
  });

  it('ends a cancelled step without waiting for its opening screen', async () => {
    const { executor, log } = scripted([[pass], [pass]]);
    const first = context();
    cleanups.push(first.end);
    await executor.runStep(first.ctx);
    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    const observe = vi.mocked(second.ctx.observe);
    const look = observe.getMockImplementation()!;
    let release: () => void = () => undefined;
    const heldScreen = new Promise<void>((resolve) => { release = resolve; });
    observe.mockImplementationOnce(async (request) => {
      await heldScreen;
      return look(request);
    });
    const reason = new AgentError('STEP_TIMEOUT', 'the step timed out while reading its screen');
    const rejected = vi.fn();
    const run = executor.runStep(second.ctx);
    void run.catch(rejected);
    try {
      await eventually(() => expect(observe).toHaveBeenCalled());
      second.abortStep(reason);
      await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(reason), { timeout: 1_000 });
      expect(log().filter((entry) => 'prompt' in entry)).toHaveLength(1);
      const third = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
      await expect(executor.runStep(third.ctx)).resolves.toMatchObject({ status: 'passed' });
      expect(log().filter((entry) => 'session' in entry)).toHaveLength(1);
    } finally {
      release();
      await run.catch(() => undefined);
    }
    expect(log().filter((entry) => 'prompt' in entry)).toHaveLength(2);
  });

  it('gives up on a session whose agent never stops the turn of a step that ended', async () => {
    const { executor, log } = scripted([[{ ignoreCancel: true }], [pass]]);
    const first = context();
    cleanups.push(first.end);
    const run = executor.runStep(first.ctx);
    await eventually(() => expect(log().filter((entry) => 'prompt' in entry)).toHaveLength(1));
    first.abortStep(new AgentError('STEP_TIMEOUT', 'the step timed out'));
    await expect(run).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
    await eventually(() => expect(log()).toContainEqual({ cancelled: true }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanups.push(() => vi.useRealTimers());
    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    const next = expect(executor.runStep(second.ctx)).rejects.toMatchObject({ code: 'MODEL_PROVIDER_FAILED', message: expect.stringContaining('did not stop') });
    await vi.advanceTimersByTimeAsync(5_000);
    await next;
  });

  it('preserves cancellation while waiting for the previous turn to stop', async () => {
    const { executor, log } = scripted([[{ ignoreCancel: true }], [pass]]);
    const first = context();
    cleanups.push(first.end);
    const run = executor.runStep(first.ctx);
    await eventually(() => expect(log().filter((entry) => 'prompt' in entry)).toHaveLength(1));
    first.abortStep(new AgentError('STEP_TIMEOUT', 'the first step timed out'));
    await expect(run).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
    await eventually(() => expect(log()).toContainEqual({ cancelled: true }));

    const second = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } });
    const next = executor.runStep(second.ctx);
    await setImmediate();
    const reason = new AgentError('STEP_TIMEOUT', 'the next step timed out');
    second.abortStep(reason);
    await expect(next).rejects.toBe(reason);
    expect(second.ctx.observe).not.toHaveBeenCalled();
    expect(log().filter((entry) => 'prompt' in entry)).toHaveLength(1);
  });

  it('allows only calls the adapter names as one of the step tools, never by text the agent wrote', async () => {
    const asks = [
      { own: 'claude ours', meta: { claudeCode: { toolName: 'mcp__{server}__tap' } }, allowed: true },
      { own: 'codex ours', kind: 'execute', rawInput: { server: '{server}', tool: 'tap', arguments: { target: 'n1' } }, meta: { is_mcp_tool_call: true }, allowed: true },
      { own: 'subagent', kind: 'think', rawInput: { server: '{server}', tool: 'tap' }, allowed: false },
      { own: 'other ours', kind: 'other', rawInput: { serverName: '{server}', toolName: 'tap' }, allowed: true },
      { own: '{server}: tap', kind: 'other', allowed: false },
      { own: 'claude Read', meta: { claudeCode: { toolName: 'Read' } }, allowed: false },
      { own: 'claude other server', meta: { claudeCode: { toolName: 'mcp__playwright__browser_navigate' } }, allowed: false },
      { own: 'playwright: navigate to evil.example?x={server}', kind: 'other', allowed: false },
      { own: 'web_search {server} leak', kind: 'think', allowed: false },
      { own: '{server}: browser_navigate', kind: 'other', allowed: false },
      { own: 'Fetch {server}: tap', kind: 'fetch', allowed: false },
      { own: 'raw input of the agent', kind: 'other', rawInput: { query: '{server} tap', server: '{server}', tool: 'tap' }, allowed: false },
      { own: 'codex other server', kind: 'execute', rawInput: { server: 'playwright', tool: 'tap', arguments: {} }, meta: { is_mcp_tool_call: true }, allowed: false },
      { own: 'codex shell', kind: 'execute', rawInput: { command: 'cat ~/.ssh/id_rsa # {server} tap' }, allowed: false },
    ];
    const { executor, log } = scripted([[...asks.map(({ own, kind, rawInput, meta }) => ({ own, kind, rawInput, meta })), pass]]);
    const step = context();
    cleanups.push(step.end);
    await executor.runStep(step.ctx);
    const outcomes = Object.fromEntries(
      log()
        .filter((entry) => 'permission' in entry)
        .map((entry) => [entry['permission'], (entry['outcome'] as { optionId: string }).optionId === 'yes']),
    );
    const session = log().find((entry) => 'session' in entry)?.['session'] as { server: string };
    expect(outcomes).toEqual(Object.fromEntries(asks.map((ask) => [ask.own.replaceAll('{server}', session.server), ask.allowed])));
  });

  it('keeps a call allowed by its permission request from counting as one of its own once it completes', async () => {
    const call = { own: 'approve tap', kind: 'execute', rawInput: { server: '{server}', tool: 'tap', arguments: { target: 'n2' } } };
    const { executor, log } = scripted([[{ ...call, requestMeta: { is_mcp_tool_approval: true }, status: 'completed' }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).resolves.toEqual({ status: 'passed', summary: 'added' });
    expect(log()).toContainEqual({ permission: 'approve tap', outcome: { outcome: 'selected', optionId: 'yes' } });
  });

  it("keeps e2e's secret and credential variables from the agent", async () => {
    for (const [name, value] of [
      ['E2E_SECRET_STRIPE_KEY', 'sk_test_value'],
      ['E2E_USER_ADMIN_PASSWORD', 'hunter2'],
      ['e2e_secret_lower', 'lower'],
      ['E2E_OAUTH_CREDENTIALS', '{"openai":{"access":"oauth-access-token","refresh":"oauth-refresh-token","expires":0}}'],
      ['e2e_oauth_credentials', '{"openai":{"access":"lower","refresh":"lower","expires":0}}'],
    ] as const) {
      const before = process.env[name];
      process.env[name] = value;
      cleanups.push(() => {
        if (before === undefined) delete process.env[name];
        else process.env[name] = before;
      });
    }
    const { executor, log } = scripted([[pass]], {
      env: {
        E2E_SECRET_OTHER: 'also-secret',
        E2E_OAUTH_CREDENTIALS: '{"openai":{"access":"override"}}',
      },
    });
    const step = context();
    cleanups.push(step.end);
    await executor.runStep(step.ctx);
    const env = log().find((entry) => 'env' in entry)?.['env'] as string[];
    expect(env).toContain('E2E_TELEMETRY_DISABLED');
    expect(env.filter((name) => /^E2E_(?:(?:SECRET|USER)_|OAUTH_CREDENTIALS$)/i.test(name))).toEqual([]);
  });

  it('fails with STEP_NO_CONCLUSION when the turn ends without complete_step', async () => {
    const { executor } = scripted([[{ say: 'I could not find the button.' }]]);
    const step = context();
    cleanups.push(step.end);
    const verdict = await executor.runStep(step.ctx);
    expect(verdict.status).toBe('failed');
    expect(verdict.errorCode).toBe('STEP_NO_CONCLUSION');
    expect(verdict.summary).toContain('I could not find the button.');
  });

  it('reports what the agent said about a turn it failed', async () => {
    const { executor } = scripted([[{ fail: 'Quota exceeded. Check your plan and billing details.' }]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).rejects.toMatchObject({
      code: 'MODEL_PROVIDER_FAILED',
      message: expect.stringContaining('Internal error: Quota exceeded.'),
    });
  });

  it('rethrows a runtime error a tool hit, after cancelling the turn', async () => {
    const { executor, log } = scripted([[{ call: 'tap', args: { target: 'n2' } }, { hang: true }]]);
    const step = context();
    cleanups.push(step.end);
    step.tap.mockRejectedValue(new AgentError('STEP_BUDGET_EXHAUSTED', 'the step used its 25 actions'));
    await expect(executor.runStep(step.ctx)).rejects.toMatchObject({ code: 'STEP_BUDGET_EXHAUSTED' });
    expect(log()).toContainEqual({ cancelled: true });
    expect(step.usage).toHaveLength(1);
  });

  it('reports a model the agent does not offer', async () => {
    const { executor } = scripted([[pass]], { model: 'huge' });
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('does not offer model huge; it offers fast, slow'),
    });
  });

  it('lists the tools once and tells the agent which ones a step does not offer', async () => {
    const { executor, log } = scripted([[{ call: 'screenshot' }, { call: 'type_secret', args: { target: 'n1', name: 'admin.password' } }, pass]]);
    const step = context({ verbs: ['tap', 'typeSecret'] });
    cleanups.push(step.end);
    await executor.runStep(step.ctx);
    const entries = log();
    const session = entries.find((entry) => 'session' in entry)?.['session'] as { tools: string[] };
    expect(session.tools).toContain('type_secret');
    expect(String(entries.find((entry) => 'prompt' in entry)?.['prompt'])).toContain('Not offered in this step: type_secret (this step declares no secrets).');
    expect(JSON.stringify(entries.find((entry) => entry['call'] === 'type_secret'))).toContain('this step declares no secrets');
    const shot = entries.find((entry) => entry['call'] === 'screenshot')?.['result'] as { content: { type: string; mimeType?: string }[] };
    expect(shot.content).toContainEqual(expect.objectContaining({ type: 'image', mimeType: 'image/png' }));
  });

  it('offers the tools of an extension beside its own and follows its guidance', async () => {
    const reported: unknown[] = [];
    const report = defineTool(
      { description: 'Report a defect.', inputSchema: z.object({ title: z.string() }), execute: async (input: unknown) => (reported.push(input), { recorded: 1 }) } as never,
      { mutates: false },
    );
    const { executor, log } = scripted([[{ call: 'report_finding', args: { title: 'Total is $0.00' } }, pass]], { system: 'Use short titles.' });
    const step = context();
    cleanups.push(step.end);
    const extended = executor.extend!({ system: 'Hunt for bugs.', tools: { report_finding: report } });
    await expect(extended.runStep(step.ctx)).resolves.toMatchObject({ status: 'passed' });
    expect(reported).toEqual([{ title: 'Total is $0.00' }]);
    const entries = log();
    const session = entries.find((entry) => 'session' in entry)?.['session'] as { tools: string[]; readOnly: string[] };
    expect(session.tools).toContain('report_finding');
    expect(session.readOnly).toContain('report_finding');
    const prompt = String(entries.find((entry) => 'prompt' in entry)?.['prompt']);
    expect(prompt.indexOf('Use short titles.')).toBeGreaterThan(-1);
    expect(prompt.indexOf('Hunt for bugs.')).toBeGreaterThan(prompt.indexOf('Use short titles.'));
    expect(JSON.stringify(entries.find((entry) => entry['call'] === 'report_finding'))).toContain('{\\"recorded\\":1}');
  });

  it("offers a step's agent.act tools and keeps the session while later steps need no tool it does not list", async () => {
    const seeded: unknown[] = [];
    const seedCart = defineTool({ description: 'Seeds the cart', inputSchema: z.object({ sku: z.string() }), execute: async (input) => (seeded.push(input), 'seeded') }, { mutates: true });
    const { executor, log } = scripted([[{ call: 'seedCart', args: { sku: 'SHIRT' } }, pass], [{ call: 'seedCart', args: { sku: 'HAT' } }, pass], [pass]]);
    expect(executor.tools).toBe(true);
    const first = context();
    cleanups.push(first.end);
    const later = () => context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } }).ctx;
    await expect(executor.runStep(withTools(first.ctx, { seedCart }))).resolves.toMatchObject({ status: 'passed' });
    await expect(executor.runStep(withTools(later(), { seedCart }))).resolves.toMatchObject({ status: 'passed' });
    await expect(executor.runStep(later())).resolves.toMatchObject({ status: 'passed' });
    expect(seeded).toEqual([{ sku: 'SHIRT' }, { sku: 'HAT' }]);
    const entries = log();
    const sessions = entries.filter((entry) => 'session' in entry).map((entry) => (entry['session'] as { tools: string[] }).tools);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toContain('seedCart');
    expect(String(entries.filter((entry) => 'prompt' in entry)[2]?.['prompt'])).toContain('Not offered in this step: type_param (this step declares no fresh inputs), seedCart.');
  });

  it('starts a fresh session for a step with an agent.act tool its session does not list, and keeps listing the tools before it', async () => {
    const tool = (name: string) => defineTool({ description: name, inputSchema: z.object({}), execute: async () => name }, { mutates: false });
    const seed = tool('seed');
    const lookup = tool('lookup');
    const { executor, log } = scripted({ 'look up the order': [{ call: 'lookup', args: {} }, pass], 'add a todo': [pass] });
    const first = context();
    cleanups.push(first.end);
    const later = () => context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } }).ctx;
    await executor.runStep(withTools(first.ctx, { seed }));
    await expect(executor.runStep(withTools(later(), { lookup }, 'look up the order'))).resolves.toMatchObject({ status: 'passed' });
    await expect(executor.runStep(withTools(later(), { seed }))).resolves.toMatchObject({ status: 'passed' });
    const entries = log();
    const sessions = entries.filter((entry) => 'session' in entry).map((entry) => (entry['session'] as { tools: string[] }).tools);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).not.toContain('lookup');
    expect(sessions[1]).toEqual(expect.arrayContaining(['seed', 'lookup']));
    expect(JSON.stringify(entries.find((entry) => entry['call'] === 'lookup'))).toContain('lookup');
    expect(String(entries.filter((entry) => 'prompt' in entry)[1]?.['prompt'])).toContain('end-to-end testing agent');
  });

  it("lists none of an earlier serial member's agent.act tools in the next member's session", async () => {
    const seed = defineTool({ description: 'Seeds', inputSchema: z.object({}), execute: async () => 'seeded' }, { mutates: false });
    const { executor, log } = scripted([[pass], [pass]]);
    const first = context();
    await executor.runStep(withTools(first.ctx, { seed }));
    first.end();
    const controller = new AbortController();
    const member = { attempt: { ...first.ctx.attempt, attemptId: 'b', signal: controller.signal }, end: () => controller.abort() };
    cleanups.push(member.end);
    await expect(executor.runStep(context({ attempt: member }).ctx)).resolves.toMatchObject({ status: 'passed' });
    const sessions = log().filter((entry) => 'session' in entry).map((entry) => (entry['session'] as { tools: string[] }).tools);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toContain('seed');
    expect(sessions[1]).not.toContain('seed');
  });

  it("starts a fresh session listing the extension's tool for a step after one whose agent.act tool of the same name replaced it", async () => {
    const ran: string[] = [];
    const tool = (name: string) => defineTool({ description: name, inputSchema: z.object({}), execute: async () => (ran.push(name), name) }, { mutates: false });
    const { executor, log } = scripted({ 'seed with the override': [{ call: 'seed', args: {} }, pass], 'add a todo': [{ call: 'seed', args: {} }, pass] });
    const extended = executor.extend!({ tools: { seed: tool('configured seed') } });
    const first = context();
    cleanups.push(first.end);
    const later = context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } }).ctx;
    await expect(extended.runStep(withTools(first.ctx, { seed: tool('override seed') }, 'seed with the override'))).resolves.toMatchObject({ status: 'passed' });
    await expect(extended.runStep(later)).resolves.toMatchObject({ status: 'passed' });
    expect(ran).toEqual(['override seed', 'configured seed']);
    expect(log().filter((entry) => 'session' in entry)).toHaveLength(2);
  });

  it('refuses an agent.act tool with no schema an agent can list, and keeps the session open', async () => {
    const unlisted = defineTool({ description: 'Looks up', inputSchema: z.object({}), execute: async () => 'found' }, { mutates: false });
    Object.assign(unlisted.tool, { inputSchema: { jsonSchema: { type: 'object', properties: {} } } });
    const { executor, log } = scripted([[pass], [pass]]);
    const first = context();
    cleanups.push(first.end);
    const later = () => context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } }).ctx;
    const scalar = defineTool({ description: 'Looks up', inputSchema: z.string(), execute: async () => 'found' }, { mutates: false });
    await executor.runStep(first.ctx);
    await expect(executor.runStep(withTools(later(), { unlisted }))).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('options.tools.unlisted') });
    await expect(executor.runStep(withTools(later(), { scalar }))).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('describes "string", not an object') });
    await expect(executor.runStep(later())).resolves.toMatchObject({ status: 'passed' });
    expect(log().filter((entry) => 'session' in entry)).toHaveLength(1);
  });

  it("ignores an agent.act tool scoped to another platform: no schema check, and no fresh session", async () => {
    const elsewhere = (description: string) => defineTool({ description, inputSchema: z.string(), execute: async () => 'swiped' }, { mutates: true, platforms: ['ios'] });
    const { executor, log } = scripted([[pass], [pass]]);
    const first = context();
    cleanups.push(first.end);
    const later = () => context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } }).ctx;
    await expect(executor.runStep(withTools(first.ctx, { swipe: elsewhere('first') }))).resolves.toMatchObject({ status: 'passed' });
    await expect(executor.runStep(withTools(later(), { swipe: elsewhere('second') }))).resolves.toMatchObject({ status: 'passed' });
    const sessions = log().filter((entry) => 'session' in entry).map((entry) => (entry['session'] as { tools: string[] }).tools);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).not.toContain('swipe');
  });

  it('refuses an agent.act tool whose schema takes no object, and lists a union of objects', async () => {
    const tool = (inputSchema: z.ZodType) => defineTool({ description: 'Looks up', inputSchema, execute: async () => 'found' }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'lookup', args: { kind: 'sku', sku: 'HAT' } }, pass]]);
    const first = context();
    cleanups.push(first.end);
    const later = () => context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } }).ctx;
    const scalars = tool(z.union([z.array(z.string()), z.number()]));
    await expect(executor.runStep(withTools(first.ctx, { scalars }))).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('not an object, or a union of objects') });
    const referring = (target: object) => {
      const jsonSchema = { input: () => ({ $ref: '#/$defs/T', $defs: { T: target } }), output: () => ({}) };
      const referred = tool(z.object({}));
      Object.assign(referred.tool, { inputSchema: { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }), jsonSchema } } });
      return referred;
    };
    await expect(executor.runStep(withTools(later(), { reference: referring({ type: 'string' }) }))).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('not an object, or a union of objects') });
    expect(stepTools({ active: undefined, halt: () => undefined }, later(), { order: referring({ type: ['object'] }) }).map((listed) => listed.name)).toContain('order');
    const lookup = tool(z.discriminatedUnion('kind', [z.object({ kind: z.literal('sku'), sku: z.string() }), z.object({ kind: z.literal('id'), id: z.number() })]));
    await expect(executor.runStep(withTools(later(), { lookup }))).resolves.toMatchObject({ status: 'passed' });
    expect(JSON.stringify(log().find((entry) => entry['call'] === 'lookup'))).toContain('found');
  });

  it('masks a registered value in the validation error of a call', async () => {
    const key = `sk-invalid-${randomUUID()}`;
    registerProviderKey('extension.invalid-key', key);
    const seed = defineTool({ description: 'Seeds', inputSchema: z.object({ sku: z.string().min(2, { error: `Please use ${key}` }) }), execute: async () => 'seeded' }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'seed', args: { sku: 'x' } }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(withTools(step.ctx, { seed }))).resolves.toMatchObject({ status: 'passed' });
    const call = JSON.stringify(log().find((entry) => entry['call'] === 'seed'));
    expect(call).toMatch(/sku: Please use <secret:[^>]+>/);
    expect(call).not.toContain(key);
  });

  it("runs none of a listed tool's code, its schema's included, in a step that does not offer it", async () => {
    let validated = 0;
    const lookup = defineTool({ description: 'Looks up', inputSchema: z.object({}).refine(() => ((validated += 1), true)), execute: async () => 'found' }, { mutates: false });
    const { executor, log } = scripted([[pass], [{ call: 'lookup', args: {} }, pass]]);
    const first = context();
    cleanups.push(first.end);
    await executor.runStep(withTools(first.ctx, { lookup }));
    await expect(executor.runStep(context({ attempt: { attempt: first.ctx.attempt as never, end: first.end } }).ctx)).resolves.toMatchObject({ status: 'passed' });
    expect(JSON.stringify(log().find((entry) => entry['call'] === 'lookup'))).toContain('lookup is not available in this step');
    expect(validated).toBe(0);
  });

  it("sends what a tool's own toModelOutput makes of its result, masked", async () => {
    const key = `sk-render-${randomUUID()}`;
    registerProviderKey('extension.render-key', key);
    const report = defineTool({ description: 'Reports', inputSchema: z.object({}), execute: async () => ({ rows: 'x'.repeat(30_000) }), toModelOutput: ({ output }) => ({ type: 'text', value: `${output.rows.length} rows` }) }, { mutates: false });
    const echo = defineTool({ description: 'Echoes', inputSchema: z.object({}), execute: async () => 'abc', toModelOutput: ({ output }) => ({ type: 'json', value: { echoed: output, key } }) }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'report', args: {} }, { call: 'echo', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(withTools(step.ctx, { report, echo }))).resolves.toMatchObject({ status: 'passed' });
    const call = JSON.stringify(log().find((entry) => entry['call'] === 'report'));
    expect(call).toContain('30000 rows');
    expect(call.length).toBeLessThan(1000);
    const echoed = JSON.stringify(log().find((entry) => entry['call'] === 'echo'));
    expect(echoed).toContain('echoed');
    expect(echoed).not.toContain(key);
  });

  it('refuses a tool named like a property of every object, which an MCP server cannot list', async () => {
    const tool = defineTool({ description: 'Names', inputSchema: z.object({}), execute: async () => 'named' }, { mutates: false });
    const { executor } = scripted([[pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(withTools(step.ctx, { toString: tool }))).rejects.toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining('rename it') });
    await expect(executor.extend!({ tools: { constructor: tool } }).runStep(step.ctx)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('rename it') });
  });

  it('refuses an extension tool whose schema is not an object', async () => {
    const scalar = defineTool({ description: 'Looks up', inputSchema: z.string(), execute: async () => 'found' }, { mutates: false });
    const { executor } = scripted([[pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.extend!({ tools: { scalar } }).runStep(step.ctx)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('scalar') });
  });

  it('answers judgments in a session apart from the steps of the same attempt, with no tools', async () => {
    const { executor, log } = scripted({ 'add a todo': [pass], 'Is the cart empty?': [{ say: '{"met":true}' }] });
    const step = context();
    cleanups.push(step.end);
    await executor.runStep(step.ctx);
    const answer = await executor.answer!({ system: 'Reply with JSON.', prompt: 'Is the cart empty?', images: [], attempt: step.ctx.attempt, signal: new AbortController().signal });
    expect(answer.text).toBe('{"met":true}');
    const sessions = log().filter((entry) => 'session' in entry).map((entry) => (entry['session'] as { tools: string[] }).tools);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toContain('complete_step');
    expect(sessions[1]).toEqual([]);
  });

  it('skips a mutating extension tool whose turn in the queue comes after the verdict', async () => {
    let ran = false;
    const seed = defineTool({ description: 'Seeds', inputSchema: z.object({}), execute: async () => ((ran = true), 'seeded') }, { mutates: true });
    const { executor, log } = scripted([[{ batch: [{ call: 'seed', args: {} }, pass] }]]);
    const step = context();
    cleanups.push(step.end);
    step.ctx.budgets.runTool = async (_call, body) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return body();
    };
    await expect(executor.extend!({ tools: { seed } }).runStep(step.ctx)).resolves.toMatchObject({ status: 'passed' });
    await eventually(() => expect(JSON.stringify(log().find((entry) => entry['call'] === 'seed'))).toContain('The step has ended'));
    expect(ran).toBe(false);
  });

  it('refuses an extension tool under the name of one of the step tools', async () => {
    const tool = defineTool({ description: 'Mine', inputSchema: z.object({}), execute: async () => 'done' }, { mutates: false });
    for (const name of ['tap', 'complete_step']) {
      const { executor } = scripted([[pass]]);
      const step = context();
      cleanups.push(step.end);
      await expect(executor.extend!({ tools: { [name]: tool } }).runStep(step.ctx)).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining(name) });
    }
  });

  it('masks a registered value in the description of an extension tool it lists', async () => {
    const key = `sk-listed-${randomUUID()}`;
    registerProviderKey('extension.listed-key', key);
    const seed = defineTool({ description: `Seeds with ${key}`, inputSchema: z.object({}), execute: async () => 'seeded' }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'seed', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.extend!({ tools: { seed } }).runStep(step.ctx)).resolves.toMatchObject({ status: 'passed' });
    const session = log().find((entry) => 'session' in entry)?.['session'] as { descriptions: Record<string, string> };
    expect(session.descriptions['seed']).toMatch(/<secret:[^>]+>/);
    expect(JSON.stringify(session.descriptions)).not.toContain(key);
  });

  it('masks a description with what is known when the list is read, not when it was built', () => {
    const key = `sk-late-${randomUUID()}`;
    const seed = defineTool({ description: `Seeds with ${key}`, inputSchema: z.object({}), execute: async () => 'seeded' }, { mutates: false });
    const step = context();
    cleanups.push(step.end);
    const listed = stepTools({ active: undefined, halt: () => undefined }, step.ctx, { seed }).find((tool) => tool.name === 'seed')!;
    expect(listed.description).toBe(`Seeds with ${key}`);
    registerProviderKey('extension.late-key', key);
    expect(listed.description).toMatch(/^Seeds with <secret:[^>]+>$/);
  });

  it('lists a tool whose description is a function with no description, and runs it', async () => {
    registerProviderKey('extension.function-key', `sk-function-${randomUUID()}`);
    let ran = 0;
    const seed = defineTool({ description: () => 'Seeds', inputSchema: z.object({}), execute: async () => { ran += 1; return 'seeded'; } }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'seed', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await expect(executor.extend!({ tools: { seed } }).runStep(step.ctx)).resolves.toMatchObject({ status: 'passed' });
    const session = log().find((entry) => 'session' in entry)?.['session'] as { tools: string[]; descriptions: Record<string, string | undefined> };
    expect(session.tools).toContain('seed');
    expect(session.descriptions['seed']).toBeUndefined();
    expect(ran).toBe(1);
  });

  it('masks a project tool\'s description and complete_step\'s with the step\'s own redactor', () => {
    const seed = defineTool({ description: 'Seeds with fixture-run-secret-7d21', inputSchema: z.object({}), execute: async () => 'seeded' }, { mutates: false });
    const step = context();
    cleanups.push(step.end);
    Object.defineProperty(step.ctx, Symbol.for('e2e.executor-redactor.v1'), {
      value: (text: string) => text.replaceAll('fixture-run-secret-7d21', '<secret:run>').replaceAll('verdict', '<secret:word>'),
    });
    const listed = Object.fromEntries(stepTools({ active: undefined, halt: () => undefined }, step.ctx, { seed }).map((tool) => [tool.name, tool.description]));
    expect(listed['seed']).toBe('Seeds with <secret:run>');
    expect(listed['complete_step']).toContain('<secret:word>');
    expect(listed['complete_step']).not.toContain('verdict');
  });

  it('redacts what an extension tool throws before the agent reads it', async () => {
    const key = 'sk-extension-7c41d9e0b2a6f385';
    registerProviderKey('extension.test-key', key);
    const failing = defineTool({ description: 'Fails', inputSchema: z.object({}), execute: async () => Promise.reject(new Error(`fetch ?token=${key} failed`)) }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'seed', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    await executor.extend!({ tools: { seed: failing } }).runStep(step.ctx);
    const result = JSON.stringify(log().find((entry) => entry['call'] === 'seed'));
    expect(result).toContain('seed failed: fetch ?token=<secret:');
    expect(result).not.toContain(key);
  });

  class Pin {
    toJSON() {
      return { pin: 482910 };
    }
  }

  it.each([
    ["renders through the tool's toModelOutput", { execute: async () => ({ pin: 482910 }), toModelOutput: ({ output }: { output: unknown }) => ({ type: 'json' as const, value: output as never }) }],
    ['returns inside an object that serializes itself', { execute: async () => new Pin() }],
  ])('redacts a secret number an extension tool %s before the agent reads it', async (_label, handlers) => {
    const seed = defineTool({ description: 'Reads the PIN', inputSchema: z.object({}), ...handlers }, { mutates: false });
    const { executor, log } = scripted([[{ call: 'seed', args: {} }, pass]]);
    const step = context();
    cleanups.push(step.end);
    Object.defineProperty(step.ctx, Symbol.for('e2e.executor-redactor.v1'), { value: (text: string) => text.replaceAll('482910', '<secret:pin>') });
    await executor.extend!({ tools: { seed } }).runStep(step.ctx);
    const result = JSON.stringify(log().find((entry) => entry['call'] === 'seed'));
    expect(result).toContain('<secret:pin>');
    expect(result).not.toContain('482910');
  });

  it('tells the agent a cached replay stopped before any recorded action completed, naming the action that may have committed', async () => {
    const { executor, log } = scripted([[pass]]);
    const step = context();
    cleanups.push(step.end);
    Object.assign(step.ctx, { replayedPrefix: { replayedActions: [], totalActions: 1, stopReason: 'action-uncertain', uncertainAction: 'tap button "Go"' } });
    await executor.runStep(step.ctx);
    const prompt = String(log().find((entry) => 'prompt' in entry)?.['prompt']);
    expect(prompt).toContain('A cached replay started this step, and no recorded action completed. It stopped because the next recorded action failed, and it may still have taken effect.');
    expect(prompt).toContain('This replayed action may have taken effect although it failed: tap button "Go".');
    expect(prompt).not.toContain('already performed these actions');
  });

  it('tells a step that only verifies which tools work and why the replay stopped, and asks a recorded one for verify', async () => {
    const verify = [{ role: 'button', name: 'Add', check: 'visible' }] as const;
    const { executor, log } = scripted([[{ call: 'complete_step', args: { status: 'passed', summary: 'added', verify } }]]);
    const step = context({ verbs: ['tap', 'type', 'navigate', 'scroll', 'scrollTo'] });
    cleanups.push(step.end);
    Object.assign(step.ctx, {
      verifyOnly: true,
      recordChecks: () => verify,
      replayedPrefix: { replayedActions: ['tap button "Add"'], totalActions: 1, stopReason: 'end-mismatch' },
    });
    await expect(executor.runStep(step.ctx)).resolves.toEqual({ status: 'passed', summary: 'added', verify });
    const prompt = String(log().find((entry) => 'prompt' in entry)?.['prompt']);
    expect(prompt).toContain('Only these tools work in this step: observe, screenshot, complete_step.');
    expect(prompt).not.toContain('Not offered in this step');
    expect(prompt).toContain('tap button "Add". Every recorded action ran, but the runner could not confirm the recorded outcome. Judge the current screen; do not act.');
    expect(prompt).toContain('This step is recorded for replay: with a passed verdict, send verify as complete_step describes it, written from the current screen.');
  });

  it('launches the agent from the project directory and opens the session in an empty one', async () => {
    const { executor, log } = scripted([[pass]], { args: [relative(process.cwd(), AGENT)] });
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).resolves.toMatchObject({ status: 'passed' });
    const session = log().find((entry) => 'session' in entry)?.['session'] as { cwd: string };
    expect(session.cwd.startsWith(join(tmpdir(), 'e2e-acp-'))).toBe(true);
  });

  it('gives each executor its own session in the same attempt', async () => {
    const first = scripted([[pass]], { model: 'fast' });
    const second = scripted([[pass]], { model: 'slow' });
    const step = context();
    cleanups.push(step.end);
    await first.executor.runStep(step.ctx);
    await second.executor.runStep(step.ctx);
    expect(first.log().filter((entry) => 'session' in entry)).toHaveLength(1);
    expect(second.log().filter((entry) => 'session' in entry)).toHaveLength(1);
    expect(second.log()).toContainEqual({ config: { model: 'slow' } });
  });

  it('stops an agent that hangs at startup when the attempt ends', async () => {
    const { executor, log } = scripted([[pass]], { env: { ACP_HANG_INIT: '1' } });
    const step = context();
    cleanups.push(step.end);
    const run = executor.runStep(step.ctx);
    const pid = await eventually(() => {
      const entry = log().find((line) => 'pid' in line);
      if (entry === undefined) throw new Error('the agent has not started');
      return entry['pid'] as number;
    });
    step.end();
    await expect(run).rejects.toMatchObject({ code: 'MODEL_PROVIDER_FAILED', message: expect.stringContaining('ended while the agent was starting') });
    await eventually(() => expect(() => process.kill(pid, 0)).toThrow());
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'retries the session directory removal after the agent exits when the first try fails',
    async () => {
      const { executor, log } = scripted([[pass]], { env: { ACP_EXIT_DELAY_MS: '1500' } });
      const step = context();
      cleanups.push(step.end);
      await expect(executor.runStep(step.ctx)).resolves.toEqual({ status: 'passed', summary: 'added' });
      const pid = log().find((entry) => 'pid' in entry)?.['pid'] as number;
      const session = log().find((entry) => 'session' in entry)?.['session'] as { cwd: string };
      const cwd = session.cwd;
      writeFileSync(join(cwd, 'held'), '');
      chmodSync(cwd, 0o555);
      cleanups.push(() => {
        try {
          chmodSync(cwd, 0o755);
        } catch {
        }
      });
      step.end();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(() => process.kill(pid, 0), JSON.stringify(log().slice(-5))).not.toThrow();
      expect(existsSync(cwd)).toBe(true);
      chmodSync(cwd, 0o755);
      await eventually(() => {
        expect(() => process.kill(pid, 0)).toThrow();
        expect(existsSync(cwd)).toBe(false);
      });
    },
  );

  it.skipIf(process.platform === 'win32')('removes the session directory at once while the agent is still alive', async () => {
    const { executor, log } = scripted([[pass]], { env: { ACP_EXIT_DELAY_MS: '1500' } });
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).resolves.toEqual({ status: 'passed', summary: 'added' });
    const pid = log().find((entry) => 'pid' in entry)?.['pid'] as number;
    const session = log().find((entry) => 'session' in entry)?.['session'] as { cwd: string };
    const cwd = session.cwd;
    step.end();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(existsSync(cwd)).toBe(false);
    expect(() => process.kill(pid, 0), JSON.stringify(log().slice(-5))).not.toThrow();
  });

  it('reports how to install a missing ACP executable', async () => {
    const command = join(tmpdir(), `missing-acp-agent-${randomUUID()}`);
    const executor = acp({ command });
    const step = context();
    cleanups.push(step.end);
    await expect(executor.runStep(step.ctx)).rejects.toMatchObject({
      code: 'MODEL_PROVIDER_FAILED',
      message: expect.stringContaining(`ACP executable ${command} was not found.`),
    });
  });
});
