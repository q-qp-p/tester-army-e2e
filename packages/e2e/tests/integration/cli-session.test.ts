import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { createProject, type FixtureProject } from '../helpers/run-project.ts';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');
const FAKE_ENGINE_URL = pathToFileURL(path.join(PACKAGE_ROOT, 'tests', 'helpers', 'fake-engine.ts')).href;

const SECRET_VALUE = 'sk-cli-session-SUPERSECRET-9999';

const CONFIG = `import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

// Config stdout must be captured into the daemon log, never corrupting CLI output.
console.log('config printed at boot');

export default {
  targets: [{ name: 'web', engine: web({ app: { url: process.env.APP_URL! } }) }],
  credentials: { admin: { username: 'admin', password: 'admin-pass' } },
  secrets: { apiKey: '${SECRET_VALUE}' },
} satisfies E2EConfig;
`;

const SECRET_TARGET_CONFIG = `import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

export default {
  targets: [{ name: 'target-${SECRET_VALUE}', engine: web({ app: { url: process.env.APP_URL! } }) }],
  secrets: { apiKey: '${SECRET_VALUE}', protocolWord: 'opened' },
  output: '.e2e-out-${SECRET_VALUE}',
} satisfies E2EConfig;
`;

const TOOL_SECRET = 'zq9toolsecretvalue';

const SECRET_TOOL_CONFIG = `import type { E2EConfig } from 'e2e';
import { defineTool } from 'e2e/agent';
import { web } from '@e2e-dev/web';
import { z } from 'zod';

export default {
  targets: [{ name: 'web', engine: web({ app: { url: process.env.APP_URL! } }) }],
  secrets: { toolKey: '${TOOL_SECRET}' },
  agents: { default: { tools: {
    lookup_${TOOL_SECRET}: defineTool(
      { description: 'Look up one record.', inputSchema: z.object({ query_${TOOL_SECRET}: z.string().describe('the ${TOOL_SECRET} value') }), execute: async () => 'found' },
      { mutates: false },
    ),
  } } },
} satisfies E2EConfig;
`;

interface CliResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly input?: string },
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    if (options.input !== undefined && child.stdin !== null) {
      child.stdin.end(options.input);
    }
    child.once('error', reject);
    child.once('close', (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

interface TestDaemonMeta {
  readonly pid: number;
  readonly socket: string;
  readonly token: string;
  readonly log: string;
  readonly maxSessions: number;
}

function daemonMeta(sessionDir: string): TestDaemonMeta {
  const files = fs.readdirSync(sessionDir).filter((file) => file.endsWith('.meta.json'));
  expect(files).toHaveLength(1);
  return JSON.parse(fs.readFileSync(path.join(sessionDir, files[0]!), 'utf8')) as TestDaemonMeta;
}

function rawExchange(socketPath: string, lines: readonly string[]): Promise<{ readonly received: string; readonly closedByDaemon: boolean }> {
  return new Promise((resolve, reject) => {
    let received = '';
    const socket = net.connect(socketPath, () => {
      for (const line of lines) socket.write(`${line}\n`);
    });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ received, closedByDaemon: false });
    }, 3_000);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
    });
    socket.once('error', (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
    socket.once('close', () => {
      clearTimeout(timer);
      resolve({ received, closedByDaemon: true });
    });
  });
}

async function waitForDaemonExit(sessionDir: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (fs.readdirSync(sessionDir).some((file) => file.endsWith('.meta.json'))) {
    if (Date.now() >= deadline) throw new Error(`the session daemon did not exit within ${timeoutMs} ms`);
    await sleep(50);
  }
}

let app: FixtureApp;
let project: FixtureProject;
const sessionDirs: string[] = [];

function makeSessionDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cli-sess-'));
  fs.chmodSync(dir, 0o700);
  sessionDirs.push(dir);
  return dir;
}

function baseEnv(sessionDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    APP_URL: app.url,
    E2E_SESSION_DIR: sessionDir,
    E2E_TELEMETRY_DISABLED: '1',
    E2E_UPDATE_CHECK_DISABLED: '1',
  };
}

beforeAll(async () => {
  app = await startFixtureApp();
  project = createProject({
    'e2e.config.ts': CONFIG,
    'secret-target.config.ts': SECRET_TARGET_CONFIG,
    'secret-tool.config.ts': SECRET_TOOL_CONFIG,
    'nested/dir/placeholder.txt': 'ok\n',
  });
});

afterEach(() => {
  for (const dir of sessionDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.meta.json')) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as { pid?: number };
        if (typeof meta.pid === 'number') process.kill(meta.pid, 'SIGTERM');
      } catch {
      }
    }
  }
});

afterAll(async () => {
  for (const dir of sessionDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  project?.cleanup();
  await app?.close();
});

describe('e2e session CLI gateway', { timeout: 60_000 }, () => {
  it('runs a full session lifecycle (open, list, tools, observe, screenshot, run_code, close) and auto-exits the daemon', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    const openData = JSON.parse(opened.stdout) as {
      ok: boolean;
      sessionId: string;
      target: string;
      platform: string;
      text: string;
    };
    expect(openData.ok).toBe(true);
    expect(openData.target).toBe('web');
    expect(openData.platform).toBe('web');
    expect(openData).not.toHaveProperty('pid');
    expect(openData).not.toHaveProperty('reusedDaemon');
    expect(openData.text).toContain('e2e session call observe');
    expect(openData.text).not.toContain('open_session');
    expect(openData.text).not.toContain(SECRET_VALUE);

    const toolsJson = await runCli(['session', 'tools', '--json'], { cwd: project.dir, env });
    expect(toolsJson.status, toolsJson.stderr).toBe(0);
    const catalog = JSON.parse(toolsJson.stdout) as { ok: boolean; tools: { name: string }[] };
    expect(Object.keys(catalog).toSorted()).toEqual(['ok', 'sessionId', 'target', 'tools']);
    expect(catalog.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['observe', 'tap', 'run_code']));

    const tapJson = await runCli(['session', 'tools', 'tap', '--json'], { cwd: project.dir, env });
    expect(tapJson.status, tapJson.stderr).toBe(0);
    const tapContract = JSON.parse(tapJson.stdout) as { tool: { name: string; inputSchema: { properties: Record<string, unknown> } } };
    expect(Object.keys(tapContract).toSorted()).toEqual(['ok', 'sessionId', 'target', 'tool']);
    expect(tapContract.tool.name).toBe('tap');
    expect(tapContract.tool.inputSchema.properties).toHaveProperty('target');

    const runCodeDetail = await runCli(['session', 'tools', 'run_code'], { cwd: project.dir, env });
    expect(runCodeDetail.status, runCodeDetail.stderr).toBe(0);
    expect(runCodeDetail.stdout).toContain('the ones e2e session open lists');
    expect(runCodeDetail.stdout).not.toContain('open_session');

    const tapDetail = await runCli(['session', 'tools', 'tap'], { cwd: project.dir, env });
    expect(tapDetail.status, tapDetail.stderr).toBe(0);
    expect(tapDetail.stdout).toContain('Arguments (JSON Schema):');
    expect(tapDetail.stdout).toContain('"target"');

    const shotPath = path.join(project.dir, 'saved-shot.png');
    const shot = await runCli(['session', 'call', 'screenshot', '--out', shotPath], { cwd: project.dir, env });
    expect(shot.status, shot.stderr).toBe(0);
    expect(shot.stdout).toContain(`Saved screenshot: ${shotPath}`);
    expect(fs.statSync(shotPath).size).toBeGreaterThan(100);

    const unsaved = await runCli(['session', 'call', 'screenshot', '--out', project.dir, '--json'], { cwd: project.dir, env });
    expect(unsaved.status).toBe(3);
    expect(JSON.parse(unsaved.stdout)).toMatchObject({
      ok: false, code: 'ARTIFACT_WRITE_FAILED', category: 'infrastructure', sessionId: openData.sessionId,
    });

    const code = await runCli(['session', 'call', 'run_code', '--file', 'code=-'], {
      cwd: project.dir,
      env,
      input: `console.log("leaked:", ${JSON.stringify(SECRET_VALUE)}); return "ok";`,
    });
    expect(code.status, code.stderr).toBe(0);
    expect(code.stdout).toContain('Returned: "ok"');
    expect(code.stdout).toContain('<secret:apiKey>');
    expect(code.stdout).not.toContain(SECRET_VALUE);

    const liveLog = fs.readFileSync(daemonMeta(sessionDir).log, 'utf8');
    expect(liveLog).toContain('config printed at boot');
    expect(liveLog).not.toContain(SECRET_VALUE);

    const closed = await runCli(['session', 'close', '--json'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);
    const closeData = JSON.parse(closed.stdout) as { ok: boolean; closed: boolean; text: string };
    expect(closeData).toMatchObject({ ok: true, closed: true });
    expect(closeData.text).toContain(`Session ${openData.sessionId} closed`);

    let remaining: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      remaining = fs.readdirSync(sessionDir);
      if (remaining.length === 0) break;
      await sleep(100);
    }
    expect(remaining).toEqual([]);

    const afterClose = await runCli(['session', 'call', 'observe'], { cwd: project.dir, env });
    expect(afterClose.status).toBe(2);
    expect(afterClose.stderr).toContain('NO_SESSION');

    const closeAgain = await runCli(['session', 'close', '--all', '--json'], { cwd: project.dir, env });
    expect(closeAgain.status, closeAgain.stderr).toBe(0);
    expect(JSON.parse(closeAgain.stdout)).toMatchObject({ ok: true, closed: false });
  });

  it('routes subdirectory calls, relative --config paths on a reused daemon, and --session from another directory', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const nestedDir = path.join(project.dir, 'nested', 'dir');

    const first = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(first.status, first.stderr).toBe(0);
    const firstData = JSON.parse(first.stdout) as { sessionId: string };
    const { pid } = daemonMeta(sessionDir);

    const second = await runCli(['session', 'open', '--config', '../../e2e.config.ts', '--json'], { cwd: nestedDir, env });
    expect(second.status, second.stderr).toBe(0);
    const secondData = JSON.parse(second.stdout) as { sessionId: string };
    expect(daemonMeta(sessionDir).pid).toBe(pid);

    const listed = await runCli(['session', 'list', '--json'], { cwd: nestedDir, env });
    expect(listed.status, listed.stderr).toBe(0);
    const listData = JSON.parse(listed.stdout) as { sessions: { id: string; scope: string }[] };
    expect(listData.sessions.map((s) => s.id)).toEqual([firstData.sessionId, secondData.sessionId]);
    expect(listData.sessions[0]).not.toHaveProperty('pid');
    expect(listData.sessions[0]?.scope).toBe(path.join(project.dir, 'e2e.config.ts'));

    const all = await runCli(['session', 'list', '--all'], { cwd: nestedDir, env });
    expect(all.status, all.stderr).toBe(0);
    expect(all.stdout.split('\n')[0]).toMatch(/IDLE\s+SCOPE$/);
    expect(all.stdout).toContain(path.join(project.dir, 'e2e.config.ts'));

    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cli-elsewhere-'));
    try {
      const obs = await runCli(['session', 'call', 'observe', '--session', firstData.sessionId], { cwd: elsewhere, env });
      expect(obs.status, obs.stderr).toBe(0);
      expect(obs.stdout).toContain('Current screen');
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }

    const closed = await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);
  });

  it('maps error categories to CLI exit codes (POLICY_DENIED -> 2, UNKNOWN_TOOL -> 2, INVALID_ARGUMENT -> 2, LOCATOR_NOT_FOUND -> 1)', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);

    try {
      const denied = await runCli(['session', 'call', 'navigate', '{"url":"file:///etc/passwd"}'], { cwd: project.dir, env });
      expect(denied.status).toBe(2);
      expect(denied.stderr).toContain('POLICY_DENIED');

      const unknown = await runCli(['session', 'call', 'not_a_real_tool'], { cwd: project.dir, env });
      expect(unknown.status).toBe(2);
      expect(unknown.stderr).toContain('UNKNOWN_TOOL');

      const badArgs = await runCli(['session', 'call', 'tap', '{"wrong":1}'], { cwd: project.dir, env });
      expect(badArgs.status).toBe(2);
      expect(badArgs.stderr).toContain('INVALID_ARGUMENT');
      expect(badArgs.stderr).toContain('e2e session tools tap');

      const badNode = await runCli(['session', 'call', 'tap', '{"target":"n99999"}'], { cwd: project.dir, env });
      expect(badNode.status).toBe(1);
      expect(badNode.stderr).toContain('LOCATOR_NOT_FOUND');

      const badNodeJson = await runCli(['session', 'call', 'tap', '{"target":"n99999"}', '--json'], { cwd: project.dir, env });
      expect(badNodeJson.status).toBe(1);
      const toolFailure = JSON.parse(badNodeJson.stdout) as Record<string, unknown>;
      expect(toolFailure).toMatchObject({ ok: false, code: 'LOCATOR_NOT_FOUND', category: 'test', message: expect.stringContaining('LOCATOR_NOT_FOUND') });
      expect(toolFailure).toHaveProperty('sessionId');
      expect(toolFailure).toHaveProperty('content');
      expect(toolFailure).not.toHaveProperty('errorCode');

      const unknownJson = await runCli(['session', 'call', 'not_a_real_tool', '--json'], { cwd: project.dir, env });
      expect(unknownJson.status).toBe(2);
      expect(JSON.parse(unknownJson.stdout)).toEqual({
        ok: false,
        code: 'UNKNOWN_TOOL',
        category: 'configuration',
        message: expect.stringContaining('UNKNOWN_TOOL: tool "not_a_real_tool"'),
        sessionId: expect.any(String),
        content: [{ type: 'text', text: expect.stringContaining('not_a_real_tool') }],
      });
    } finally {
      await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    }
  });

  it('redacts secrets from structured metadata without corrupting protocol discriminators', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--config', 'secret-target.config.ts', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    expect(opened.stdout).not.toContain(SECRET_VALUE);
    expect(opened.stdout).toContain('<secret:apiKey>');
    expect((JSON.parse(opened.stdout) as { outputDir?: string }).outputDir).toBeUndefined();

    const listed = await runCli(['session', 'list', '--config', 'secret-target.config.ts', '--json'], { cwd: project.dir, env });
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout).not.toContain(SECRET_VALUE);
    expect(listed.stdout).toContain('<secret:apiKey>');

    const shot = await runCli(['session', 'call', 'screenshot', '--config', 'secret-target.config.ts', '--json'], { cwd: project.dir, env });
    expect(shot.status, shot.stderr).toBe(0);
    expect(shot.stdout).not.toContain(SECRET_VALUE);
    const content = (JSON.parse(shot.stdout) as { content: { type: string; path?: string }[] }).content;
    const saved = content.find((part) => part.type === 'image')!;
    expect(saved.path!.startsWith(sessionDir)).toBe(true);
    expect(fs.existsSync(saved.path!)).toBe(true);

    await runCli(['session', 'close', '--config', 'secret-target.config.ts', '--all'], { cwd: project.dir, env });
  });

  it("redacts a secret in a project tool's name from tools --json, and passes its schema as written", async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const config = ['--config', 'secret-tool.config.ts'];

    const opened = await runCli(['session', 'open', ...config, '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    try {
      const listed = await runCli(['session', 'tools', ...config, '--json'], { cwd: project.dir, env });
      expect(listed.status, listed.stderr).toBe(0);
      const { tools } = JSON.parse(listed.stdout) as { tools: { name: string; project: boolean; inputSchema: { properties: Record<string, unknown> } }[] };
      const lookup = tools.find((tool) => tool.project);
      expect(lookup?.name).toBe('lookup_<secret:toolKey>');
      expect(lookup?.inputSchema.properties).toEqual({ [`query_${TOOL_SECRET}`]: { type: 'string', description: `the ${TOOL_SECRET} value` } });

      const detail = await runCli(['session', 'tools', `lookup_${TOOL_SECRET}`, ...config, '--json'], { cwd: project.dir, env });
      expect(detail.status, detail.stderr).toBe(0);
      expect(JSON.parse(detail.stdout)).toMatchObject({ tool: { name: 'lookup_<secret:toolKey>', inputSchema: { required: [`query_${TOOL_SECRET}`] } } });

      const called = await runCli(['session', 'call', `lookup_${TOOL_SECRET}`, JSON.stringify({ [`query_${TOOL_SECRET}`]: 'x' }), ...config, '--json'], { cwd: project.dir, env });
      expect(called.status, called.stderr).toBe(0);
      expect(called.stdout).not.toContain(TOOL_SECRET);
      expect(JSON.parse(called.stdout)).toMatchObject({ ok: true });
      const failed = await runCli(['session', 'call', `lookup_${TOOL_SECRET}`, '{}', ...config, '--json'], { cwd: project.dir, env });
      expect(failed.status).toBe(2);
      expect(failed.stdout).not.toContain(TOOL_SECRET);
      expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
    } finally {
      await runCli(['session', 'close', ...config, '--all'], { cwd: project.dir, env });
    }
  });

  it('handles concurrent e2e session open calls without failing or orphaning the winning daemon', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const [a, b] = await Promise.all([
      runCli(['session', 'open', '--json'], { cwd: project.dir, env }),
      runCli(['session', 'open', '--json'], { cwd: project.dir, env }),
    ]);
    expect(a.status, a.stderr).toBe(0);
    expect(b.status, b.stderr).toBe(0);

    const dataA = JSON.parse(a.stdout) as { sessionId: string };
    const dataB = JSON.parse(b.stdout) as { sessionId: string };
    daemonMeta(sessionDir);
    expect(dataA.sessionId).not.toBe(dataB.sessionId);

    const listed = await runCli(['session', 'list', '--json'], { cwd: project.dir, env });
    expect(listed.status, listed.stderr).toBe(0);
    const { sessions } = JSON.parse(listed.stdout) as { sessions: { id: string }[] };
    expect(sessions.map((s) => s.id).toSorted()).toEqual([dataA.sessionId, dataB.sessionId].toSorted());

    const closed = await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);
  });

  it('opens a valid session every time beside a concurrent open that fails, starting with no daemon', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    for (let round = 0; round < 5; round += 1) {
      const [valid, invalid] = await Promise.all([
        runCli(['session', 'open', '--target', 'web', '--json'], { cwd: project.dir, env }),
        runCli(['session', 'open', '--target', 'nope', '--json'], { cwd: project.dir, env }),
      ]);
      expect(valid.status, `round ${round}: ${valid.stdout}${valid.stderr}`).toBe(0);
      expect(JSON.parse(valid.stdout)).toMatchObject({ ok: true, target: 'web' });
      expect(invalid.status, `round ${round}: ${invalid.stdout}${invalid.stderr}`).toBe(2);
      expect(JSON.parse(invalid.stdout)).toMatchObject({ ok: false, code: 'UNKNOWN_TARGET' });

      const closed = await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
      expect(closed.status, closed.stderr).toBe(0);
      await waitForDaemonExit(sessionDir);
    }
  });

  it.skipIf(process.platform === 'win32')('opens a config and a symlink to it on one daemon', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const alias = path.join(project.dir, 'alias.config.ts');
    fs.symlinkSync(path.join(project.dir, 'e2e.config.ts'), alias);

    try {
      const first = await runCli(['session', 'open', '--config', 'e2e.config.ts', '--json'], { cwd: project.dir, env });
      expect(first.status, first.stdout + first.stderr).toBe(0);
      const { pid } = daemonMeta(sessionDir);

      const second = await runCli(['session', 'open', '--config', 'alias.config.ts', '--json'], { cwd: project.dir, env });
      expect(second.status, second.stdout + second.stderr).toBe(0);
      expect(second.stdout).not.toContain('CONFIG_IN_USE');
      expect(daemonMeta(sessionDir).pid).toBe(pid);
    } finally {
      await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
      fs.rmSync(alias, { force: true });
    }
  });

  it('never deletes the winning daemon socket or metadata when a second daemon is refused', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    const { sessionId } = JSON.parse(opened.stdout) as { sessionId: string };

    const dup = await runCli(
      ['session', '__serve', '--scope', path.join(project.dir, 'e2e.config.ts')],
      { cwd: project.dir, env },
    );
    expect(dup.status).toBe(2);

    const listed = await runCli(['session', 'list', '--json'], { cwd: project.dir, env });
    expect(listed.status, listed.stderr).toBe(0);
    const { sessions } = JSON.parse(listed.stdout) as { sessions: { id: string }[] };
    expect(sessions.map((s) => s.id)).toEqual([sessionId]);

    await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
  });

  it('opens a configless session with --engine and --url in a directory without e2e.config.ts', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cli-bare-'));

    try {
      const opened = await runCli(['session', 'open', '--engine', '@e2e-dev/web', '--url', app.url], { cwd: bareDir, env });
      expect(opened.status, opened.stderr).toBe(0);
      expect(opened.stdout).toContain('no config file: one target on @e2e-dev/web');

      const obs = await runCli(['session', 'call', 'observe'], { cwd: bareDir, env });
      expect(obs.status, obs.stderr).toBe(0);
      expect(obs.stdout).toContain('Current screen');

      const closed = await runCli(['session', 'close'], { cwd: bareDir, env });
      expect(closed.status, closed.stderr).toBe(0);
    } finally {
      fs.rmSync(bareDir, { recursive: true, force: true });
    }
  });

  it('recovers from stale metadata and socket files left behind by a killed daemon', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    const { pid } = daemonMeta(sessionDir);
    process.kill(pid, 'SIGKILL');

    for (let i = 0; i < 100 && isPidAlive(pid); i += 1) await sleep(20);
    expect(isPidAlive(pid)).toBe(false);
    const reopened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(reopened.status, reopened.stderr).toBe(0);
    const second = JSON.parse(reopened.stdout) as { ok: boolean };
    expect(second.ok).toBe(true);
    expect(daemonMeta(sessionDir).pid).not.toBe(pid);

    const closed = await runCli(['session', 'close'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);
  });

  it('refuses invalid CLI usage, conflicting flags, and empty args before starting a daemon', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const refused: readonly (readonly [args: readonly string[], message: string])[] = [
      [['open', '--url', 'http://localhost:3000'], 'e2e session open: --url requires --engine'],
      [['open', '--engine', '@e2e-dev/web', '--url', 'http://localhost:3000'], 'e2e session open: --engine opens a session where there is no config file'],
      [['list', '--all', '--config', 'e2e.config.ts'], "option '--config <path>' cannot be used with option '--all'"],
      [['close', '--all', '--session', 'abc'], "option '--session <id>' cannot be used with option '--all'"],
      [['call'], "missing required argument 'tool'"],
      [['call', '--bogus', 'observe'], "unknown option '--bogus'"],
      [['call', ''], 'tool name must not be empty'],
      [['call', 'screenshot', '--out', ''], '--out must not be empty'],
    ];
    for (const [args, message] of refused) {
      const result = await runCli(['session', ...args, '--json'], { cwd: project.dir, env });
      expect(result.status, `${args.join(' ')}\n${result.stdout}${result.stderr}`).toBe(2);
      expect(result.stderr, args.join(' ')).toBe('');
      expect(JSON.parse(result.stdout), args.join(' ')).toEqual({
        ok: false,
        code: 'INVALID_ARGUMENT',
        category: 'configuration',
        message: expect.stringContaining(message),
      });
    }

    const help = await runCli(['session', 'call', '--help', '--json'], { cwd: project.dir, env });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('Usage: e2e session call');

    const fakeKey = 'sk-proj-usage-secret-9876543210';
    const leaked = await runCli(['session', 'call', `--${fakeKey}`, 'observe', '--json'], {
      cwd: project.dir,
      env: { ...env, OPENAI_API_KEY: fakeKey },
    });
    expect(leaked.status).toBe(2);
    expect(leaked.stdout).not.toContain(fakeKey);
    expect(JSON.parse(leaked.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });

    expect(fs.readdirSync(sessionDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports an unwritable session directory as an infrastructure error', async () => {
    const roDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cli-ro-'));
    try {
      fs.chmodSync(roDir, 0o500);
      const ro = await runCli(['session', 'open', '--json'], { cwd: project.dir, env: baseEnv(roDir) });
      expect(ro.status).toBe(3);
      expect(JSON.parse(ro.stdout)).toMatchObject({ ok: false, code: 'SESSION_DAEMON_FAILED', category: 'infrastructure' });
    } finally {
      fs.chmodSync(roDir, 0o700);
      fs.rmSync(roDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('cancels an in-flight call on SIGINT with exit 130 while keeping the session alive', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);

    const marker = path.join(sessionDir, 'run-code-started');
    const afterWait = path.join(sessionDir, 'run-code-finished');
    const code = `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, '1'); await screen.getByText('never-appears-xyz').waitFor({ timeout: 30000 }); fs.writeFileSync(${JSON.stringify(afterWait)}, '1');`;

    try {
      const child = spawn(
        process.execPath,
        [CLI, 'session', 'call', 'run_code', JSON.stringify({ code, timeout: 30000 }), '--json'],
        { cwd: project.dir, env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });

      for (let i = 0; i < 100 && !fs.existsSync(marker); i += 1) {
        await sleep(50);
      }
      expect(fs.existsSync(marker)).toBe(true);

      const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
      child.kill('SIGINT');

      expect(await exited).toBe(130);
      expect(JSON.parse(stdout)).toEqual({ ok: false, code: 'INTERRUPTED', category: 'interrupted', message: 'interrupted' });

      const obsStarted = Date.now();
      const obs = await runCli(['session', 'call', 'observe'], { cwd: project.dir, env });
      expect(obs.status, obs.stderr).toBe(0);
      expect(obs.stdout).toContain('Current screen');
      expect(Date.now() - obsStarted).toBeLessThan(10_000);
      expect(fs.existsSync(afterWait)).toBe(false);
    } finally {
      await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    }
  });

  it.skipIf(process.platform === 'win32')('cancels a wait run_code started before its first await, so close finds no call left running', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);

    try {
      const marker = path.join(sessionDir, 'wait-started');
      const code = `process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); await screen.getByText("absent nowhere").waitFor({ timeout: 30000 });`;
      const child = spawn(process.execPath, [CLI, 'session', 'call', 'run_code', '--file', 'code=-', '--json'], { cwd: project.dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.end(code);
      const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
      for (let i = 0; i < 100 && !fs.existsSync(marker); i += 1) await sleep(50);
      expect(fs.existsSync(marker)).toBe(true);
      child.kill('SIGINT');
      expect(await exited).toBe(130);

      const obs = await runCli(['session', 'call', 'observe'], { cwd: project.dir, env });
      expect(obs.status, obs.stderr).toBe(0);

      const closed = await runCli(['session', 'close', '--json'], { cwd: project.dir, env });
      expect(closed.status, closed.stdout + closed.stderr).toBe(0);
      expect(closed.stdout).not.toContain('STEP_NOT_AWAITED');
    } finally {
      await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    }
  });

  it('refuses a wrong token and anything sent before hello without running it', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    const { sessionId } = JSON.parse(opened.stdout) as { sessionId: string };
    const meta = daemonMeta(sessionDir);

    try {
      const wrongToken = await rawExchange(meta.socket, [
        JSON.stringify({ protocol: 1, version: 'test', token: 'f'.repeat(meta.token.length), request: { type: 'close', all: true } }),
      ]);
      expect(wrongToken.closedByDaemon).toBe(true);
      const replies = wrongToken.received.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(replies).toEqual([{ type: 'error', category: 'configuration', code: 'POLICY_DENIED', message: expect.any(String) }]);

      const unauthenticated = await rawExchange(meta.socket, [JSON.stringify({ type: 'close', all: true })]);
      expect(unauthenticated).toEqual({ received: '', closedByDaemon: true });

      const malformed = await rawExchange(meta.socket, ['not json']);
      expect(malformed).toEqual({ received: '', closedByDaemon: true });

      const listed = await runCli(['session', 'list', '--json'], { cwd: project.dir, env });
      expect(listed.status, listed.stderr).toBe(0);
      expect((JSON.parse(listed.stdout) as { sessions: { id: string }[] }).sessions.map((session) => session.id)).toEqual([sessionId]);
      expect(daemonMeta(sessionDir).pid).toBe(meta.pid);
    } finally {
      await runCli(['session', 'close', '--all'], { cwd: project.dir, env });
    }
  });

  it.skipIf(process.platform === 'win32')('waits for a retiring daemon before opening on a fresh one', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const cwd = project.dir;
    const marker = path.join(sessionDir, 'retiring');
    fs.writeFileSync(path.join(cwd, 'slow.config.ts'), `
      import { existsSync, writeFileSync } from 'node:fs';
      import { createFakeEngine } from ${JSON.stringify(FAKE_ENGINE_URL)};
      const { engine } = createFakeEngine({ async onDispose() {
        if (!existsSync(${JSON.stringify(marker)})) {
          writeFileSync(${JSON.stringify(marker)}, '');
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
      } });
      export default { targets: [{ name: 'fake', engine }] };
    `);
    const open = ['session', 'open', '--config', 'slow.config.ts', '--json'];
    const first = await runCli(open, { cwd, env });
    expect(first.status, first.stdout).toBe(0);
    const { pid } = daemonMeta(sessionDir);
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await sleep(50);
    expect(fs.existsSync(marker)).toBe(true);
    const next = await runCli(open, { cwd, env });
    expect(next.status, next.stdout).toBe(0);
    expect(daemonMeta(sessionDir).pid).not.toBe(pid);
    await runCli(['session', 'close', '--config', 'slow.config.ts'], { cwd, env });
  });

  it('opens again right after a close, while the old daemon is still shutting down', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const first = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(first.status, first.stderr).toBe(0);
    const { pid } = daemonMeta(sessionDir);
    const closed = await runCli(['session', 'close'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);

    const reopened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(reopened.status, reopened.stdout + reopened.stderr).toBe(0);
    expect(JSON.parse(reopened.stdout)).toMatchObject({ ok: true });
    expect(daemonMeta(sessionDir).pid).not.toBe(pid);

    const closedAgain = await runCli(['session', 'close'], { cwd: project.dir, env });
    expect(closedAgain.status, closedAgain.stderr).toBe(0);
  });

  it('exits a daemon that never opened a session once close --all disconnects', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);

    const serving = runCli(['session', '__serve', '--scope', path.join(project.dir, 'e2e.config.ts')], { cwd: project.dir, env });
    for (let i = 0; i < 200 && !fs.readdirSync(sessionDir).some((file) => file.endsWith('.meta.json')); i += 1) await sleep(50);
    daemonMeta(sessionDir);

    const closed = await runCli(['session', 'close', '--all', '--json'], { cwd: project.dir, env });
    expect(closed.status, closed.stderr).toBe(0);
    expect(JSON.parse(closed.stdout)).toMatchObject({ ok: true, closed: false });

    await waitForDaemonExit(sessionDir);
    expect((await serving).status).toBe(0);
  });

  it('keeps redacted crash logs intact without leaking late secret writes after an uncaught daemon error', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const crashConfig = path.join(project.dir, 'crash.config.ts');
    const crashSecret = 'sk-crash-late-secret-7777';
    fs.writeFileSync(
      crashConfig,
      `import { defineTool } from 'e2e/agent';
import { z } from 'zod';
import { createFakeEngine } from ${JSON.stringify(FAKE_ENGINE_URL)};
const { engine } = createFakeEngine();
export default {
  targets: [{ name: 'fake', engine }],
  secrets: { crashKey: ${JSON.stringify(crashSecret)} },
  agents: { default: { tools: {
    trigger_crash: defineTool({
      description: 'Crash the daemon with late secret writes.',
      inputSchema: z.object({}),
      execute: async () => {
        setInterval(() => console.log('late ' + ${JSON.stringify(crashSecret)}), 30);
        setTimeout(() => { throw new Error('uncaught boom ' + ${JSON.stringify(crashSecret)}); }, 20);
        return 'scheduled';
      },
    }, { mutates: true }),
  } } },
};
`,
    );
    try {
      const opened = await runCli(['session', 'open', '--config', 'crash.config.ts', '--json'], { cwd: project.dir, env });
      expect(opened.status, opened.stdout + opened.stderr).toBe(0);
      const { pid, log } = daemonMeta(sessionDir);
      await runCli(['session', 'call', 'trigger_crash', '--config', 'crash.config.ts'], { cwd: project.dir, env });
      for (let i = 0; i < 100 && isPidAlive(pid); i += 1) await sleep(50);
      expect(isPidAlive(pid)).toBe(false);
      expect(fs.existsSync(log)).toBe(true);
      const contents = fs.readFileSync(log, 'utf8');
      expect(contents).toContain('[error] uncaught:');
      expect(contents).toContain('<secret:crashKey>');
      expect(contents).not.toContain(crashSecret);
    } finally {
      fs.rmSync(crashConfig, { force: true });
    }
  });

  it('still exits 1 and marks a failed grammar action as isError even when "failed" is a registered secret', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const failedConfig = path.join(project.dir, 'failed-secret.config.ts');
    fs.writeFileSync(
      failedConfig,
      `import { createFakeEngine } from ${JSON.stringify(FAKE_ENGINE_URL)};
export default { targets: [{ name: 'fake', engine: createFakeEngine().engine }], secrets: { word: 'failed' } };
`,
    );
    try {
      const opened = await runCli(['session', 'open', '--config', 'failed-secret.config.ts', '--json'], { cwd: project.dir, env });
      expect(opened.status, opened.stdout + opened.stderr).toBe(0);
      const tapped = await runCli(['session', 'call', 'tap', '{"target":"n99999"}', '--config', 'failed-secret.config.ts', '--json'], { cwd: project.dir, env });
      expect(tapped.status).toBe(1);
      expect(JSON.parse(tapped.stdout)).toMatchObject({ ok: false, code: 'LOCATOR_NOT_FOUND', category: 'test' });
    } finally {
      await runCli(['session', 'close', '--config', 'failed-secret.config.ts', '--all'], { cwd: project.dir, env });
      fs.rmSync(failedConfig, { force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('reports the daemon pid when a wedged run_code blocks follow-up commands', async () => {
    const sessionDir = makeSessionDir();
    const env = baseEnv(sessionDir);
    const opened = await runCli(['session', 'open', '--json'], { cwd: project.dir, env });
    expect(opened.status, opened.stderr).toBe(0);
    const { pid } = daemonMeta(sessionDir);

    const marker = path.join(sessionDir, 'wedged.marker');
    const code = `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, '1'); while(true){}`;
    const wedged = spawn(process.execPath, [CLI, 'session', 'call', 'run_code', JSON.stringify({ code })], {
      cwd: project.dir,
      env,
      stdio: 'ignore',
    });

    try {
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(marker) && Date.now() < deadline) await sleep(25);
      expect(fs.existsSync(marker)).toBe(true);

      const closed = await runCli(['session', 'close', '--all', '--json'], { cwd: project.dir, env });
      expect(closed.status).toBe(3);
      expect(JSON.parse(closed.stdout)).toMatchObject({
        ok: false,
        code: 'SESSION_DAEMON_FAILED',
        category: 'infrastructure',
        message: expect.stringContaining(`pid ${pid}`),
      });
    } finally {
      wedged.kill('SIGKILL');
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
        }
        const killDeadline = Date.now() + 2_000;
        while (isPidAlive(pid) && Date.now() < killDeadline) await sleep(25);
      }
    }
  });
});
