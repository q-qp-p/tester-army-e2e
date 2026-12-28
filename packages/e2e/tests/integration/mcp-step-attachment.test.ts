import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Report1Document } from '../../src/report/build.ts';
import { AttachHello, AttachRequest, type AttachReply } from '../../src/run/step-attachment-wire.ts';
import { parseLine, readSocketLines, stepAddress } from '../../src/run/step-socket.ts';
import { startFixtureApp } from '../helpers/fixture-app.ts';
import { printedPauseId } from '../helpers/pause-id.ts';
import { contentsUnder, createProject, type FixtureProject } from '../helpers/run-project.ts';

const builtStepControl = '../../dist/cli/step-control.js';
const { sendStep } = (await import(builtStepControl)) as typeof import('../../src/cli/step-control.ts');

const builtMcp = '../../dist/mcp/server.js';
const { serveMcp } = (await import(builtMcp)) as typeof import('../../src/mcp/server.ts');

const builtProcess = '../../dist/session/process.js';
const { createProjectSessionHost } = (await import(builtProcess)) as typeof import('../../src/session/process.ts');

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const ENV = { ...process.env, CI: '', NO_COLOR: '1' };
const STEP = 'await screen.navigate("/after");';
const PASSWORD = 'fixture-password';
const CREDENTIAL_PASSWORD = 'fixture-credential-password';
const CONFIG = `import { defineTool, getToolContext } from 'e2e/agent';
import { z } from 'zod';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

let emit;
const { engine } = createFakeEngine({
  video: true,
  pixels: () => ({
    pixels: {
      data: new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')),
      mediaType: 'image/png',
      scale: 1,
    },
  }),
  onOpen(options) {
    emit = options.onEvent;
  },
  onNavigate(url) {
    emit({ type: 'console', level: 'warning', text: 'App log for ' + new URL(url).pathname });
  },
  scene: () => [
    {
      id: 'submit', role: 'button', name: 'Submit',
      on(action, node) {
        if (action.kind === 'tap') {
          node.name = 'Submitted';
        }
      },
    },
    { id: 'email', role: 'textbox', name: 'Email' },
    { id: 'password', role: 'textbox', name: 'Password', inputPurpose: 'password' },
    { id: 'receipt', role: 'status', text: 'Receipt ${PASSWORD}' },
  ],
});

export default {
  targets: [{ name: 'fake', engine }],
  secrets: { password: '${PASSWORD}' },
  credentials: { buyer: { username: 'buyer@example.test', password: '${CREDENTIAL_PASSWORD}' } },
  agents: {
    default: {
      tools: {
        checkout_status: defineTool({
          inputSchema: z.object({}),
          execute: async () => 'ready',
        }, { mutates: false }),
        capture_evidence: defineTool({
          inputSchema: z.object({}),
          async execute(_input, options) {
            const context = getToolContext(options);
            const { pixels } = await context.observe({ pixels: true });

            if (pixels === undefined) {
              throw new Error('No pixels to save.');
            }

            return await context.attachScreenshot(pixels, 'checkout-evidence');
          },
        }, { mutates: false }),
      },
    },
  },
  workers: 1,
};
`;

const projects: FixtureProject[] = [];
const runs: ReturnType<typeof spawn>[] = [];
const clientClosers: (() => Promise<void>)[] = [];

function project(body: string, config = CONFIG, fixtures = 'screen'): string {
  const created = createProject({
    'e2e.config.ts': config,
    'tests/checkout.e2e.ts': `import { test } from 'e2e';

test('completes checkout', async ({ ${fixtures} }) => {
  await screen.navigate('/checkout');
  ${body}
});
`,
  });
  projects.push(created);
  return created.dir;
}

function e2e(dir: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    env: ENV,
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

async function pause(dir: string, ...flags: string[]) {
  const child = spawn(process.execPath, [CLI, 'run', ...flags], {
    cwd: dir,
    env: ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  runs.push(child);
  const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
    });
  }
  await vi.waitFor(() => expect(output).toContain('Next: e2e run --step next'), { timeout: 25_000 });
  return { id: printedPauseId(output), exited, output: () => output };
}

async function mcpProcess(dir: string) {
  const temp = Object.fromEntries(['TMPDIR', 'TEMP', 'TMP'].flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, 'mcp'],
    cwd: dir,
    stderr: 'pipe',
    env: { ...temp, E2E_TELEMETRY_DISABLED: '1', E2E_UPDATE_CHECK_DISABLED: '1' },
  });
  const client = new Client({ name: 'step-attachment-test', version: '1.0.0' });
  const log: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => {
    log.push(chunk.toString());
  });
  clientClosers.push(() => client.close());
  await client.connect(transport);
  return { client, transport, log };
}

async function mcp(dir: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const log: string[] = [];
  const served = serveMcp({
    cwd: dir,
    version: packageVersion(import.meta.url, '../../package.json', '0.0.0'),
    headed: false,
    env: ENV,
    stdin,
    stdout,
    log: (line) => { log.push(line); },
  });
  const client = new Client({ name: 'step-attachment-test', version: '1.0.0' });
  clientClosers.push(async () => {
    await client.close();
    stdin.end();
    await Promise.race([served, sleep(2_000, undefined, { ref: false })]);
  });
  await client.connect(new StdioServerTransport(stdout, stdin));
  return { client, log };
}

async function invoke(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args }, { timeout: 25_000 });

  return {
    text: result.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n'),
    isError: result.isError === true,
  };
}

async function openSession(client: Client, args: Record<string, unknown> = {}) {
  const reply = await invoke(client, 'open_session', args);
  expect(reply.isError, reply.text).toBe(false);
  const session = /^Session (\S+) open on target/.exec(reply.text)?.[1];

  if (session === undefined) {
    throw new Error(`no session id in opening:\n${reply.text}`);
  }

  return { session, text: reply.text };
}

async function toolNames(client: Client, session: string): Promise<string[]> {
  const reply = await invoke(client, 'tools', { session });
  expect(reply.isError, reply.text).toBe(false);

  return [...reply.text.matchAll(/^- ([\w-]+)[ {:]/gm)].flatMap((match) => match[1] ?? []);
}

async function closeClients() {
  await Promise.allSettled(clientClosers.splice(0).map((close) => close()));
}

async function stopRuns() {
  try {
    for (const created of projects) await Promise.race([sendStep(stepAddress(created.dir), 'stop').catch(() => undefined), sleep(2_000)]);
  } finally {
    for (const run of runs.splice(0)) run.kill();
    for (const created of projects.splice(0)) created.cleanup();
  }
}

describe('MCP attachments to held tests', { timeout: 60_000 }, () => {
  afterEach(async () => {
    await closeClients();
    await stopRuns();
  });

  it('drives a held test through e2e session with CLI wording and the standalone tools --json shape', async () => {
    const dir = project(`await screen.pause(); ${STEP}`, CONFIG.replace('secrets: {', "secrets: { key: 'checkout',"));
    const held = await pause(dir);
    const sessionDir = mkdtempSync(path.join(os.tmpdir(), 'e2e-attach-cli-'));
    chmodSync(sessionDir, 0o700);
    const env = { ...ENV, E2E_SESSION_DIR: sessionDir, E2E_TELEMETRY_DISABLED: '1', E2E_UPDATE_CHECK_DISABLED: '1' };
    const run = (status: number, ...args: string[]) => {
      const result = spawnSync(process.execPath, [CLI, 'session', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
      expect(result.status, `${args.join(' ')}\n${result.stdout}${result.stderr}`).toBe(status);
      return result.stdout;
    };

    const session = (...args: string[]) => run(0, ...args);
    try {
      const { text } = JSON.parse(session('open', '--attach', held.id, '--json')) as { text: string };
      expect(text).toContain('Use e2e session close to detach.');
      expect(text).toContain('e2e session call observe lists its nodes.');
      expect(text).not.toMatch(/open_session|close_session|call \{tool/);

      const listed = JSON.parse(session('tools', '--json')) as { tools: { name: string; project: boolean; readOnly: boolean }[] };
      expect(Object.keys(listed).toSorted()).toEqual(['ok', 'sessionId', 'target', 'tools']);
      expect(listed.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['observe', 'tap', 'run_code', '<secret:key>_status']));
      expect(listed.tools.find((tool) => tool.name === '<secret:key>_status')).toMatchObject({ project: true, readOnly: true });

      for (const suffix of ['status', 'unknown']) {
        const reply = run(suffix === 'status' ? 0 : 2, 'call', `checkout_${suffix}`, '--json');
        expect(reply).not.toContain('checkout');
        expect(JSON.parse(reply)).toMatchObject({ ok: suffix === 'status' });
      }

      const detail = JSON.parse(session('tools', 'tap', '--json')) as { tool: { name: string; description: string; inputSchema: { properties: Record<string, unknown> } } };
      expect(Object.keys(detail).toSorted()).toEqual(['ok', 'sessionId', 'target', 'tool']);
      expect(detail.tool.name).toBe('tap');
      expect(detail.tool.description).not.toBe('');
      expect(detail.tool.inputSchema.properties).toHaveProperty('target');

      const runCode = session('tools', 'run_code');
      expect(runCode).toContain('the ones e2e session open lists');
      expect(runCode).not.toContain('open_session');

      expect(session('call', 'start_recording')).toContain('e2e session close saves one still running.');
      expect(JSON.parse(session('close', '--json'))).toMatchObject({ ok: true, closed: true });
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
    expect(e2e(dir, 'run', '--step', 'next').status).toBe(0);
    expect(await held.exited).toBe(0);
  });

  it("reads and drives the paused test's app", async () => {
    const dir = project(`await screen.pause(); ${STEP}`);
    const held = await pause(dir);
    const { client } = await mcp(dir);
    const opened = await openSession(client, { attach: held.id });
    expect(opened.text).toMatch(/\nScreen: revision \S+, path \/checkout, \d+ nodes, not listed\..*$/);
    expect(opened.text).not.toContain('button "Submit"');
    expect((await invoke(client, 'call', { tool: 'observe' })).text).toContain('button "Submit"');

    const detail = await invoke(client, 'tools', { session: opened.session, tool: 'tap' });
    expect(detail.text).toContain('Arguments (JSON Schema)');
    const located = await invoke(client, 'call', { tool: 'locate', args: { role: 'button', name: 'Submit' } });
    expect(located.text).toContain('1 node matches');
    const observed = await invoke(client, 'call', { tool: 'observe' });
    const target = /^[ \t]*#(\S+) button "Submit"/m.exec(observed.text)?.[1];

    if (target === undefined) {
      throw new Error(observed.text);
    }

    const tapped = await invoke(client, 'call', { tool: 'tap', args: { target } });
    expect(tapped.isError, tapped.text).toBe(false);
    expect(tapped.text).toContain('Submitted');
    const linesTool = await invoke(client, 'tools', { session: opened.session, tool: 'test_lines' });
    expect(linesTool.isError, linesTool.text).toBe(false);
    expect(linesTool.text).toContain('Use these lines at the pause point of the held test');
    expect(linesTool.text).not.toMatch(/split the draft into tests/i);
    const drafted = await invoke(client, 'call', { tool: 'test_lines' });
    expect(drafted.text).toContain('.tap()');
    expect(drafted.text).toContain('Put them in the held test at the pause point');
    expect(drafted.text).not.toMatch(/split these lines into tests/i);
    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
  });

  it('records and replays an observed iframe tap on the held test screen', async () => {
    const app = await startFixtureApp();
    try {
      const dir = project("await screen.navigate('/frame'); await screen.pause();", `
        import { web } from '@e2e-dev/web';
        export default { targets: [{ name: 'web', engine: web({ app: { url: '${app.url}' } }) }] };
      `);
      const held = await pause(dir);
      const { client } = await mcp(dir);
      await openSession(client, { attach: held.id });
      const observed = await invoke(client, 'call', { tool: 'observe' });
      const target = /#(n\d+) button "Frame button"/.exec(observed.text)?.[1];
      expect(target, observed.text).toBeDefined();
      const tapped = await invoke(client, 'call', { tool: 'tap', args: { target } });
      expect(tapped.text).toContain('Frame clicked');
      const draft = await invoke(client, 'call', { tool: 'test_lines' });
      const line = draft.text.split('\n').find((entry) => entry.startsWith('await screen.frameLocator('));
      expect(line, draft.text).toContain('.getByRole("button", "Frame button").tap();');
      const replayed = await invoke(client, 'call', { tool: 'run_code', args: { code: `await screen.navigate('/frame');\n${line}` } });
      expect(replayed.isError, replayed.text).toBe(false);
      expect((await invoke(client, 'call', { tool: 'observe' })).text).toContain('button "Frame clicked"');
      expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
      expect(await held.exited).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('redacts a displayed secret from the screen, tool results, and errors', async () => {
    const dir = project(`await screen.navigate('/reset/${PASSWORD}'); await screen.pause();`);
    const held = await pause(dir);
    const { client } = await mcp(dir);
    const opened = await openSession(client, { attach: held.id });
    const observed = await invoke(client, 'call', { tool: 'observe' });
    const located = await invoke(client, 'call', { tool: 'locate', args: { role: 'status' } });
    const failed = await invoke(client, 'call', { tool: PASSWORD });

    expect(observed.isError).toBe(false);
    expect(located.isError).toBe(false);
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('UNKNOWN_TOOL');
    expect(opened.text).toContain('path /reset/%3Csecret:password%3E,');
    expect(opened.text).not.toContain(PASSWORD);
    for (const text of [observed.text, located.text, failed.text]) {
      expect(text).toContain('<secret:password>');
      expect(text).not.toContain(PASSWORD);
    }
  });

  it('attaches at a stepped hold and prints the same id in the next pause header', async () => {
    const dir = project(`await screen.navigate("/review"); ${STEP}`);
    const first = e2e(dir, 'run', '--step');
    expect(first.status).toBe(0);
    const id = printedPauseId(first.stdout);
    expect(first.stdout).toContain(`Paused (${id}) before step 2`);
    const { client } = await mcpProcess(dir);
    const opened = await openSession(client, { attach: id });

    const next = e2e(dir, 'run', '--step', 'next');
    expect(next.status).toBe(0);
    expect(next.stdout).toContain(`Paused (${id}) before step 3`);
    await vi.waitFor(async () => {
      const later = await invoke(client, 'call', { session: opened.session, tool: 'observe' });
      expect(later.isError).toBe(true);
      expect(later.text).toContain('the test resumed');
    });
    expect(e2e(dir, 'run', '--step', 'rest').status).toBe(0);
  });

  it('explains how to hold a test when no run listens in this directory', async () => {
    const dir = project(STEP);
    const { client } = await mcp(dir);
    const reply = await invoke(client, 'open_session', { attach: 'unmatched' });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('No test in this directory is held');
    expect(reply.text).toContain('screen.pause()');
    expect(reply.text).toContain('e2e run <files> --step');
  });

  it('names each argument that cannot be combined with attach', async () => {
    const { client } = await mcp(project(STEP));
    const excluded = {
      target: 'fake',
      config: 'e2e.config.ts',
      test: 'checkout',
      engine: '@e2e-dev/web',
      path: '/echo',
      headed: false,
    };

    for (const [field, value] of Object.entries(excluded)) {
      const reply = await invoke(client, 'open_session', { attach: 'unmatched', [field]: value });
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain(`INVALID_ARGUMENT: open_session: attach cannot be combined with ${field}`);
    }
  });

  it('closes the MCP session when the test resumes before detach is acknowledged', async () => {
    const dir = project(STEP);
    let peer: net.Socket | undefined;
    const server = net.createServer((socket) => {
      peer = socket;
      readSocketLines(socket, (line) => {
        const hello = parseLine(line, AttachHello);

        if (hello !== undefined) {
          socket.write(`${JSON.stringify(hello)}\n`);
          return true;
        }

        switch (parseLine(line, AttachRequest)?.type) {
          case 'attach': {
            const reply: AttachReply = {
              type: 'opening',
              opening: {
                target: 'fake',
                platform: 'fake',
                engine: { name: 'fake', version: '1.0.0' },
                headed: false,
                projectTools: [],
                summary: '',
                catalog: [],
                tools: [],
                observation: '',
              },
            };
            socket.write(`${JSON.stringify(reply)}\n`);
            return true;
          }

          case 'detach': {
            const reply: AttachReply = { type: 'ended', reason: 'the test resumed' };
            socket.end(`${JSON.stringify(reply)}\n`);
            return false;
          }

          default:
            socket.destroy();
            return false;
        }
      });
    });

    try {
      const listening = once(server, 'listening');
      server.listen(stepAddress(dir).socket);
      await listening;

      const { client } = await mcp(dir);
      const { session } = await openSession(client, { attach: 'fixture' });
      const closed = await invoke(client, 'close_session', { session });
      expect(closed.isError, closed.text).toBe(false);
      expect(closed.text).toContain(`Session ${session} closed`);
    } finally {
      peer?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function cancelStarted(client: Client, dir: string, session: string, tool: string, args: Record<string, unknown> = {}) {
    const cancel = new AbortController();
    const call = client.callTool({ name: 'call', arguments: { session, tool, args } }, { timeout: 25_000, signal: cancel.signal });
    const cancelled = expect(call).rejects.toThrow();
    try {
      await vi.waitFor(() => expect(existsSync(path.join(dir, 'action-started'))).toBe(true), { timeout: 5_000 });
    } finally {
      cancel.abort();
      await cancelled;
    }
  }

  it('queues attached run_code until a cancelled project tool finishes', async () => {
    const dir = project('await screen.pause();', CONFIG.replace("async () => 'ready'", `async (_, { abortSignal }) => {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(new URL('./action-started', import.meta.url), '');
      await new Promise(resolve => abortSignal.addEventListener('abort', resolve, { once: true }));
      await new Promise(resolve => setTimeout(resolve, 300));
      writeFileSync(new URL('./finished', import.meta.url), '');
    }`));
    const held = await pause(dir);
    const { client } = await mcp(dir);
    const { session } = await openSession(client, { attach: held.id });
    await cancelStarted(client, dir, session, 'checkout_status');
    const code = `return (await import('node:fs')).existsSync(${JSON.stringify(path.join(dir, 'finished'))});`;
    expect((await invoke(client, 'call', { tool: 'run_code', args: { code } })).text).toContain('Returned: true');
  });

  it('can observe the same session after cancelling an action in progress', async () => {
    const dir = project('await screen.pause();', `import { writeFileSync } from 'node:fs';
${CONFIG.replace('  video: true,', `  video: true,
  async perform(_ref, _action, { signal }) {
    writeFileSync(new URL('./action-started', import.meta.url), '');
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    writeFileSync(new URL('./action-cancelled', import.meta.url), '');
    throw new Error('tap cancelled');
  },`)}`);
    const held = await pause(dir);
    const { client } = await mcp(dir);
    const { session } = await openSession(client, { attach: held.id });
    const { text } = await invoke(client, 'call', { tool: 'observe' });
    const target = /^[ \t]*#(\S+) button "Submit"/m.exec(text)?.[1];

    if (target === undefined) {
      throw new Error(text);
    }

    const cancel = new AbortController();
    const call = client.callTool(
      { name: 'call', arguments: { session, tool: 'tap', args: { target } } },
      { timeout: 25_000, signal: cancel.signal },
    );
    const cancelled = expect(call).rejects.toThrow();

    try {
      await vi.waitFor(() => expect(existsSync(path.join(dir, 'action-started'))).toBe(true), { timeout: 5_000 });
    } finally {
      cancel.abort();
      await cancelled;
    }

    await vi.waitFor(() => expect(existsSync(path.join(dir, 'action-cancelled'))).toBe(true), { timeout: 5_000 });
    const observed = await invoke(client, 'call', { session, tool: 'observe' });
    expect(observed.isError, observed.text).toBe(false);
    expect(observed.text).toContain('path /checkout');
  });

  it('logs the saved recording and leaves the test attachable after the MCP server is killed', async () => {
    const dir = project(`await screen.pause(); ${STEP}`);
    const held = await pause(dir);
    const first = await mcpProcess(dir);
    const { session } = await openSession(first.client, { attach: held.id });
    const started = await invoke(first.client, 'call', { session, tool: 'start_recording', args: { name: 'disconnected' } });
    expect(started.isError, started.text).toBe(false);
    const pid = first.transport.pid;

    if (pid === null) {
      throw new Error('MCP server did not start');
    }

    process.kill(pid, 'SIGKILL');

    const { client } = await mcp(dir);
    const reopened = await vi.waitFor(() => openSession(client, { attach: held.id }), { timeout: 5_000 });
    expect(reopened.text).toContain('path /checkout');
    const file = path.join(dir, '.e2e/videos', session, '1-disconnected.webm');
    await vi.waitFor(() => expect(held.output()).toContain(file));
    expect(readFileSync(file).subarray(0, 4).toString('hex')).toBe('1a45dfa3');
  });

  it('keeps attached actions and their app logs out of the report and the trace page', async () => {
    const dir = project(`await screen.pause(); ${STEP}`);
    const held = await pause(dir, '--trace', 'on');
    const { client } = await mcp(dir);
    await openSession(client, { attach: held.id });
    const navigated = await invoke(client, 'call', { tool: 'navigate', args: { url: '/attached-only' } });
    expect(navigated.isError, navigated.text).toBe(false);
    expect(navigated.text).toContain('/attached-only');

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
    const report: Report1Document = JSON.parse(readFileSync(path.join(dir, '.e2e/report.json'), 'utf8'));
    expect(report.run.results[0]?.attempts[0]?.steps.map(({ api, label }) => ({ api, label }))).toEqual([
      { api: 'screen.navigate', label: '/checkout' },
      { api: 'screen.navigate', label: '/after' },
    ]);
    expect(JSON.stringify(report)).not.toContain('/attached-only');
    const pages = contentsUnder(path.join(dir, '.e2e/results')).filter(([file]) => file.endsWith('trace.md'));
    expect(pages).toHaveLength(1);
    expect(pages[0]?.[1]).toContain('App log for /after');
    expect(pages[0]?.[1]).not.toContain('/attached-only');
  });

  it('lists the normal session tools, saves project tool evidence, and keeps the run video', async () => {
    const dir = project('await screen.pause();');
    const { client } = await mcp(dir);
    const normal = await openSession(client);
    const normalTools = await toolNames(client, normal.session);
    expect(normalTools).toEqual(expect.arrayContaining([
      'checkout_status', 'capture_evidence', 'start_recording', 'stop_recording',
    ]));
    expect((await invoke(client, 'close_session', { session: normal.session })).isError).toBe(false);

    const held = await pause(dir, '--video', 'on');
    const attached = await openSession(client, { attach: held.id });
    const attachedTools = await toolNames(client, attached.session);
    expect(attachedTools.toSorted()).toEqual(normalTools.toSorted());
    expect((await invoke(client, 'call', { tool: 'checkout_status' })).text).toBe('ready');

    const captured = await invoke(client, 'call', { tool: 'capture_evidence' });
    const evidence = path.join(dir, '.e2e/results/mcp', attached.session, 'checkout-evidence.png');
    expect(captured.isError, captured.text).toBe(false);
    expect(captured.text).toBe(`${attached.session}:artifact:0`);
    expect(readFileSync(evidence).subarray(1, 4).toString()).toBe('PNG');

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
    expect(readFileSync(path.join(dir, '.e2e/report.json'), 'utf8')).not.toContain(captured.text);
    expect(contentsUnder(path.join(dir, '.e2e/results')).map(([file]) => file)).toEqual(
      expect.arrayContaining([expect.stringMatching(/video\/001\.webm$/)]),
    );
    expect(existsSync(path.join(dir, '.e2e/videos', attached.session))).toBe(false);
  });

  it('saves attached recordings under their session IDs and returns the paths', async () => {
    const dir = project('await screen.pause();');
    const held = await pause(dir, '--video', 'on-first-retry');
    const { client } = await mcp(dir);
    const normal = await openSession(client);
    const first = await openSession(client, { attach: held.id });
    const sessions = [normal.session, first.session];

    for (const session of sessions) {
      const started = await invoke(client, 'call', { session, tool: 'start_recording', args: { name: 'demo' } });
      expect(started.isError, started.text).toBe(false);
      expect(started.text).toContain('Recording 1 "demo" started.');

      const stopped = await invoke(client, 'call', { session, tool: 'stop_recording' });
      expect(stopped.isError, stopped.text).toBe(false);
      const file = path.join(dir, '.e2e/videos', session, '1-demo.webm');
      expect(stopped.text).toContain(`- ${file}`);
      expect(readFileSync(file).subarray(0, 4).toString('hex')).toBe('1a45dfa3');

      expect((await invoke(client, 'close_session', { session })).isError).toBe(false);
    }

    const second = await openSession(client, { attach: held.id });
    expect(new Set([...sessions, second.session]).size).toBe(3);
    const started = await invoke(client, 'call', { session: second.session, tool: 'start_recording', args: { name: 'demo' } });
    expect(started.isError, started.text).toBe(false);

    const closed = await invoke(client, 'close_session', { session: second.session });
    const file = path.join(dir, '.e2e/videos', second.session, '1-demo.webm');
    expect(closed.isError, closed.text).toBe(false);
    expect(closed.text).toContain(`- ${file}`);
    expect(readFileSync(file).subarray(0, 4).toString('hex')).toBe('1a45dfa3');
  });

  it('refuses to start a recording and reports where the run saves its video', async () => {
    const dir = project('await screen.pause();');
    const held = await pause(dir, '--video', 'on');
    const { client } = await mcp(dir);
    const { session } = await openSession(client, { attach: held.id });

    const refused = await invoke(client, 'call', { session, tool: 'start_recording' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('The run already records this test.');

    const stopped = await invoke(client, 'call', { session, tool: 'stop_recording' });
    expect(stopped.isError, stopped.text).toBe(false);
    expect(stopped.text).toContain('Nothing is recording');
    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);

    const videos = contentsUnder(path.join(dir, '.e2e/results')).filter(([file]) => file.endsWith('.webm'));
    expect(videos).toHaveLength(1);
    expect(refused.text).toContain(path.dirname(videos[0]?.[0] ?? ''));
    expect(existsSync(path.join(dir, '.e2e/videos', session))).toBe(false);
  });

  it('resumes the test and ends the attachment before the recording saves, then logs the path', async () => {
    const dir = project(
      `await screen.pause();
      const { writeFileSync } = await import('node:fs');
      writeFileSync(new URL('../test-resumed', import.meta.url), '');
      ${STEP}`,
      `import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
${CONFIG.replace('  video: true,', `  video: true,
  async onStopVideo() {
    writeFileSync(new URL('./stop-started', import.meta.url), '');

    while (!existsSync(new URL('./finish-save', import.meta.url))) {
      await sleep(20);
    }
  },`).replace('  workers: 1,', '  workers: 1,\n  cleanupTimeout: 15_000,')}`,
    );
    const held = await pause(dir);
    const server = await mcp(dir);
    const { client } = server;
    const { session } = await openSession(client, { attach: held.id });

    const started = await invoke(client, 'call', { session, tool: 'start_recording', args: { name: 'paused' } });
    expect(started.isError, started.text).toBe(false);

    const file = path.join(dir, '.e2e/videos', session, '1-paused.webm');
    const next = spawn(process.execPath, [CLI, 'run', '--step', 'next'], {
      cwd: dir,
      env: ENV,
      stdio: 'ignore',
    });
    const nextExit = once(next, 'close');

    try {
      await vi.waitFor(() => {
        expect(existsSync(path.join(dir, 'stop-started'))).toBe(true);
        expect(existsSync(path.join(dir, 'test-resumed'))).toBe(true);
        expect(server.log.join('')).toContain(`session ${session} ended: the test resumed`);
      }, { timeout: 5_000 });

      const closed = await invoke(client, 'tools', { session });
      expect(closed.isError).toBe(true);
      expect(closed.text).toContain('the test resumed');
      expect(existsSync(file)).toBe(false);
    } finally {
      writeFileSync(path.join(dir, 'finish-save'), '');
    }

    expect((await nextExit)[0]).toBe(0);
    expect(await held.exited).toBe(0);
    expect(readFileSync(file).subarray(0, 4).toString('hex')).toBe('1a45dfa3');
    expect(held.output()).toContain(file);
    await vi.waitFor(() => expect(server.log.join('')).toContain(file));
  });

  it('runs test statements under the call timeout and leaves them out of the report', async () => {
    const dir = project(`test.setTimeout(750); await screen.pause(); ${STEP}`);
    const held = await pause(dir);
    await sleep(750);
    const { client } = await mcp(dir);
    await openSession(client, { attach: held.id });

    const ran = await invoke(client, 'call', {
      tool: 'run_code',
      args: {
        code: 'await screen.navigate("/from-code"); await screen.getByRole("button", "Submit").tap();',
        timeout: 500,
      },
    });
    expect(ran.isError, ran.text).toBe(false);
    expect(ran.text).toContain('Test lines: 2.');
    expect(ran.text).toContain('Submitted');
    expect((await invoke(client, 'call', { tool: 'test_lines' })).text).toContain("await screen.navigate('/from-code');");

    const missed = await invoke(client, 'call', {
      tool: 'run_code',
      args: { code: 'await screen.getByRole("button", "Missing").tap();', timeout: 50 },
    });
    expect(missed.isError, missed.text).toBe(true);
    expect(missed.text).toContain('Test lines: 1, 1 failed.');
    expect(missed.text).toContain('LOCATOR_NOT_FOUND');

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
    const report = readFileSync(path.join(dir, '.e2e/report.json'), 'utf8');
    expect(report).toContain('/after');
    expect(report).not.toContain('/from-code');
    expect(report).not.toContain('Missing');
  });

  it("gives attached run_code the held test's toPass and assertion timeout", async () => {
    const dir = project(`await screen.pause(); ${STEP}`, CONFIG.replace('  workers: 1,', '  workers: 1,\n  expect: { timeout: 300 },'));
    const held = await pause(dir);
    const { client } = await mcp(dir);
    await openSession(client, { attach: held.id });

    const ran = await invoke(client, 'call', {
      tool: 'run_code',
      args: {
        code: [
          'let tries = 0;',
          "await expect(() => { tries += 1; if (tries < 3) throw new Error('not yet'); }).toPass();",
          'const started = Date.now();',
          'const polled = await expect.poll(() => false).toBe(true).then(() => "passed", (error) => error.code);',
          'return { tries, polled, quick: Date.now() - started < 2_000 };',
        ].join('\n'),
      },
    });
    expect(ran.isError, ran.text).toBe(false);
    expect(ran.text).toContain('Returned: {"tries":3,"polled":"ASSERTION_FAILED","quick":true}');

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
  });

  it("opens the app from attached run_code on the first screen, as its screen reads, while a popup has focus", async () => {
    const config = CONFIG.replace('const { engine } = createFakeEngine({', 'const fake = createFakeEngine({\n  screens: {},')
      .replace('});\n\nexport default {', '});\nconst { engine } = fake;\n\nexport default {')
      .replace('  onNavigate(url) {\n', "  onNavigate(url, _index, screen) {\n    if (new URL(url).pathname === '/from-code' && screen !== 'first') throw new Error('screen.navigate went to screen ' + screen);\n")
      .replace("    { id: 'email', role: 'textbox', name: 'Email' },", "    { id: 'email', role: 'textbox', name: 'Email' },\n    { id: 'popup', role: 'button', name: 'Open popup', on(action) { if (action.kind === 'tap') fake.screens.add('Popup'); } },");
    expect(config).toContain("screen !== 'first'");
    expect(config).toContain("fake.screens.add('Popup')");
    const dir = project(
      `await screen.getByRole('button', 'Open popup').tap(); const [, popup] = await context.screens(); await popup.activate(); await screen.pause(); ${STEP}`,
      config,
      'screen, context',
    );
    const held = await pause(dir);
    const { client } = await mcp(dir);
    await openSession(client, { attach: held.id });

    const ran = await invoke(client, 'call', {
      tool: 'run_code',
      args: { code: 'await screen.navigate("/from-code"); await screen.getByRole("button", "Submit").tap(); return await screen.getByRole("button", "Submitted").isVisible();' },
    });
    expect(ran.isError, ran.text).toBe(false);
    expect(ran.text).toContain('Returned: true');

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
  });

  it("gives attached run_code what the engine adds to context, as a standalone session's code has it", async () => {
    const dir = project(`await screen.pause(); ${STEP}`, CONFIG.replace('video: true,', 'video: true,\n  gadget: true,'));
    const held = await pause(dir);
    const { client } = await mcp(dir);
    await openSession(client, { attach: held.id });
    const run = (code: string) => invoke(client, 'call', { tool: 'run_code', args: { code } });

    const ran = await run("return await context.gadget.poke('attached');");
    expect(ran.isError, ran.text).toBe(false);
    expect(ran.text).toContain('Returned: "poked attached"');
    expect((await invoke(client, 'call', { tool: 'test_lines' })).text).toContain("await context.gadget.poke('attached');");

    expect((await run("context.gadget.mark = 'set in the first call'; return 'set';")).text).toContain('Returned: "set"');
    const next = await run("return context.gadget.mark ?? 'gone';");
    expect(next.isError, next.text).toBe(false);
    expect(next.text).toContain('Returned: "set in the first call"');

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
    expect(readFileSync(path.join(dir, '.e2e/report.json'), 'utf8')).not.toContain('gadget.poke');
  });

  it("gives a step on the test's time in attached run_code the same deadline on the code's first line as after an await", async () => {
    const dir = project(`await screen.pause(); ${STEP}`, CONFIG.replace('video: true,', 'video: true,\n  gadget: true,'));
    const held = await pause(dir);
    const { client } = await mcp(dir);
    await openSession(client, { attach: held.id });
    const run = (code: string) => invoke(client, 'call', { tool: 'run_code', args: { code, timeout: 100 } });

    const first = await run('return await context.gadget.pace(300);');
    expect(first.isError, first.text).toBe(false);
    expect(first.text).toContain('Returned: "paced"');

    const later = await run('await Promise.resolve(); return await context.gadget.pace(300);');
    expect(later.isError, later.text).toBe(false);
    expect(later.text).toContain('Returned: "paced"');

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
  });

  it("gives attached run_code the request fixture, whose calls are the session's and not the held test's steps", async () => {
    const api = createServer((incoming, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ asked: incoming.url }));
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${String((api.address() as AddressInfo).port)}`;
    try {
      const dir = project(`await screen.pause(); ${STEP}`);
      const held = await pause(dir);
      const { client } = await mcp(dir);
      await openSession(client, { attach: held.id });

      const ran = await invoke(client, 'call', {
        tool: 'run_code',
        args: { code: `const found = await request.get('${url}/api/orders', { params: { id: 7 } });\nreturn { ok: found.ok, body: await found.json() };` },
      });
      expect(ran.isError, ran.text).toBe(false);
      expect(ran.text).toContain('Returned: {"ok":true,"body":{"asked":"/api/orders?id=7"}}');
      expect((await invoke(client, 'call', { tool: 'test_lines' })).text).toMatch(new RegExp(`const get\\d+ = await request\\.get\\('${url}/api/orders', \\{ params: \\{ id: 7 \\} \\}\\);`));

      expect(e2e(dir, 'run', '--step', 'next').status).toBe(0);
      expect(await held.exited).toBe(0);
      expect(readFileSync(path.join(dir, '.e2e/report.json'), 'utf8')).not.toContain('request.get');
    } finally {
      api.closeAllConnections();
      await new Promise((resolve) => api.close(resolve));
    }
  });

  it("shares the held test's app.logs with attached run_code, both ways", async () => {
    const dir = project(
      "await screen.pause(); const texts = (await app.logs.snapshot()).map((entry) => entry.text); if (texts.join() !== 'App log for /checkout,App log for /from-code') throw new Error('held test read ' + JSON.stringify(texts));",
      CONFIG.replace('video: true,', 'video: true,\n  logs: true,'),
      'screen, app',
    );
    const held = await pause(dir);
    const { client } = await mcp(dir);
    await openSession(client, { attach: held.id });

    const ran = await invoke(client, 'call', {
      tool: 'run_code',
      args: { code: 'await screen.navigate("/from-code"); return (await app.logs.snapshot()).map((entry) => entry.text);' },
    });
    expect(ran.isError, ran.text).toBe(false);
    expect(ran.text).toContain('Returned: ["App log for /checkout","App log for /from-code"]');

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited, held.output()).toBe(0);
  });

  it("keeps what attached run_code leaves behind out of the held test's verdict", async () => {
    const dir = project(`await screen.pause(); ${STEP}`);
    const held = await pause(dir, '--update-snapshots');
    const { client } = await mcp(dir);
    await openSession(client, { attach: held.id });
    const run = (code: string) => invoke(client, 'call', { tool: 'run_code', args: { code } });

    const snapshot = await run('await expect(screen).toHaveScreenshot("probe.png");');
    expect(snapshot.text).toContain('UNSUPPORTED_CAPABILITY');
    expect(existsSync(path.join(dir, 'tests/checkout.e2e.ts-snapshots'))).toBe(false);

    const soft = await run('expect.soft(1).toBe(2);');
    expect(soft.isError, soft.text).toBe(true);
    expect(soft.text).toContain('1 soft assertion failed');
    const microtask = await run("queueMicrotask(() => { throw new Error('in a microtask'); });\nawait new Promise((resolve) => setTimeout(resolve, 100));");
    expect(microtask.text).toContain('Error: in a microtask');
    expect((await run("setTimeout(() => { throw new Error('late'); }, 150);\nreturn 'returned';")).text).toContain('Returned: "returned"');
    await sleep(400);

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
  });

  it("reads the config's services in attached run_code and calls their functions in the run's process", async () => {
    const config = `import { appendFileSync } from 'node:fs';
${CONFIG.replace('export default {', `const inbox = {
  async *start() {
    yield {
      url: 'http://inbox.test',
      record: (what: string) => {
        appendFileSync('events.log', 'record ' + what + '\\n');

        return what.length;
      },
    };
  },
};

export default {
  services: { inbox },`).replace('      tools: {', `      tools: {
        inbox_record: ({ services }) => defineTool({
          description: 'Records a line in the inbox.',
          inputSchema: z.object({ what: z.string() }),
          execute: async ({ what }) => services.inbox.url + ' ' + await services.inbox.record(what),
        }, { mutates: false }),`)}`;

    const dir = project(`await screen.pause(); ${STEP}`, config);
    const held = await pause(dir);
    const { client } = await mcp(dir);
    const attached = await openSession(client, { attach: held.id });

    const ran = await invoke(client, 'call', {
      tool: 'run_code',
      args: { code: "return { url: services.inbox.url, length: await services.inbox.record('attached') };" },
    });

    expect(ran.isError, ran.text).toBe(false);
    expect(ran.text).toContain('{"url":"http://inbox.test","length":8}');
    expect(readFileSync(path.join(dir, 'events.log'), 'utf8')).toBe('record attached\n');

    expect(await toolNames(client, attached.session)).toContain('inbox_record');
    expect(await invoke(client, 'call', { tool: 'inbox_record', args: { what: 'tool' } })).toEqual({ text: 'http://inbox.test 4', isError: false });
    expect(readFileSync(path.join(dir, 'events.log'), 'utf8')).toBe('record attached\nrecord tool\n');

    expect(await sendStep(stepAddress(dir), 'next')).toBe(0);
    expect(await held.exited).toBe(0);
  });

  it('fills configured secrets only into authorized fields and redacts their values', async () => {
    const dir = project('await screen.pause();');
    const held = await pause(dir);
    const { client } = await mcp(dir);
    const opened = await openSession(client, { attach: held.id });
    expect(opened.text).toContain('"buyer" (username "buyer@example.test", password secret "buyer.password")');
    expect(opened.text).toContain('Secrets: "password"');
    const screen = await invoke(client, 'call', { tool: 'observe' });
    const email = /^[ \t]*#(\S+) textbox "Email"/m.exec(screen.text)?.[1];

    if (email === undefined) {
      throw new Error(screen.text);
    }

    const denied = await invoke(client, 'call', { tool: 'type_secret', args: { target: email, name: 'buyer.password' } });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('POLICY_DENIED');

    const filled = await invoke(client, 'call', { tool: 'type_secret', args: { target: email, name: 'password' } });
    expect(filled.isError, filled.text).toBe(false);
    expect(filled.text).toContain('Filled secret "password"');
    const observed = await invoke(client, 'call', { tool: 'observe' });
    expect(observed.text).toMatch(/textbox "Email".*<secret:password>/);
    const password = /^[ \t]*#(\S+) textbox "Password"/m.exec(observed.text)?.[1];

    if (password === undefined) {
      throw new Error(observed.text);
    }

    const entered = await invoke(client, 'call', { tool: 'type_secret', args: { target: password, name: 'buyer.password' } });
    expect(entered.isError, entered.text).toBe(false);
    const lines = await invoke(client, 'call', { tool: 'test_lines' });
    expect(lines.text).toContain('credentials.user("buyer").password');

    for (const text of [opened.text, denied.text, filled.text, observed.text, entered.text, lines.text]) {
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(CREDENTIAL_PASSWORD);
    }
  });

  it('fills a password through attached run_code and keeps its value out of the output', async () => {
    const dir = project('await screen.pause();');
    const held = await pause(dir, '--trace', 'on');
    const { client, log } = await mcpProcess(dir);
    const opened = await openSession(client, { attach: held.id });
    const allowed = await invoke(client, 'call', {
      tool: 'run_code',
      args: { code: 'await screen.getByRole("textbox", "Password").fill(credentials.user("buyer").password);' },
    });
    expect(allowed.isError, allowed.text).toBe(false);
    expect(allowed.text).toContain('Test lines: 1.');

    const observed = await invoke(client, 'call', { tool: 'observe' });
    expect(observed.text).toMatch(/textbox "Password".*<secret:buyer\.password>/);
    expect(observed.text).not.toMatch(/textbox "Email".*<secret:buyer\.password>/);

    const lines = await invoke(client, 'call', { tool: 'test_lines' });
    expect(lines.text).toContain("getByRole('textbox', 'Password').fill(credentials.user('buyer').password)");

    const next = e2e(dir, 'run', '--step', 'next');
    expect(next.status).toBe(0);
    expect(await held.exited).toBe(0);

    const output = [
      opened.text,
      allowed.text,
      observed.text,
      lines.text,
      held.output(),
      next.stdout,
      next.stderr,
      ...log,
      ...contentsUnder(path.join(dir, '.e2e')).flat(),
    ].join('\n');
    expect(output).not.toContain(CREDENTIAL_PASSWORD);
  });
});

describe('MCP attachments that leave the held test as it was', { timeout: 60_000 }, () => {
  let dir: string;
  let held: Awaited<ReturnType<typeof pause>>;

  beforeAll(async () => {
    dir = project('await screen.pause();');
    held = await pause(dir);
  }, 60_000);

  afterEach(closeClients);

  afterAll(stopRuns);

  it('lists held tests and their ids when an attachment id is unknown', async () => {
    const { client } = await mcp(dir);
    const unknown = `${held.id.startsWith('a') ? 'b' : 'a'}${held.id.slice(1)}`;
    const reply = await invoke(client, 'open_session', { attach: unknown });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('Held tests:');
    expect(reply.text).toContain(`${held.id}  completes checkout [fake]`);
  });

  it('leaves the test held and attachable again after close_session', async () => {
    const { client } = await mcp(dir);
    const first = await openSession(client, { attach: held.id });
    expect((await invoke(client, 'close_session', { session: first.session })).isError).toBe(false);
    const second = await openSession(client, { attach: held.id });
    expect(second.session).not.toBe(first.session);
    expect(second.text).toContain('path /checkout');
  });

  it('saves a masked attached screenshot to the requested project path', async () => {
    const { client } = await mcp(dir);
    await openSession(client, { attach: held.id });
    const screenshot = await invoke(client, 'tools', { tool: 'screenshot' });
    expect(screenshot.text).toContain('"path"');

    const saved = await invoke(client, 'call', { tool: 'screenshot', args: { path: 'shots/checkout.png' } });
    const file = path.join(dir, 'shots/checkout.png');
    expect(saved.isError, saved.text).toBe(false);
    expect(saved.text).toContain(`Saved to ${file}`);
    expect(readFileSync(file).subarray(1, 4).toString()).toBe('PNG');
    expect(contentsUnder(path.join(dir, '.e2e/results')).map(([name]) => name)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/screenshots\/fake\.png$/)]),
    );
  });

  it('names both e2e versions when attachment protocols differ', async () => {
    const version = packageVersion(import.meta.url, '../../package.json', '0.0.0');
    const socket = net.connect(stepAddress(dir).socket);
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        let text = '';
        socket.setEncoding('utf8');
        socket.once('error', reject);
        socket.on('data', (chunk: string) => {
          text += chunk;
        });
        socket.once('end', () => resolve(text));
        socket.once('connect', () => socket.write('{"type":"hello","protocol":999,"version":"9.9.9"}\n'));
      });
      expect(JSON.parse(reply)).toMatchObject({
        type: 'error',
        category: 'configuration',
        message: expect.stringContaining(`the session client (e2e 9.9.9) and e2e run (e2e ${version})`),
      });
      expect(reply).toContain('Run the same e2e version for both.');
    } finally {
      socket.destroy();
    }
  });

  it('propagates worker telemetryEnabled from a held test config to attached sessions (positive and negative)', async () => {
    const version = packageVersion(import.meta.url, '../../package.json', '0.0.0');

    const enabledEnded: unknown[] = [];
    const enabledHost = createProjectSessionHost({
      cwd: dir,
      version,
      gateway: 'cli',
      headed: false,
      env: ENV,
      log: () => undefined,
      onSessionEnd: (summary) => enabledEnded.push(summary),
    });
    const enabledOpen = await enabledHost.open({ attach: held.id, cwd: dir });
    await enabledHost.close('done', enabledOpen.id);
    expect(enabledEnded).toHaveLength(1);

    const noTelemetryDir = project('await screen.pause();', CONFIG.replace('workers: 1,', 'workers: 1,\n  telemetry: false,'));
    const paused = await pause(noTelemetryDir);
    const disabledEnded: unknown[] = [];
    try {
      const disabledHost = createProjectSessionHost({
        cwd: noTelemetryDir,
        version,
        gateway: 'cli',
        headed: false,
        env: ENV,
        log: () => undefined,
        onSessionEnd: (summary) => disabledEnded.push(summary),
      });
      const disabledOpen = await disabledHost.open({ attach: paused.id, cwd: noTelemetryDir });
      await disabledHost.close('done', disabledOpen.id);
      expect(disabledEnded).toHaveLength(0);
    } finally {
      await sendStep(stepAddress(noTelemetryDir), 'stop').catch(() => undefined);
    }
  });
});
