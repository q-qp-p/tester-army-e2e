import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Report } from '../../src/run-types.ts';
import { unsupportedRuntimeMessage } from '../../src/internal/runtime.ts';
import { startMethodServer, useServers } from '../helpers/recording-server.ts';
import { createTypeScriptProject, FILES, LOCAL_ENGINE, PACKAGE_ROOT, writeFiles } from '../helpers/typescript-project.ts';

const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');

function findBun(): { readonly path: string; readonly version: string } | undefined {
  const required = process.env['E2E_BUN'];
  const found = spawnSync(required || 'bun', ['-e', 'process.stdout.write(`${process.execPath}\\n${Bun.version}`)'], { encoding: 'utf8' });
  if (found.status === 0) {
    const [execPath = '', version = ''] = found.stdout.split('\n');
    return { path: execPath, version };
  }
  if (required) throw new Error(`E2E_BUN=${required} does not run: ${found.error?.message ?? found.stderr}`);
  return undefined;
}

const bun = process.platform === 'win32' ? undefined : findBun();
const supported = bun !== undefined && unsupportedRuntimeMessage({ node: '0.0.0', bun: bun.version }) === undefined;

function edit(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the TypeScript fixture no longer holds ${from}`);
  return text.replace(from, to);
}

const RUNTIME_TEST = `import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'e2e';

await new Promise((resolve) => setTimeout(resolve, 5));

test('runs on Bun with no Node.js on PATH', () => {
  expect(process.versions.bun).toBeDefined();
  const node = (process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, 'node')).find((file) => existsSync(file));
  expect(node === undefined ? process.execPath : realpathSync(node)).toBe(realpathSync(process.execPath));
});
`;

const BUN_FILES: Readonly<Record<string, string>> = {
  ...FILES,
  'tests/features.e2e.ts': [
    ["import { Role as RoleImport } from '#legacy/enums';\n", ''],
    ["expect([Role.Owner, RoleImport.Owner]).toEqual(['OWNER', 'OWNER']);", "expect(Role.Owner).toBe('OWNER');"],
    ["'lib/thrower.cts:4:9'", "'lib/thrower.cts:4:'"],
    ["'lib/thrower-sloppy.cts:2:9'", "'lib/thrower-sloppy.cts:2:'"],
  ].reduce((text, [from, to]) => edit(text, from!, to!), FILES['tests/features.e2e.ts']!),
  'lib/cjs-helper.cts': edit(FILES['lib/cjs-helper.cts']!, '@track\nclass Decorated {}\n', 'class Decorated {}\ntrack(Decorated);\n'),
  'tests/runtime.e2e.ts': RUNTIME_TEST,
  'lib/race/a.ts': 'export const value = 1;\n',
  'lib/race/b.cjs': "module.exports = require('./a.ts');\n",
  'lib/race/graph.ts': "import b from './b.cjs';\nimport { value } from './a.ts';\n\nawait Promise.resolve();\nexport const got = value + b.value;\n",
  'tests/require-esm.e2e.ts': "import { expect, test } from 'e2e';\n\ntest('a CommonJS file requires an ES module of a graph that awaits', async () => {\n  const { got } = await import('../lib/race/graph.ts');\n  expect(got).toBe(2);\n});\n",
};

let dir: string;
let bin: string;
let env: NodeJS.ProcessEnv;

function runBun(args: readonly string[], extra: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(path.join(bin, 'bun'), [...args], { cwd: dir, env: { ...env, ...extra }, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const failureCode = typeof error?.code === 'number' ? error.code : 1;
      const code = error === null ? 0 : failureCode;
      resolve({ code, stdout: stripVTControlCharacters(stdout), stderr: stripVTControlCharacters(stderr) });
    });
  });
}

describe.runIf(bun !== undefined && !supported)('the CLI on a Bun older than it supports', () => {
  it('refuses to start, naming the floor', () => {
    const result = spawnSync(bun!.path, [CLI, '--version'], { encoding: 'utf8' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`e2e requires Bun 1.4.3 or newer; this is Bun ${bun!.version}`);
  });
});

describe.runIf(bun !== undefined && (supported || Boolean(process.env['E2E_BUN'])))('the CLI on Bun', () => {
  const serve = useServers(afterEach);

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-bun-runtime-'));
    bin = path.join(dir, '.bin');
    mkdirSync(bin);
    symlinkSync(bun!.path, path.join(bin, 'bun'));
    const entries = (process.env['PATH'] ?? '').split(path.delimiter).filter((entry) => entry !== '');
    const git = entries.map((entry) => path.join(entry, 'git')).find((file) => existsSync(file));
    if (git !== undefined) symlinkSync(git, path.join(bin, 'git'));
    const { NODE: _, npm_node_execpath: __, ...inherited } = process.env;
    env = { ...inherited, PATH: [bin, ...entries.filter((entry) => !existsSync(path.join(entry, 'node')))].join(path.delimiter) };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('sends text bodies with a default content type and omits URL fragments from responses', async () => {
    const server = await serve(({ url, headers }, response) => {
      if (url === '/redirect') {
        response.writeHead(307, { location: '/echo?q=%23tag#section' }).end();
        return;
      }
      response.end(headers['content-type'] ?? 'none');
    });
    const file = `import { expect, test } from 'e2e';

test('text bodies default to text/plain unless the caller sets a content type', async ({ request }) => {
  const url = '${server.url}/echo';
  const empty = await request.post(url, { body: '' });
  expect(await empty.text()).toBe('text/plain;charset=UTF-8');
  const csv = await request.post(url, { body: 'a,b', headers: { 'Content-Type': 'text/csv' } });
  expect(await csv.text()).toBe('text/csv');
  const absent = await request.post(url);
  expect(await absent.text()).toBe('none');
});

test('a redirect keeps the text body type and drops only the URL fragment', async ({ request }) => {
  const response = await request.post('${server.url}/redirect#first', { body: 'hello' });
  expect(response.url).toBe('${server.url}/echo?q=%23tag');
  const copy = response.clone();
  expect(copy.url).toBe(response.url);
  expect(copy.clone().url).toBe(response.url);
  expect(await response.text()).toBe('text/plain;charset=UTF-8');
  const direct = await request.get('${server.url}/echo#');
  expect(direct.url).toBe('${server.url}/echo');
  const manual = await request.get('${server.url}/redirect#kept', { redirect: 'manual' });
  expect(manual.url).toBe('${server.url}/redirect');
});
`;
    createTypeScriptProject(dir, { type: 'module' }, { ...BUN_FILES, 'tests/request.e2e.ts': file });
    const { code, stdout, stderr } = await runBun([CLI, 'run', '--no-cache', 'tests/request.e2e.ts', '--workers', '1']);
    expect(code, stdout + stderr).toBe(0);
    expect(stdout).toContain('2 passed');
  });

  it('classifies refused redirects and aborts and keeps the abort reason out of assertion failures', async () => {
    const server = await serve((_, response) => { response.writeHead(302, { location: '/next' }).end(); });
    const file = `import assert from 'node:assert/strict';
import { expect, test } from 'e2e';

test('request failures', async ({ request }) => {
  const url = '${server.url}';
  await assert.rejects(request.get(url, { redirect: 'error' }), { kind: 'redirect' });
  assert.ok(process.env.ABORT_MARKER);
  const reason = new Error(process.env.ABORT_MARKER);
  const error = await request.get(url, { signal: AbortSignal.abort(reason) }).catch((caught) => caught);
  expect(error.kind).toBe('aborted');
  expect(error.cause).toBe(reason);
  expect(() => { throw new Error('different'); }).toThrow(error);
});
`;
    createTypeScriptProject(dir, { type: 'module' }, { ...BUN_FILES, 'tests/failures.e2e.ts': file });
    const marker = crypto.randomUUID();
    const { code, stdout, stderr } = await runBun([CLI, 'run', '--no-cache', 'tests/failures.e2e.ts'], { ABORT_MARKER: marker });
    expect(code).toBe(1);
    const reports = path.join(dir, '.e2e');
    const report = JSON.parse(readFileSync(path.join(reports, 'report.json'), 'utf8')) as Report;
    const result = report.run.results.find((entry) => entry.titlePath.at(-1) === 'request failures');
    expect(result?.attempts.at(-1)?.error, stdout + stderr).toMatchObject({
      code: 'ASSERTION_FAILED',
      message: expect.stringContaining('expected the function to throw an error with the message'),
      source: { file: 'tests/failures.e2e.ts', line: file.split('\n').findIndex((line) => line.includes('.toThrow(error)')) + 1 },
    });
    expect((stdout + stderr).includes(marker)).toBe(false);
    const files = readdirSync(reports, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
    expect(files.filter((artifact) => readFileSync(artifact).includes(marker))).toEqual([]);
  });

  it('hands a test the first chunk of a response while the server still holds the rest', async () => {
    let held: ServerResponse | undefined;
    const server = await serve(({ url }, response) => {
      if (url === '/ack') {
        held?.end('last');
        response.writeHead(204).end();
        return;
      }
      held = response;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('first');
    });
    const file = `import assert from 'node:assert/strict';
import { test } from 'e2e';

test('a response arrives with its headers and its body streams', async ({ request }) => {
  const reply = await request.get('${server.url}/events');
  const reader = reply.body.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), 'first');
  assert.equal((await request.post('${server.url}/ack')).status, 204);
  assert.equal(decoder.decode((await reader.read()).value), 'last');
  assert.equal((await reader.read()).done, true);
});
`;
    createTypeScriptProject(dir, { type: 'module' }, { ...BUN_FILES, 'tests/stream.e2e.ts': file });
    const { code, stdout, stderr } = await runBun([CLI, 'run', '--no-cache', 'tests/stream.e2e.ts', '--workers', '1']);
    expect(code, stdout + stderr).toBe(0);
    expect(server.requests.map(({ url }) => url)).toEqual(['/events', '/ack']);
  });

  it('sends streams and refuses methods or options Bun would silently change', async () => {
    const server = await serve(({ body }, response) => { response.end(body); });
    await using verbs = await startMethodServer();
    const preservesPurge = !bun!.version.startsWith('1.4.');
    const file = `import assert from 'node:assert/strict';
import { test } from 'e2e';

test('the server sees only the intended requests', async ({ request }) => {
  const url = '${server.url}';
  await request.fetch(url, { method: 'deLEte' });
  async function* parts() { yield 'start'; yield 'end'; }
  const sent = await request.patch(url, { body: parts(), duplex: 'half' });
  assert.equal(await sent.text(), 'startend');
  const purge = request.fetch('${verbs.url}', { method: 'Purge' });
  if (${preservesPurge}) assert.equal((await purge).status, 200);
  else await assert.rejects(purge, { code: 'INVALID_ARGUMENT' });
  await assert.rejects(request.fetch('${verbs.url}', { method: 'patch' }), { code: 'INVALID_ARGUMENT' });
  for (const options of [
    { cache: 'only-if-cached' }, { priority: 'urgent' },
    { integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' },
    { referrer: url }, { referrerPolicy: 'unsafe-url' },
  ]) {
    await assert.rejects(request.fetch(url, options), { code: 'INVALID_ARGUMENT' });
  }
});
`;
    createTypeScriptProject(dir, { type: 'module' }, { ...BUN_FILES, 'tests/upload.e2e.ts': file });
    const { code, stdout, stderr } = await runBun([CLI, 'run', '--no-cache', 'tests/upload.e2e.ts', '--workers', '1']);
    expect(code, stdout + stderr).toBe(0);
    expect(verbs.methods).toEqual(preservesPurge ? ['Purge'] : []);
    expect(server.requests.map(({ method, body }) => [method, body])).toEqual([['DELETE', ''], ['PATCH', 'startend']]);
  });

  it('answers --version, and e2e doctor names Bun', async () => {
    createTypeScriptProject(dir, { type: 'module' }, BUN_FILES);
    const version = await runBun([CLI, '--version']);
    expect(version.stdout.trim()).toBe((JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string }).version);
    const doctor = await runBun([CLI, 'doctor', '--json']);
    const report = JSON.parse(doctor.stdout) as { checks: { id: string; status: string; message?: string }[] };
    expect(report.checks.find((check) => check.id === 'node')).toEqual({ id: 'node', status: 'pass', message: `Bun ${bun!.version} (>=1.4.3)` });
  });

  it.each([
    ['an ES module package', { type: 'module' }],
    ['a package without "type": "module"', {}],
  ])('runs config and tests in %s across Bun worker processes', async (_case, manifest) => {
    createTypeScriptProject(dir, manifest, BUN_FILES);
    const { code, stdout } = await runBun([CLI, 'run', '--no-cache', 'tests/features.e2e.ts', 'tests/runtime.e2e.ts', 'tests/require-esm.e2e.ts', '--workers', '2']);
    expect(stdout).toContain('5 passed');
    expect(code).toBe(0);
    const report = JSON.parse(readFileSync(path.join(dir, '.e2e', 'report.json'), 'utf8')) as { run: { environment: { runtime: string } } };
    expect(report.run.environment.runtime).toBe(`bun v${bun!.version}`);
  });

  it('gives every test of a parallel file the hook a module it imports declares', async () => {
    createTypeScriptProject(dir, { type: 'module' }, {
      ...BUN_FILES,
      'tests/state.ts': 'export const state = { hookRan: false };\n',
      'tests/hooks.ts': "import { test } from 'e2e';\nimport { state } from './state.ts';\n\ntest.beforeEach(() => {\n  state.hookRan = true;\n});\n",
      'tests/parallel.e2e.ts': `import { expect, test } from 'e2e';
import './hooks.ts';
import { state } from './state.ts';

test.describe.configure({ parallel: true });
// Each test has to get the hook itself: the mark of the test before it is gone.
test.afterEach(() => { state.hookRan = false; });
for (const title of ['one', 'two', 'three']) {
  test(title, () => { expect(state.hookRan).toBe(true); });
}
`,
    });
    const { code, stdout } = await runBun([CLI, 'run', '--no-cache', 'tests/parallel.e2e.ts', '--workers', '1']);
    expect(stdout).toContain('3 passed');
    expect(code).toBe(0);
  });

  it('redacts a secret console.log prints from the config, a test file, and a test', async () => {
    const value = 'bun-console-sentinel-4521';
    createTypeScriptProject(dir, { type: 'module' }, {
      ...BUN_FILES,
      'e2e.config.ts': `${LOCAL_ENGINE}console.log(\`config \${process.env.API_KEY}\`);\nexport default { targets: [{ name: 'local', engine }], secrets: { apiKey: process.env.API_KEY! } };\n`,
      'tests/secret.e2e.ts': "import { test } from 'e2e';\n\nconsole.log(`collected ${process.env.API_KEY}`);\n\ntest('prints a secret', () => {\n  console.log(`body ${process.env.API_KEY}`);\n  console.error(`error ${process.env.API_KEY}`);\n});\n",
    });
    const { code, stdout, stderr } = await runBun([CLI, 'run', '--no-cache', 'tests/secret.e2e.ts', '--reporter', 'json'], { API_KEY: value });
    expect(code).toBe(0);
    expect(`${stdout}${stderr}`).not.toContain(value);
    expect(stderr).toContain('body ');
    expect((JSON.parse(stdout) as { schemaVersion: string }).schemaVersion).toBe('report-1');
  });

  it('runs the CLI through its node shebang, as bun run and bunx do', async () => {
    createTypeScriptProject(dir, { type: 'module' }, BUN_FILES);
    const shebang = readFileSync(CLI, 'utf8').split('\n')[0]!;
    expect(shebang).toBe('#!/usr/bin/env node');
    writeFiles(dir, { 'node_modules/.bin/e2e': `${shebang}\nimport ${JSON.stringify(pathToFileURL(CLI).href)};\n` });
    chmodSync(path.join(dir, 'node_modules', '.bin', 'e2e'), 0o755);
    const { code, stdout } = await runBun(['run', 'e2e', 'run', '--no-cache', 'tests/runtime.e2e.ts']);
    expect(stdout).toContain('1 passed');
    expect(code).toBe(0);
  });

  it('points a failure and its test at the TypeScript source', async () => {
    createTypeScriptProject(dir, { type: 'module' }, BUN_FILES);
    const files = ['tests/failing/fails.e2e.ts', 'tests/failing/50% off #1.e2e.ts'];
    const { code, stdout } = await runBun([CLI, 'run', '--no-cache', ...files]);
    expect(code).toBe(1);
    expect(stdout).toContain('   7|   expect(shape.n).toBe(2);');
    const report = JSON.stringify(JSON.parse(readFileSync(path.join(dir, '.e2e', 'report.json'), 'utf8')));
    for (const file of files) {
      expect(stdout).toContain(`❯ ${file}:7:19`);
      expect(report).toContain(`"source":{"file":"${file}","line":5,"column":1}`);
      expect(report).toContain(`"source":{"file":"${file}","line":7,"column":19}`);
    }
  });

  it('points a wrapped test.each at the line its call opens on, and a skipIf or runIf registrar at each call', async () => {
    const wrapped = `import { test } from 'e2e';

test.each([
  ['a'],
  [/b\\)/.source],
])('row %s', () => {});

test.skipIf(
  false,
)('wrapped condition', () => {});

const kept = test.runIf(true);
kept('kept', () => {});
kept('kept again', () => {});
const wrap = (registrar: typeof kept) => registrar;
wrap(
  test.runIf(true),
).bind(null)('through a helper and bind', () => {});
test.runIf(
  true,
).bind(null)('bound', () => {});
`;
    createTypeScriptProject(dir, { type: 'module' }, { ...BUN_FILES, 'tests/wrapped.e2e.ts': wrapped });
    const { code, stdout, stderr } = await runBun([CLI, 'list', '--reporter', 'json', 'tests/wrapped.e2e.ts']);
    expect(code, stderr).toBe(0);
    const { pairs } = JSON.parse(stdout) as { pairs: { title: string; source?: { line: number } }[] };
    expect(pairs.map((pair) => [pair.title, pair.source?.line])).toEqual([
      ['row a', 3],
      ['row b\\)', 3],
      ['wrapped condition', 10],
      ['kept', 13],
      ['kept again', 14],
      ['through a helper and bind', 18],
      ['bound', 21],
    ]);
  });

  it('names the file, line, and column of a syntax error in the config', async () => {
    createTypeScriptProject(dir, { type: 'module' }, { ...BUN_FILES, 'e2e.config.ts': 'const broken: = 1;\nexport default {};\n' });
    const { code, stdout } = await runBun([CLI, 'run', '--no-cache']);
    expect(code).toBe(2);
    expect(stdout.replaceAll('\n', ' ')).toContain(`CONFIG_LOAD_FAILED`);
    expect(stdout.replaceAll('\n', ' ')).toContain(`${path.join(realpathSync(dir), 'e2e.config.ts')}:1:15: Unexpected`);
  });

  it('reloads an edited config graph on a graph load, and only the config file otherwise', async () => {
    createTypeScriptProject(dir, { type: 'module' }, {
      ...BUN_FILES,
      'e2e.config.ts':
        `${LOCAL_ENGINE}import { first } from '@lib/value.config';\nimport { second } from './lib/queried.ts?v=1';\nimport { third } from './lib/view.js';\nimport data from './lib/data.toml';\nexport default { targets: [{ name: \`\${first}-\${second}-\${third}-\${data.fourth}\`, engine }] };\n`,
      'lib/view.js': "/** @jsxRuntime classic */\n/** @jsx h */\nexport { third } from './third.ts';\nconst h = (tag) => tag;\nexport const view = () => <b />;\n",
    });
    const helpers = (value: string): string =>
      Object.entries({
        'value.config.ts': `export const first: string = '${value}';`,
        'queried.ts': `export const second: string = '${value}';`,
        'third.ts': `export const third: string = '${value}';`,
        'data.toml': `fourth = "${value}"`,
      })
        .map(([file, text]) => `writeFileSync(${JSON.stringify(path.join(dir, 'lib', file))}, ${JSON.stringify(`${text}\n`)});`)
        .join('\n');
    writeFiles(dir, {
      'reload.mjs': `import { writeFileSync } from 'node:fs';
const { loadConfigModule } = await import(${JSON.stringify(pathToFileURL(path.join(PACKAGE_ROOT, 'dist', 'config', 'load.js')).href)});
const name = async (graph) => (await loadConfigModule(${JSON.stringify(path.join(dir, 'e2e.config.ts'))}, { graph })).targets[0].name;
${helpers('a')}
const seen = [await name(undefined), await name('g1')];
${helpers('b')}
seen.push(await name(undefined), await name('g2'), await name('watch-1'));
${helpers('c')}
seen.push(await name('watch-1'), await name('watch-2'));
process.stdout.write(JSON.stringify(seen));
`,
    });
    const { code, stdout, stderr } = await runBun(['reload.mjs']);
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual(['a', 'a', 'a', 'b', 'b', 'b', 'c'].map((value) => Array(4).fill(value).join('-')));
  });

  it('refuses e2e/runner, which needs Node.js', async () => {
    createTypeScriptProject(dir, { type: 'module' }, BUN_FILES);
    writeFiles(dir, {
      'runner.mjs': `const runner = await import(${JSON.stringify(pathToFileURL(path.join(PACKAGE_ROOT, 'dist', 'runner.js')).href)});
const outcomes = [];
for (const call of [() => runner.run(), () => runner.list(), () => runner.explore()]) {
  try {
    await call();
    outcomes.push('resolved');
  } catch (error) {
    outcomes.push(\`\${error.code}: \${error.message}\`);
  }
}
process.stdout.write(JSON.stringify(outcomes));
`,
    });
    const { code, stdout } = await runBun(['runner.mjs']);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual(Array.from({ length: 3 }, () => 'NODE_UNSUPPORTED: e2e/runner needs Node.js: on Bun, run tests with the e2e CLI'));
  });

  it('serves e2e mcp, one session at a time', async () => {
    createTypeScriptProject(dir, { type: 'module' }, {
      ...BUN_FILES,
      'kiosk.config.ts': `import { createFakeEngine } from ${JSON.stringify(path.join(PACKAGE_ROOT, 'tests', 'helpers', 'fake-engine.ts'))};\n\nexport default { targets: [{ name: 'kiosk', engine: createFakeEngine({ platform: 'kiosk' }).engine }] };\n`,
    });
    const transport = new StdioClientTransport({ command: path.join(bin, 'bun'), args: [CLI, 'mcp', '--max-sessions', '3'], cwd: dir, env: env as Record<string, string>, stderr: 'pipe' });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const client = new Client({ name: 'e2e-bun-runtime', version: '0.0.0' });
    await client.connect(transport);
    try {
      expect(stderr).toContain('--max-sessions 3 ignored: on Bun, one session is open at a time');
      const open = async (): Promise<{ content: { text?: string }[]; isError?: boolean }> =>
        (await client.callTool({ name: 'open_session', arguments: { config: 'kiosk.config.ts' } }, { timeout: 60_000 })) as { content: { text?: string }[]; isError?: boolean };
      const first = await open();
      expect(first.isError, first.content.map((part) => part.text).join('\n')).not.toBe(true);
      const second = await open();
      expect(second.isError).toBe(true);
      expect(second.content.map((part) => part.text ?? '').join('\n')).toContain('no session slot is free (e2e mcp --max-sessions 1)');
    } finally {
      await client.close();
    }
  }, 90_000);

  it('runs a createTest() fixture under its matching config', async () => {
    createTypeScriptProject(dir, { type: 'module' }, {
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'default',
    engine: defineEngine({ name: 'default', version: '1.0.0', platform: 'test', appIdentity: () => 'default', start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }) }),
  }],
});
`,
      'tests/e2e-fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('runs under matching config on Bun', ({ platform }) => {
  expect(platform).toBe('test');
});
`,
    });

    const result = await runBun([CLI, 'run', '--workers', '1', '--no-cache']);
    expect(result.stdout).toContain('1 passed');
    expect(result.code).toBe(0);
  });

  it('rejects collecting a createTest() fixture under a different --config, naming the active config', async () => {
    createTypeScriptProject(dir, { type: 'module' }, {
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'default',
    engine: defineEngine({ name: 'default', version: '1.0.0', platform: 'test', appIdentity: () => 'default', start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }) }),
  }],
});
`,
      'e2e.other.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'other',
    engine: defineEngine({ name: 'other', version: '1.0.0', platform: 'other-test', appIdentity: () => 'other', start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }) }),
  }],
});
`,
      'tests/e2e-fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e-fixtures.js';

test('runs under alternate config on Bun', () => {
  expect(true).toBe(true);
});
`,
    });

    const result = await runBun([CLI, 'run', '--config', 'e2e.other.config.ts', '--workers', '1', '--no-cache']);
    expect(result.code).toBe(2);
    expect(result.stdout).toMatch(
      /a fixture created with createTest\(config\) does not match e2e\.other\.config\.ts; run with the config file it imports, import it with a plain path, and restart a process that already hit this error \(or keep variants in one config\)/,
    );
  });
});
