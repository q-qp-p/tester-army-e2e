import { spawnSync } from 'node:child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { renderMarkdownReport } from '../../dist/index.js';
import type { Report1Document } from '../../src/report/build.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { initRepo, runGit } from '../helpers/git-repo.ts';
import { createProject, runExisting, type FixtureProject } from '../helpers/run-project.ts';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const projects: FixtureProject[] = [];

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
});

function fakeConfig(behavior = '{}', extra = ''): string {
  return `import type { E2EConfig } from 'e2e';
import { createFakeEngine } from '../../helpers/fake-engine.ts';

export default {
  tests: 'tests/**/*.e2e.ts',
  targets: [{ name: 'fake', engine: createFakeEngine(${behavior}).engine }],
  workers: 1,
  cache: 'off',${extra}
} satisfies E2EConfig;
`;
}

function historyOf(project: FixtureProject): Report1Document {
  const report = JSON.parse(readFileSync(path.join(project.dir, '.e2e', 'report-with-reruns.json'), 'utf8')) as Report1Document;
  assertValidReport(report);
  return report;
}

function fixture(files: Record<string, string>): FixtureProject {
  const created = createProject(files);
  projects.push(created);
  return created;
}

function cli(files: Record<string, string>, args: readonly string[], env: Record<string, string> = {}) {
  const created = fixture(files);
  return { project: created, ...rerun(created, args, env) };
}

function rerun(existing: FixtureProject, args: readonly string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: existing.dir,
    env: { ...process.env, CI: '', NO_COLOR: '1', ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(result.error).toBeUndefined();
  return { exitCode: result.status, output: result.stdout + result.stderr, stdout: result.stdout, stderr: result.stderr };
}

function reportOf(ran: FixtureProject): Report1Document {
  const report = JSON.parse(readFileSync(path.join(ran.dir, '.e2e', 'report.json'), 'utf8')) as Report1Document;
  assertValidReport(report);
  return report;
}

const openTimer = 'setInterval(() => {}, 60_000);\n';

const test = (title: string, body = '') => `import { test } from 'e2e';\ntest('${title}', async ({ app }) => {\n  await app.open();\n  ${body}\n});\n`;

describe('the run command through the CLI', () => {
  it('runs tests, doctor, and cache stats under --no-experimental-require-module', () => {
    const env = { NODE_OPTIONS: '--no-experimental-require-module' };
    const ran = cli({
      'e2e.config.mjs': `
        import { defineEngine } from 'e2e/engine';
        const engine = defineEngine({
          name: 'toy', version: '1.0.0', platform: 'web', appIdentity: () => 'toy',
          async start() {
            return { launch: async () => ({ async dispose() {} }), async dispose() {} };
          },
        });
        export default {
          tests: 'tests/**/*.e2e.mjs',
          targets: [{ engine }],
          agents: { default: { executor: {
            name: 'slow', version: '1',
            async runStep() {
              await new Promise(resolve => setTimeout(resolve, 250));
              return { status: 'passed', summary: 'done' };
            },
          } } },
        };
      `,
      'tests/no-require-esm.e2e.mjs': `
        import { expect, test } from 'e2e';
        test('value matcher', async () => {
          expect([1]).toEqual([1]);
          expect(new Map([['a', 1]])).toEqual(new Map([['a', 1]]));
        });
        test('unawaited agent', async ({ agent }) => { void agent.act('do something'); });
      `,
    }, ['run'], env);
    expect(ran.exitCode, ran.output).toBe(1);
    const results = reportOf(ran.project).run.results;
    expect(results.find((item) => item.titlePath.at(-1) === 'value matcher')?.status).toBe('passed');
    expect(results.find((item) => item.titlePath.at(-1) === 'unawaited agent')?.attempts[0]?.error?.code).toBe('STEP_NOT_AWAITED');

    const doctor = rerun(ran.project, ['doctor', '--json'], env);
    expect(doctor.exitCode, doctor.output).toBe(0);
    expect(JSON.parse(doctor.stdout)).toMatchObject({ ok: true });

    const cacheStats = rerun(ran.project, ['cache', 'stats'], env);
    expect(cacheStats.exitCode, cacheStats.output).toBe(0);
  });

  it('records an unawaited first agent call before the test returns', () => {
    const ran = cli({
      'e2e.config.ts': fakeConfig('{}', `
  agents: { default: { executor: {
    name: 'slow', version: '1',
    async runStep() {
      await new Promise(resolve => setTimeout(resolve, 250));
      return { status: 'passed', summary: 'done' };
    },
  } } },`),
      'tests/agent.e2e.ts': "import { test } from 'e2e';\ntest('unawaited', async ({ agent }) => { void agent.act('do something'); });\n",
    }, ['run']);
    expect(ran.exitCode, ran.output).toBe(1);
    expect(reportOf(ran.project).run.results[0]?.attempts[0]?.error?.code).toBe('STEP_NOT_AWAITED');
  });

  it('produces a valid report with live metrics when agent.assert or agent.act is abandoned mid-step', () => {
    const ran = cli({
      'e2e.config.ts': fakeConfig('{}', `
  agents: { default: { executor: {
    name: 'midstep', version: '1',
    async runStep(context) {
      context.budgets.recordModelCall({ inputTokens: 10, outputTokens: 5 });
      if (context.step.kind === 'act') {
        await context.budgets.runTool({ name: 'probe', mutates: true }, async () => 'ok');
      }
      await new Promise(resolve => setTimeout(resolve, 250));
      return { status: 'passed', summary: 'done' };
    },
  } } },`),
      'tests/abandoned-agent.e2e.ts': `
        import { test } from 'e2e';
        test('abandoned assert', async ({ agent }) => {
          void agent.assert('page is ready');
          await new Promise(resolve => setTimeout(resolve, 50));
        });
        test('abandoned act', { agentContext: 'app context for metrics' }, async ({ agent }) => {
          void agent.act('do work');
          await new Promise(resolve => setTimeout(resolve, 50));
        });
      `,
    }, ['run']);
    expect(ran.exitCode, ran.output).toBe(1);
    const report = reportOf(ran.project);
    const assertStep = report.run.results.find((item) => item.titlePath.at(-1) === 'abandoned assert')?.attempts[0]?.steps[0];
    expect(assertStep?.metrics?.modelCalls).toBe(1);
    expect(assertStep?.observationRevision).toBeTruthy();
    expect(assertStep?.explanation).toContain('agent.assert');
    const actStep = report.run.results.find((item) => item.titlePath.at(-1) === 'abandoned act')?.attempts[0]?.steps[0];
    expect(actStep?.metrics?.modelCalls).toBe(1);
    expect(actStep?.metrics?.actionSteps).toBe(1);
    expect(actStep?.metrics?.contextBytes).toBeGreaterThan(0);
  });

  it('reports dirty git state when config evaluation modifies a tracked file', () => {
    const project = fixture({
      'tracked.txt': 'before\n',
      'e2e.config.ts': `import { writeFileSync } from 'node:fs';\n` + fakeConfig() + `if (!process.send) writeFileSync('tracked.txt', 'after\\n');\n`,
      'tests/one.e2e.ts': test('dirty-after-config'),
    });
    initRepo(project.dir);
    runGit(project.dir, 'add', '.');
    runGit(project.dir, 'commit', '--quiet', '-m', 'add project');
    const ran = rerun(project, ['run']);
    expect(ran.exitCode, ran.output).toBe(0);
    expect(reportOf(project).run.git?.dirty).toBe(true);
  });

  it('passes the destination reservations and overrides to a launch in a worker process', () => {
    const { project, exitCode, output } = cli({
      'e2e.config.ts': `import { defineEngine } from 'e2e/engine';
const engine = (name) => defineEngine({
  name, version: '1.0.0', platform: name, appIdentity: () => name,
  async provision({ reservedResources, overrides }) {
    const slot = overrides?.device ?? name + '-slot';
    return { reservedResources: [slot], resources: [{ slot, prior: reservedResources ?? [] }] };
  },
  async start({ resource, getReservedResources }) {
    return {
      launch: async ({ overrides }) => ({
        extend: () => ({ metadata: { ...resource, overrides }, context: { getReservedResources } }),
        openApp: async () => {},
        dispose: async () => {},
      }),
      dispose: async () => {},
    };
  },
});
export default {
  targets: [{ name: 'site', engine: engine('browser') }, { name: 'phone', engine: engine('handset') }],
  workers: 1, cache: 'off',
};`,
      'tests/clients.e2e.ts': `import { test, expect } from 'e2e';
test('checkout', { targets: ['site'] }, async ({ launch }) => {
  const [buyer, seller] = await Promise.all([
    launch({ name: 'buyer', target: 'phone', overrides: { device: 'second' } }),
    launch({ name: 'seller', target: 'phone', overrides: { device: 'third' } }),
  ]);
  expect(buyer.metadata).toEqual({ slot: 'second', prior: ['handset-slot'], overrides: { device: 'second' } });
  expect(seller.metadata.prior).toEqual(['handset-slot', 'second']);
  await buyer.app.open();
  expect(await seller.getReservedResources(new AbortController().signal)).toEqual(['handset-slot', 'second', 'third']);
  await buyer.dispose();
  expect(await seller.getReservedResources(new AbortController().signal)).toEqual(['handset-slot', 'third']);
  const guest = await launch({ name: 'guest', target: 'phone', overrides: { device: 'second' } });
  expect(guest.metadata.prior).toEqual(['handset-slot', 'third']);
});
test('reserve phone', { targets: ['phone'] }, async ({ app }) => { await app.open(); });`,
    }, ['run']);
    expect(exitCode, output).toBe(0);
    const checkout = reportOf(project).run.results.find((row) => row.targetId === 'site' && row.selected);
    expect(checkout?.attempts[0]?.steps).toMatchObject([{ actor: 'buyer', api: 'app.open' }]);
  });

  it('shares live device reservations and capacity between two worker processes', () => {
    const client = (name: string, peer: string) => `import { test, expect } from 'e2e';
import { existsSync, writeFileSync } from 'node:fs';
test('${name}', { targets: ['site'] }, async ({ launch }) => {
  const buyer = await launch({ name: 'buyer', target: 'phone' });
  writeFileSync('${name}', buyer.metadata.deviceId);
  await expect.poll(() => existsSync('${peer}')).toBe(true);
  await expect(launch({ name: 'extra', target: 'phone' })).rejects.toMatchObject({ category: 'infrastructure', retryable: true });
  writeFileSync('${name}.done', '');
  await expect.poll(() => existsSync('${peer}.done')).toBe(true);
});`;
    const { project, exitCode, output } = cli({
      'e2e.config.ts': `import { defineEngine } from 'e2e/engine';
import { stubEngine } from '../../helpers/fake-engine.ts';
const phone = defineEngine({
  name: 'mobile', version: '1', platform: 'ios', appIdentity: () => 'mobile',
  async provision({ demand, reservedResources = [] }) {
    if (!demand) return;
    const id = reservedResources.includes('A') ? 'B' : 'A';
    return { limit: 2, reservedResources: [id], resources: [id] };
  },
  async start({ resource }) {
    return {
      launch: async () => ({ extend: () => ({ metadata: { deviceId: resource } }), dispose: async () => {} }),
      dispose: async () => {},
    };
  },
});
export default {
  targets: [{ name: 'site', engine: stubEngine('site') }, { name: 'phone', engine: phone }],
  workers: 2, cache: 'off',
};`,
      'tests/a.e2e.ts': client('first', 'second'),
      'tests/b.e2e.ts': client('second', 'first'),
    }, ['run']);
    expect(exitCode, output).toBe(0);
    expect(['first', 'second'].map((name) => readFileSync(path.join(project.dir, name), 'utf8')).toSorted()).toEqual(['A', 'B']);
  });

  it('releases the reserved slot when a worker crashes with a live guest', () => {
    const { project, exitCode } = cli({
      'e2e.config.ts': `import { stubEngine } from '../../helpers/fake-engine.ts';
const desktop = { ...stubEngine('macos'), provision: async () => ({ limit: 1 }) };
export default {
  targets: [{ name: 'site', engine: stubEngine('site') }, { name: 'desk', engine: desktop }],
  workers: 1, cache: 'off',
};`,
      'tests/a.e2e.ts': `import { test } from 'e2e';
test('crash', { targets: ['site'] }, async ({ launch }) => {
  await launch({ name: 'guest', target: 'desk' });
  process.exit(7);
});`,
      'tests/b.e2e.ts': `import { test } from 'e2e';
test('retry', { targets: ['site'] }, async ({ launch }) => {
  await launch({ name: 'guest', target: 'desk' });
});`,
    }, ['run']);
    expect(exitCode).toBe(3);
    const rows = reportOf(project).run.results.filter((row) => row.selected);
    expect(rows.map((row) => [row.status, row.attempts[0]?.error?.code])).toEqual([['failed', 'WORKER_CRASH'], ['passed', undefined]]);
  });

  it.each([1, 2])('explains a widened rerun failure without counting another shard’s repeats (%i repeat(s))', (repeatEach) => {
    const token = 'synthetic-report-token-2151';
    const shared = (name: string, body: string) =>
      `import { test } from 'e2e';\ntest('${name}', { session: 'member' }, async () => { ${body} });\n`;
    const fixtureProject = fixture({
      'e2e.config.ts': fakeConfig('{ storage: true }', `secrets: { token: '${token}' },`),
      'tests/a.e2e.ts': shared('a', ''),
      'tests/b.e2e.ts': shared('b', `throw new Error('other shard consumer failed: ${token}')`),
      'tests/auth.setup.e2e.ts': `import { existsSync } from 'node:fs';
import { test } from 'e2e';
test.setup('sign in', { sessions: ['member'] }, async ({ session }) => {
  if (!existsSync('setup-ready')) throw new Error('setup unavailable');
  await session.save('member');
});
`,
    });
    expect(rerun(fixtureProject, ['run', '--shard', '1/2']).exitCode).toBe(1);
    writeFileSync(path.join(fixtureProject.dir, 'setup-ready'), '');
    const run = rerun(fixtureProject, ['run', '--last-failed', '--repeat-each', String(repeatEach)]);
    expect(run.exitCode).toBe(1);
    expect(reportOf(fixtureProject).run.summary.failed).toBe(repeatEach);
    const folded = historyOf(fixtureProject);
    expect(folded.run).toMatchObject({ shard: { index: 1, total: 2 }, status: 'failed', exitCode: 1 });
    expect.soft(folded.run.summary).toMatchObject({ selected: repeatEach + 1, failed: 0 });
    expect.soft(folded.run.results.filter((row) => row.titlePath.at(-1) === 'b')).toMatchObject([
      { repeat: 0, selected: false, skip: { otherShard: true } },
    ]);
    const markdown = renderMarkdownReport(folded);
    expect(markdown).toContain('other shard consumer failed');
    for (const output of [run.output, JSON.stringify(folded), markdown]) {
      expect(output).not.toContain(token);
      expect(output).not.toContain(Buffer.from(token).toString('base64'));
    }
  });

  it('drops a deleted test from rerun history and keeps the surviving test’s attempts', async () => {
    const fixtureProject = fixture({
      'tests/x.e2e.ts': `import { existsSync } from 'node:fs';
import { test } from 'e2e';
test('x', async () => { if (!existsSync(new URL('../x-ready', import.meta.url))) throw new Error('x failed'); });
`,
      'tests/y.e2e.ts': test('y', "throw new Error('y failed');"),
    });
    const ran = async (lastFailed: boolean) => (await runExisting(fixtureProject, { config: { cache: 'off' }, runOptions: { lastFailed } })).exitCode;
    expect(await ran(false)).toBe(1);
    unlinkSync(path.join(fixtureProject.dir, 'tests/y.e2e.ts'));
    expect(await ran(true)).toBe(1);
    writeFileSync(path.join(fixtureProject.dir, 'x-ready'), '');
    expect(await ran(true)).toBe(0);
    const folded = historyOf(fixtureProject);
    expect(folded.run).toMatchObject({ status: 'passed', exitCode: 0, summary: { failed: 0 } });
    expect(folded.run.results.map((row) => [row.titlePath.at(-1), row.status, row.attempts.length])).toEqual([['x', 'flaky', 3]]);
  });

  it('keeps a filtered target in rerun history until the config removes it', () => {
    const project = fixture({
      'e2e.config.ts': `import { createFakeEngine } from '../../helpers/fake-engine.ts';
export default {
  tests: 'tests/**/*.e2e.ts',
  targets: ['fake', 'retired'].map(name => ({ name, engine: createFakeEngine().engine })),
  workers: 1,
  cache: 'off',
};
`,
      'tests/x.e2e.ts': `import { existsSync } from 'node:fs';
import { test } from 'e2e';
test('x', async () => { if (!existsSync('x-ready')) throw new Error('x failed'); });
`,
    });
    expect(rerun(project, ['run']).exitCode).toBe(1);
    expect(rerun(project, ['run', '--last-failed', '--target', 'fake']).exitCode).toBe(1);
    expect(historyOf(project).run.results.find((row) => row.targetId === 'retired')?.status).toBe('failed');

    writeFileSync(path.join(project.dir, 'e2e.config.ts'), fakeConfig());
    writeFileSync(path.join(project.dir, 'x-ready'), '');
    expect(rerun(project, ['run', '--last-failed']).exitCode).toBe(0);
    const { run } = historyOf(project);
    expect(run).toMatchObject({ status: 'passed', exitCode: 0, summary: { failed: 0 } });
    expect(run.results.map((row) => [row.targetId, row.status, row.attempts.length])).toEqual([['fake', 'flaky', 3]]);
  });

  it('names the CI run on a report the config failed to load, without a provider key it quotes', () => {
    const key = 'gw-ci-name-key-5f3a9c';
    const ran = cli({ 'e2e.config.ts': 'export default { targets: [] };\n' }, ['run', '--reporter', 'json'], {
      CI: 'true', GITHUB_ACTIONS: '', GITLAB_CI: 'true', CI_PIPELINE_ID: '991', CI_JOB_NAME: `e2e ${key}`,
      CI_PIPELINE_URL: `https://ci.example/p/991?token=${key}`, CI_MERGE_REQUEST_IID: '', AI_GATEWAY_API_KEY: key,
    });
    expect(ran.exitCode, ran.output).toBe(2);
    const report = JSON.parse(ran.stdout) as Report1Document;
    assertValidReport(report);
    expect(report.run.errors[0]).toMatchObject({ phase: 'config' });
    expect(report.run.ci).toMatchObject({ provider: 'gitlab', runId: '991' });
    expect(report.run.ci?.job).toMatch(/^e2e /);
    expect(ran.output).not.toContain(key);
  });

  it('lists tests without loading the worker executor', () => {
    const hook = `import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) {
  if (url.endsWith('/dist/run/execute.js')) throw new Error('loaded the executor while listing');
  return next(url, context);
} });
`;
    const listed = cli(
      { 'e2e.config.ts': fakeConfig(), 'tests/one.e2e.ts': test('listed') },
      ['list'],
      { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hook)}` },
    );
    expect(listed.exitCode, listed.output).toBe(0);
    expect(listed.stdout).toContain('listed');
  });

  it('runs a deterministic test without loading agent, value matcher, or pause tools', () => {
    const hook = `import { registerHooks } from 'node:module';
const optional = ['/dist/agent/index.js', '/dist/run/worker/held-test-tools.js', '/dist/cli/step-control-wire.js', '/dist/cli/init/flags.js', '/@jridgewell/remapping/', '/@vitest/expect/', '/zod/'];
registerHooks({ load(url, context, next) {
  if (optional.some(part => url.includes(part))) throw new Error('unnecessary import: ' + url);
  return next(url, context);
} });
`;
    const ran = cli(
      { 'e2e.config.ts': fakeConfig(), 'tests/one.e2e.ts': test('deterministic') },
      ['run'],
      { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(hook)}` },
    );
    expect(ran.exitCode, ran.output).toBe(0);
  });

  it('bounds worker semi-spaces on large hosts and respects NODE_OPTIONS', () => {
    const project = fixture({
      'e2e.config.ts': fakeConfig(),
      'memory.mjs': `import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
os.totalmem = () => Number(process.env.HOST_GIB) * 1024 ** 3;
syncBuiltinESMExports();
process.constrainedMemory = () => Number(process.env.LIMIT_GIB) * 1024 ** 3;
`,
      'tests/args.e2e.ts': `import { writeFileSync } from 'node:fs';
import { test } from 'e2e';
test('records worker flags', () => writeFileSync('flags', process.execArgv.join(' ')));
`,
    });
    const flags = (hostGiB: number, limitGiB: number, options = '') => {
      const run = rerun(project, ['run'], {
        NODE_OPTIONS: `--import=./memory.mjs ${options}`,
        HOST_GIB: String(hostGiB),
        LIMIT_GIB: String(limitGiB),
      });
      expect(run.exitCode, run.output).toBe(0);
      return readFileSync(path.join(project.dir, 'flags'), 'utf8');
    };
    expect(flags(8, 0)).toContain('--max-semi-space-size=8');
    expect(flags(8, 1)).not.toContain('--max-semi-space-size');
    expect(flags(8, 2)).toContain('--max-semi-space-size=8');
    expect(flags(1, 8)).not.toContain('--max-semi-space-size');
    expect(flags(8, 0, '--max-semi-space-size=16')).not.toContain('--max-semi-space-size');
  });

  it('exits 3 when a worker dies under a test', () => {
    const { project, exitCode } = cli(
      { 'e2e.config.ts': fakeConfig(), 'tests/crash.e2e.ts': test('crashes the worker', 'process.exit(7);') },
      ['run'],
    );
    expect(exitCode).toBe(3);
    const report = reportOf(project);
    expect(report.run.exitCode).toBe(3);
    expect(report.run.results.map((result) => result.attempts[0]?.error?.code)).toEqual(['WORKER_CRASH']);
  });

  it('lists and runs a JSON selection with its required setup from another file', () => {
    const project = fixture({
      'e2e.config.ts': fakeConfig('{ storage: true }'),
      'ci/selection.json': '\uFEFF{"include":["tests/cart.e2e.ts"]}',
      'tests/auth.e2e.ts': `import { test } from 'e2e';
test.setup('sign in', { sessions: ['member'] }, async ({ app, session }) => { await app.open(); await session.save('member'); });
test('other', async () => { throw new Error('not selected'); });`,
      'tests/cart.e2e.ts': "import { test } from 'e2e'; test('cart', { session: 'member' }, async () => {});",
    });
    const flags = ['--selection', 'ci/selection.json'];
    const listed = rerun(project, ['list', ...flags, '--reporter', 'json']);
    expect(listed.exitCode, listed.output).toBe(0);
    const { pairs } = JSON.parse(listed.stdout) as { pairs: { title: string }[] };
    expect(pairs.map((pair) => pair.title)).toEqual(['sign in', 'cart']);
    const ran = rerun(project, ['run', ...flags]);
    expect(ran.exitCode, ran.output).toBe(0);
    const executed = reportOf(project).run.results.filter((result) => result.attempts.length > 0);
    expect(executed.map((result) => result.titlePath)).toEqual([['sign in'], ['cart']]);
  });

  it('rejects a broken JSON selection without printing its contents or falling back to a full run', () => {
    const project = fixture({
      'e2e.config.ts': fakeConfig(),
      'tests/cart.e2e.ts': test('cart'),
      'broken.json': '{"include":[private-selection-value]}',
      'typo.json': '{"include":["tests/cart.e2e.ts"],"exclude":["tests/cart.e2e.ts"]}',
      'wrong-type.json': '{"include":"tests/cart.e2e.ts"}',
      'non-string.json': '{"include":[null]}',
      'stale.json': '{"include":["tests/cart.e2e.ts","private-selection-value"]}',
    });
    for (const file of ['missing.json', 'broken.json', 'typo.json', 'wrong-type.json', 'non-string.json', 'stale.json']) {
      const ran = rerun(project, ['run', '--selection', file, '--pass-with-no-tests']);
      expect(ran.exitCode, ran.output).toBe(2);
      expect(ran.output).toContain('INVALID_CONFIG');
      expect(ran.output).toContain(file);
      expect(ran.output).not.toContain('private-selection-value');
    }
  });

  it('splits one selection into shards that cover every test once, each with the setup its tests need', () => {
    const files: Record<string, string> = {
      'e2e.config.ts': fakeConfig('{ storage: true }'),
      'tests/auth.setup.e2e.ts': `import { test } from 'e2e';\ntest.setup('sign in', { sessions: ['member'] }, async ({ app, session }) => {\n  await app.open();\n  await session.save('member');\n});\n`,
    };
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      files[`tests/${name}.e2e.ts`] = `import { test } from 'e2e';\ntest('${name}', { session: 'member' }, async ({ app }) => {\n  await app.open();\n});\n`;
    }
    const sharded = fixture(files);
    const listed = (shard: string) => {
      const { exitCode, stdout } = rerun(sharded, ['list', '--reporter', 'json', '--shard', shard]);
      expect(exitCode).toBe(0);
      const { pairs } = JSON.parse(stdout) as { pairs: { title: string; kind: string }[] };
      return pairs;
    };
    const [first, second] = [listed('1/2'), listed('2/2')];
    const tests = (pairs: { title: string; kind: string }[]) => pairs.filter((pair) => pair.kind === 'test').map((pair) => pair.title);
    expect([...tests(first), ...tests(second)].toSorted()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(tests(first).filter((title) => tests(second).includes(title))).toEqual([]);
    expect(tests(first).length).toBeGreaterThan(0);
    expect(tests(second).length).toBeGreaterThan(0);
    for (const pairs of [first, second]) {
      expect(pairs.filter((pair) => pair.kind === 'setup').map((pair) => pair.title)).toEqual(['sign in']);
    }

    const ran = rerun(sharded, ['run', '--shard', '2/2']);
    expect(ran.exitCode).toBe(0);
    const executed = reportOf(sharded).run.results.filter((result) => result.attempts.length > 0);
    expect(executed.map((result) => result.titlePath.at(-1)).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual(['sign in', ...tests(second)].toSorted());
  });

  it('records which shard a report is, and marks every row another shard runs or reports, a skipped test included', async () => {
    const sharded = fixture({
      'tests/shop.e2e.ts': `import { test } from 'e2e';
for (const title of ['a', 'b']) test(title, async ({ app }) => { await app.open(); });
test.skip('parked', async () => {});
for (const title of ['c', 'd', 'excluded']) test(title, async ({ app }) => { await app.open(); });
`,
    });
    const rows = async (index: number) => {
      const ran = await runExisting(sharded, { config: { cache: 'off' }, runOptions: { shard: { index, total: 2 }, grepInvert: [/excluded/] } });
      expect(ran.exitCode).toBe(0);
      const report = reportOf(sharded);
      return {
        shard: report.run.shard,
        rows: report.run.results.map((result) => [result.titlePath.at(-1), result.selected, result.skip?.cause, result.skip?.otherShard === true]),
      };
    };
    expect(await rows(1)).toEqual({
      shard: { index: 1, total: 2 },
      rows: [
        ['a', true, undefined, false],
        ['b', true, undefined, false],
        ['parked', true, 'explicit', false],
        ['c', false, 'filtered', true],
        ['d', false, 'filtered', true],
        ['excluded', false, 'filtered', false],
      ],
    });
    expect(await rows(2)).toEqual({
      shard: { index: 2, total: 2 },
      rows: [
        ['a', false, 'filtered', true],
        ['b', false, 'filtered', true],
        ['parked', false, 'explicit', true],
        ['c', true, undefined, false],
        ['d', true, undefined, false],
        ['excluded', false, 'filtered', false],
      ],
    });
    expect((await runExisting(sharded, { config: { cache: 'off' } })).exitCode).toBe(0);
    const whole = reportOf(sharded);
    expect(whole.run.shard).toBeUndefined();
    expect(whole.run.results.some((result) => result.skip?.otherShard !== undefined)).toBe(false);
  });

  it('fails a wrong locator and a wrong expectation at the timeout flags, not the config\'s, and a call\'s own timeout still wins', () => {
    const { project, exitCode } = cli(
      {
        'e2e.config.ts': fakeConfig('{ locate: () => [] }', '\n  actionTimeout: 30_000,\n  assertionTimeout: 30_000,'),
        'tests/timeouts.e2e.ts': `import { expect, test } from 'e2e';
test('taps a button that is not there', async ({ app, screen }) => {
  await app.open();
  await screen.getByRole('button', { name: 'Submit now' }).tap();
});
test('expects a heading that is not there', async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByRole('heading', { name: 'Welcome' })).toBeVisible();
});
test('taps with its own timeout', async ({ app, screen }) => {
  await app.open();
  await screen.getByRole('button', { name: 'Submit now' }).tap({ timeout: 600 });
});
`,
      },
      ['run', '--action-timeout', '300', '--assertion-timeout', '200'],
    );
    expect(exitCode).toBe(1);
    const results = reportOf(project).run.results;
    const failed = (title: string) => {
      const attempt = results.find((result) => result.titlePath.at(-1) === title)?.attempts.at(-1);
      const step = attempt?.steps.find((candidate) => candidate.status !== 'passed');
      if (attempt === undefined || step === undefined) throw new Error(`no failed step in ${title}`);
      return { error: attempt.error, step };
    };
    const tap = failed('taps a button that is not there');
    expect(tap.error?.code).toBe('LOCATOR_NOT_FOUND');
    expect(tap.error?.details?.waitedMs).toBeGreaterThanOrEqual(300);
    expect(tap.step.durationMs).toBeLessThan(5_000);
    const assertion = failed('expects a heading that is not there');
    expect(assertion.error?.code).toBe('ASSERTION_FAILED');
    expect(assertion.step.durationMs).toBeGreaterThanOrEqual(200);
    expect(assertion.step.durationMs).toBeLessThan(5_000);
    const own = failed('taps with its own timeout');
    expect(own.error?.code).toBe('LOCATOR_NOT_FOUND');
    expect(own.error?.details?.waitedMs).toBeGreaterThanOrEqual(600);
    expect(own.step.durationMs).toBeLessThan(5_000);
  });

  it('under CI, refuses a focused test and retries a failure once', () => {
    const focused = cli(
      { 'e2e.config.ts': fakeConfig(), 'tests/only.e2e.ts': `import { test } from 'e2e';\ntest.only('focused', async () => {});\ntest('other', async () => {});\n` },
      ['run'],
      { CI: 'true' },
    );
    expect(focused.exitCode).toBe(2);
    expect(focused.output).toContain('ONLY_IN_CI');

    const flaky = cli(
      {
        'e2e.config.ts': fakeConfig(),
        'tests/flaky.e2e.ts': `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';
test('fails once', async ({ app }) => {
  await app.open();
  const marker = new URL('./failed-once', import.meta.url);
  if (!existsSync(marker)) {
    writeFileSync(marker, '');
    throw new Error('first attempt fails');
  }
});
`,
      },
      ['run'],
      { CI: 'true' },
    );
    expect(flaky.exitCode).toBe(0);
    const [result] = reportOf(flaky.project).run.results;
    expect(result?.status).toBe('flaky');
    expect(result?.attempts.map((attempt) => attempt.status)).toEqual(['failed', 'passed']);
  });

  it('ends run and list with their exit codes when the config and a test file leave a timer open', () => {
    const titles = Array.from({ length: 400 }, (_, index) => `test number ${index}`);
    const project = fixture({
      'e2e.config.ts': fakeConfig() + openTimer,
      'tests/pass.e2e.ts': `import { test } from 'e2e';\n${openTimer}for (const title of ${JSON.stringify(titles)}) test(title, async () => {});\n`,
      'tests/fail.e2e.ts': test('fails', "throw new Error('expected failure');") + openTimer,
    });
    const passed = rerun(project, ['run', 'tests/pass.e2e.ts', '--reporter', 'json']);
    expect(passed.exitCode).toBe(0);
    const report = JSON.parse(passed.stdout) as Report1Document;
    assertValidReport(report);
    expect(report.run.exitCode).toBe(0);
    expect(report.run.results.filter((result) => result.selected)).toHaveLength(titles.length);
    expect(reportOf(project).run.exitCode).toBe(0);
    expect(rerun(project, ['run', 'tests/fail.e2e.ts']).exitCode).toBe(1);
    const listed = rerun(project, ['list']);
    expect(listed.exitCode, listed.output).toBe(0);
    expect(listed.output).toContain('test number 0');
  });

  it('exits 3 when a passed test failed its cleanup and the config leaves a timer open', () => {
    const { exitCode } = cli(
      {
        'e2e.config.ts': fakeConfig("{ onClose() { throw new Error('cleanup failed'); } }") + openTimer,
        'tests/pass.e2e.ts': test('passes'),
      },
      ['run'],
    );
    expect(exitCode).toBe(3);
  });

  it('prints dot verdicts, failure diagnostics, and counts with one mark per selected result', () => {
    const { exitCode, stdout } = cli(
      {
        'e2e.config.ts': fakeConfig('{}', "reporters: ['dot'],"),
        'tests/dot.e2e.ts': `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'e2e';
test('selected pass', () => {});
test('selected retry', { retries: 1 }, () => {
  const marker = new URL('./first-attempt', import.meta.url);
  if (!existsSync(marker)) {
    writeFileSync(marker, '');
    throw new Error('retry this test');
  }
});
test('selected failure', () => { throw new Error('fails'); });
test.skip('selected skip', () => {});
test('left out', () => {});
test('selected but excluded', () => { throw new Error('excluded ran'); });
`,
      },
      ['run', '--grep', 'selected', '--grep-invert', 'excluded'],
    );
    expect(exitCode).toBe(1);
    const marks = stdout.split('\n').filter((line) => /^[.~FTI-]+$/u.test(line)).join('');
    expect([...marks].toSorted()).toEqual(['-', '.', 'F', '~']);
    expect(stdout).toContain('Failed Tests');
    expect(stdout).toContain('selected failure');
    expect(stdout).toContain('fails');
    expect(stdout).toMatch(/tests\/dot\.e2e\.ts:\d+/u);
    expect(stdout).toMatch(/Tests\s+1 failed.*1 passed.*1 flaky.*1 skipped/u);
  });

  it('keeps dot progress and test logs on stderr when the CLI also requests JSON', () => {
    const { exitCode, stdout, stderr } = cli(
      {
        'e2e.config.ts': fakeConfig(),
        'tests/dot.e2e.ts': `import { test } from 'e2e';
test('first', () => {});
test('second', () => { console.log('test log'); });
`,
      },
      ['run', '--reporter', 'dot,json'],
    );
    expect(exitCode).toBe(0);
    assertValidReport(JSON.parse(stdout));
    expect(stderr).toContain('.\ntest log\n.\n');
  });

  it('prints a run error on stderr once, whichever reporters run, and keeps the json document whole', () => {
    const project = fixture({
      'e2e.config.ts': fakeConfig(),
      'tests/broken.e2e.ts': "import { test } from 'e2e';\ntest('broken', async () => { const text = 'unterminated; });\n",
    });
    const reason = /COLLECTION_ERROR[\s\S]*failed to collect tests\/broken\.e2e\.ts: .*Unterminated string/u;
    const timesNamed = (text: string) => text.split('failed to collect tests/broken.e2e.ts').length - 1;
    for (const reporter of ['junit', 'markdown']) {
      const ran = rerun(project, ['run', '--reporter', reporter]);
      expect(ran.exitCode, reporter).toBe(2);
      expect(ran.stderr, reporter).toMatch(reason);
      expect(timesNamed(ran.output), reporter).toBe(1);
    }
    const json = rerun(project, ['run', '--reporter', 'json']);
    expect(json.exitCode).toBe(2);
    const report = JSON.parse(json.stdout) as Report1Document;
    assertValidReport(report);
    expect(report.run.errors.map((error) => error.code)).toEqual(['COLLECTION_ERROR']);
    expect(json.stderr).toMatch(reason);
    const list = rerun(project, ['run', '--reporter', 'list,junit']);
    expect(list.exitCode).toBe(2);
    expect(list.stdout).toMatch(reason);
    expect(timesNamed(list.output)).toBe(1);
  });
});

function exploreConfig(log: string, settings: string): string {
  return `import { json } from 'e2e/reporters';
import { installFakeModel } from '../../helpers/fake-model.ts';
import { installFakeLoopModel } from '../../helpers/fake-loop-model.ts';
${log}
let plans = 0;
` + fakeConfig('{}', `
  agents: { default: {
    model: installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Checked the app.' } }]),
    judge: installFakeModel(() => (++plans === 1
      ? { decision: 'step', title: 'Home', instruction: 'Check the home screen', summary: '' }
      : { decision: 'finish', title: '', instruction: '', summary: 'The home screen passed its check.' })),
  } },
  ${settings}
`);
}

it.each([
  { source: 'CLI', configured: "'list'", flags: ['--reporter', 'json'] },
  { source: 'config', configured: 'json()', flags: [] },
])('writes only the JSON report to stdout during explore ($source reporter selection)', ({ configured, flags }) => {
  const config = exploreConfig(
    "console.log('loading config: fixture-token');",
    `secrets: { token: 'fixture-token' },
    reporters: [${configured}, { name: 'audit', onSummary() { console.log('audit summary'); } }],`,
  );
  const { exitCode, stdout, stderr } = cli({ 'e2e.config.ts': config }, ['explore', 'Check the app', ...flags]);
  expect(exitCode, stderr).toBe(0);
  const report = JSON.parse(stdout) as Report1Document;
  assertValidReport(report);
  expect(report.run.explore?.ended).toBe('finished');
  expect(stderr).toMatch(/^loading config: <secret:token>$/mu);
  expect(stderr).toMatch(/^audit summary$/mu);
  expect(stdout + stderr).not.toContain('fixture-token');
});

describe('fixture rules through the CLI', () => {
  const SUPPORT = `import { test as base } from 'e2e';

export const test = base.extend<{ workspace: string }>({
  workspace: async ({}, use) => {
    await use('w');
  },
});
`;

  function collectionError(files: Record<string, string>): string {
    const ran = cli({ 'e2e.config.ts': fakeConfig('{ gadget: true }'), 'tests/support.ts': SUPPORT, ...files }, ['run', '--reporter', 'json']);
    expect(ran.exitCode).toBe(2);
    const report = JSON.parse(ran.stdout) as Report1Document;
    assertValidReport(report);
    expect(report.run.results).toEqual([]);
    expect(report.run.errors.map((error) => error.code)).toEqual(['COLLECTION_ERROR']);
    return report.run.errors[0]!.message;
  }

  it('names the file and line of the code that breaks a rule', () => {
    const header = "import { test } from './support.ts';\n\n";
    expect(collectionError({ 'tests/a.e2e.ts': `${header}test('fine', async ({ workspace }) => void workspace);\n\ntest('whole', async (fixtures) => {\n  void fixtures;\n});\n` })).toMatch(
      /^tests\/a\.e2e\.ts:5: test "whole" must destructure its first parameter/,
    );
    expect(collectionError({ 'tests/a.e2e.ts': `${header}test.describe('group', () => {\n  test.afterEach(async ({ workspace, ...rest }) => void [workspace, rest]);\n  test('one', () => {});\n});\n` })).toMatch(
      /^tests\/a\.e2e\.ts:4: afterEach hook takes the rest property "\.\.\.rest"/,
    );
    expect(collectionError({ 'tests/a.e2e.ts': `${header}test('one', () => {});\n\ntest.afterAll(({ workspce }) => void workspce);\n` })).toMatch(
      /^tests\/a\.e2e\.ts:5: afterAll hook names "workspce": target "fake" has no "workspce" fixture; available: agent, app, context, launch, platform, request, screen, services, session, workspace; did you mean "workspace"\?$/,
    );
    expect(collectionError({ 'tests/a.e2e.ts': `${header}test.beforeAll(({ platform }) => void platform);\n\ntest.beforeAll(({ app }) => void app);\ntest('one', () => {});\n` })).toMatch(
      /^tests\/a\.e2e\.ts:5: beforeAll hook names "app", a test fixture on target "fake"/,
    );
    const cyclic = `import { test as base } from 'e2e';\n\nexport const test = base.extend({\n  a: async ({ b }, use) => use(b),\n  b: async ({ a }, use) => use(a),\n});\n`;
    expect(collectionError({ 'tests/cyclic.ts': cyclic, 'tests/a.e2e.ts': `import { test } from './cyclic.ts';\ntest('one', () => {});\n` })).toMatch(
      /^tests\/cyclic\.ts:3: fixtures depend on each other in a cycle: "a" -> "b" -> "a"/,
    );
    const late = `import { test as base } from 'e2e';\n\nexport const test = base\n  .extend({\n    early: [async ({ platform, nope }, use) => use(String(platform) + String(nope)), { scope: 'worker' }],\n  });\n`;
    expect(collectionError({ 'tests/late.ts': late, 'tests/a.e2e.ts': `import { test } from './late.ts';\ntest('unused is fine', () => {});\ntest('one', ({ early }) => void early);\n` })).toMatch(
      /^tests\/late\.ts:\d: worker fixture "early" names "nope": no fixture is called "nope"/,
    );
  });
});
