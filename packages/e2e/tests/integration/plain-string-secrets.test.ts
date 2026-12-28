import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunEvent } from '../../src/run/events.ts';
import type { RunOutcome } from '../../src/run/runner.ts';
import { fakeCalls, installFakeModel, judgment } from '../helpers/fake-model.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { contentsUnder, counterTarget, createProject, listExisting, resultByTitle, runProject, runProjectWithConfigFile, workerFakeConfigSource, type FixtureProject } from '../helpers/run-project.ts';

const SECRET = 'plain-Zr8Kq2Wm5Tx9';
const MARKER = '<secret:probe>';
const SECRET_FORMS = [SECRET, Buffer.from(SECRET).toString('base64'), Buffer.from(SECRET).toString('base64url')].map((form) => form.toLowerCase());

const CONFIG = `import type { E2EConfig, StepExecutor } from 'e2e';
import { appendFileSync } from 'node:fs';
import { web } from '@e2e-dev/web';

const recording: StepExecutor = {
  name: 'recording',
  version: '1',
  cache: 'off',
  async runStep(context) {
    const { instruction, params } = context.step;
    appendFileSync(new URL('./executor-input.jsonl', import.meta.url), JSON.stringify({ instruction, params, agentContext: context.agentContext, titlePath: context.attempt.titlePath }) + '\\n');
    if (context.step.secrets.length > 0) {
      const observation = await context.observe();
      const id = /#(\\S+) textbox "Focus target"/.exec(observation.text)?.[1];
      if (id === undefined) return { status: 'failed', summary: 'no focus target' };
      await context.actions.typeSecret({ id }, context.step.secrets[0]!.name);
    }
    return { status: 'passed', summary: 'done' };
  },
};

export default {
  targets: [{ name: 'web', engine: web({ app: { url: process.env.APP_URL! } }) }],
  workers: 1,
  reporters: ['markdown', 'junit', 'ctrf'],
  secrets: { probe: ${JSON.stringify(SECRET)} },
  agents: { default: { executor: recording } },
} satisfies E2EConfig;
`;

const SUITE = `import { describe, expect, secrets, test } from 'e2e';
const S = ${JSON.stringify(SECRET)};

describe(\`suite \${S}\`, { tags: ['smoke', S] }, () => {
  const tags = [\`case-\${S}\`];
  test(\`title holds \${S}\`, { tags, agentContext: \`context \${S}\` }, async ({ agent, screen }) => {
    console.log(\`stdout carries \${S}\`);
    console.error(\`stderr carries \${S}\`);
    await screen.navigate(\`/?token=\${S}\`);
    await screen.getByLabel('Focus target').fill(S);
    await agent.act(\`inspect \${S} with {note}\`, { params: { note: S, [\`key \${S}\`]: [S] } });
    await expect(screen.getByText(\`missing \${S}\`)).toBeVisible({ timeout: 500 });
  });
  tags.length = 0;
});

test('types the secret through its handle', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('paste the key into the focus target', { params: { key: secrets.get('probe') } });
  await expect(screen.getByLabel('Focus target')).toHaveValue(S);
});
`;

function pathsUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const entry = path.join(dir, name);
    return statSync(entry).isDirectory() ? [name, ...pathsUnder(entry).map((inner) => path.join(name, inner))] : [name];
  });
}

describe('a secret value passed as a plain string', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;
  const events: RunEvent[] = [];

  beforeAll(async () => {
    app = await startFixtureApp();
    ({ outcome, project } = await runProjectWithConfigFile(
      { 'tests/plain.e2e.ts': SUITE },
      { appUrl: app.url, configSource: CONFIG, runOptions: { onEvent: (event: RunEvent) => { events.push(event); } } },
    ));
  }, 120_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('runs the test under its redacted title and id, its error still masked', () => {
    const result = resultByTitle(outcome, `title holds ${MARKER}`);
    expect(result.status).toBe('failed');
    expect(result.test.titlePath).toEqual([`suite ${MARKER}`, `title holds ${MARKER}`]);
    expect(result.test.id).toBe('tests/plain.e2e.ts::suite%20%3Csecret%3Aprobe%3E::title%20holds%20%3Csecret%3Aprobe%3E');
    const attempt = result.attempts.at(-1)!;
    expect(attempt.error?.code).toBe('ASSERTION_FAILED');
    expect(attempt.error?.message).toContain(`getByText("missing ${MARKER}")`);
    expect(attempt.steps.map((step) => step.label)).toContain(`inspect ${MARKER} with {note}`);
  });

  it('masks inherited and local tags in reports and listings while selecting the declared tags', async () => {
    const tags = ['smoke', MARKER, `case-${MARKER}`];
    expect(outcome.report.run.results[0]?.tags).toEqual(tags);
    const config = { targets: [counterTarget('fake')], secrets: { probe: SECRET } };
    const selected = await listExisting(project, { config, tags: [SECRET, `case-${SECRET}`], tagMode: 'all' });
    expect(selected.pairs.filter((pair) => pair.disposition === 'run').map((pair) => pair.tags)).toEqual([tags]);
    const excluded = await listExisting(project, { config, excludeTags: [SECRET] });
    expect(excluded.pairs.filter((pair) => pair.disposition === 'run').map((pair) => pair.title)).toEqual(['types the secret through its handle']);
    const literal = await listExisting(project, { config, excludeTags: [MARKER] });
    expect(literal.pairs.filter((pair) => pair.disposition === 'run')).toHaveLength(2);
  });

  it('masks tag filters in the error when no tests match', async () => {
    const config = { targets: [counterTarget('fake')], secrets: { probe: SECRET } };
    const error = await listExisting(project, { config, tags: [SECRET, 'absent'], tagMode: 'all' }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain(`all of the tags ${MARKER}, absent`);
    expect(String(error)).not.toContain(SECRET);
    const excluded = listExisting(project, { config, tags: ['smoke'], excludeTags: [SECRET] });
    await expect(excluded).rejects.toThrow(`excluded tags ${MARKER}`);
    await expect(listExisting(project, { config, tags: [MARKER] })).rejects.toThrow(`${MARKER} (no test declares it)`);
    await expect(listExisting(project, { config, tags: ['secret:probe'] })).rejects.toThrow('secret:probe (no test declares it)');
  });

  it('suggests a close tag only for an unmasked filter', async () => {
    const config = { targets: [counterTarget('fake')], secrets: { probe: SECRET, filter: 'smokes' } };
    await expect(listExisting(project, { config, tags: ['smokes'] })).rejects.toThrow('<secret:filter> (no test declares it)');
    await expect(listExisting(project, { config, tags: ['smoky'] })).rejects.toThrow('did you mean smoke');
    await expect(listExisting(project, { config, tags: ['smoke,'] })).rejects.toThrow('smoke, (did you mean smoke?)');
  });

  it('selects the original tag and reports masked tags with two workers', async () => {
    const file = `import { test } from 'e2e';
test('selected', { tags: ['${SECRET}'] }, () => {});
test('unrelated', { tags: ['smoke'] }, () => {});`;
    const { project: local, outcome: result } = await runProjectWithConfigFile(
      { 'tests/one.e2e.ts': file, 'tests/two.e2e.ts': file },
      { configSource: workerFakeConfigSource(2, ` secrets: { probe: '${SECRET}' },`), runOptions: { tags: [SECRET] } },
    );
    try {
      expect(result.exitCode).toBe(0);
      expect(result.report.run.results.filter((entry) => entry.selected).map((entry) => entry.tags)).toEqual([[MARKER], [MARKER]]);
    } finally {
      local.cleanup();
    }
  }, 30_000);

  it('hides the whole tag when encoding a marker would reveal another secret', async () => {
    const config = { targets: [counterTarget('fake')], secrets: { 'qa,prod': SECRET, other: 'qa%2Cprod' } };
    const { outcome: result, project: local } = await runProject(
      { 'tests/tags.e2e.ts': `import { test } from 'e2e';
test('selected', { tags: ['${SECRET}', 'smoke'] }, () => {});
test('literal', { tags: ['…'] }, () => {});` },
      { config, runOptions: { tags: [SECRET] } },
    );
    try {
      assertValidReport(result.report);
      expect(result.report.run.results).toMatchObject([
        { tags: ['…', 'smoke'], selected: true, status: 'passed' },
        { tags: ['…'], selected: false },
      ]);
      const excluded = await listExisting(local, { config, excludeTags: [SECRET] });
      expect(excluded.pairs.filter((pair) => pair.disposition === 'run').map((pair) => pair.title)).toEqual(['literal']);
      await expect(listExisting(local, { config, tags: [SECRET, 'absent'], tagMode: 'all' })).rejects.toThrow('all of the tags …, absent');
    } finally {
      local.cleanup();
    }
  });

  it('keeps masked tags unique and comma-free in the report', async () => {
    const marker = '<secret:qa%2Cprod>';
    const { outcome: result, project: local } = await runProject(
      { 'tests/tags.e2e.ts': `import { test } from 'e2e';
test('selected', { tags: ['${SECRET}', '${marker}'] }, () => {});
test('literal', { tags: ['${marker}'] }, () => {});` },
      { config: { targets: [counterTarget('fake')], secrets: { 'qa,prod': SECRET } }, runOptions: { tags: [SECRET] } },
    );
    try {
      assertValidReport(result.report);
      expect(result.report.run.results).toMatchObject([
        { tags: [marker], selected: true, status: 'passed' },
        { tags: [marker], selected: false },
      ]);
    } finally {
      local.cleanup();
    }
  });

  it.each([
    ['test', [SECRET, SECRET], 'twice', MARKER],
    ['describe', [`bad,${SECRET}`], 'no comma', `bad,${MARKER}`],
  ] as const)('masks invalid tags in %s collection errors', async (kind, tags, message, display) => {
    const local = createProject({
      'tests/invalid.e2e.ts': `import { ${kind} } from 'e2e';
${kind}('invalid', { tags: ${JSON.stringify(tags)} }, () => {});`,
    });
    try {
      const config = { targets: [counterTarget('fake')], secrets: { probe: SECRET } };
      const error = await listExisting(local, { config }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain(message);
      expect(String(error)).toContain(display);
      expect(String(error)).not.toContain(SECRET);
    } finally {
      local.cleanup();
    }
  });

  it('hands the executor the instruction, params, agent context, and title path redacted', () => {
    const inputs = readFileSync(path.join(project.dir, 'executor-input.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as unknown);
    expect(inputs).toEqual([
      {
        instruction: `inspect ${MARKER} with {note}`,
        params: { note: MARKER, [`key ${MARKER}`]: [MARKER] },
        agentContext: `context ${MARKER}`,
        titlePath: [`suite ${MARKER}`, `title holds ${MARKER}`],
      },
      {
        instruction: 'paste the key into the focus target',
        params: { key: { kind: 'secret', name: 'probe', purpose: 'generic-secret' } },
        titlePath: ['types the secret through its handle'],
      },
    ]);
  });

  it('still types the real value through the secret handle', () => {
    expect(resultByTitle(outcome, 'types the secret through its handle').status).toBe('passed');
  });

  it('keeps the value out of every output event, report, reporter file, and file name under .e2e', () => {
    const output = events.filter((event) => event.type === 'output');
    expect(output.map((event) => event.text).join('')).toContain(`stdout carries ${MARKER}`);
    expect(output.map((event) => event.text).join('')).toContain(`stderr carries ${MARKER}`);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(JSON.stringify(outcome.report)).not.toContain(SECRET);
    const root = path.join(project.dir, '.e2e');
    const names = pathsUnder(root);
    expect(names).toContain('junit.xml');
    expect(names).toContain('summary.md');
    expect(names).toContain('ctrf.json');
    expect(names.some((name) => name.endsWith('trace.md'))).toBe(true);
    for (const name of names) expect(name.includes(SECRET), name).toBe(false);
    for (const [file, text] of contentsUnder(root)) {
      for (const form of SECRET_FORMS) expect(text.toLowerCase().includes(form), file).toBe(false);
    }
    expect(readFileSync(path.join(root, 'junit.xml'), 'utf8')).toContain('title holds &lt;secret:probe&gt;');
    expect(readFileSync(path.join(root, 'ctrf.json'), 'utf8')).toContain('title holds <secret:probe>');
  });
});

const BUILT_IN_SUITE = `import { test, expect } from 'e2e';
const S = ${JSON.stringify(SECRET)};

test(\`built-in agent \${S}\`, { agentContext: \`context \${S}\` }, async ({ app, agent }) => {
  await app.open();
  await agent.act(\`inspect \${S} with {note}\`, { params: { note: S } });
  await agent.assert(\`the page does not show \${S}\`);
});
`;

describe('a secret value passed as a plain string to the built-in agent', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'inspected' } }]);
    const judge = installFakeModel(() => judgment(true, 'nothing secret is shown'));
    ({ outcome, project } = await runProject(
      { 'tests/built-in.e2e.ts': BUILT_IN_SUITE },
      { appUrl: app.url, config: { tests: 'tests/**/*.e2e.ts', agents: { default: { model, judge } }, secrets: { probe: SECRET } } },
    ));
  }, 120_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('sends the act loop and the judgment the redacted instruction, params, and context', () => {
    expect(resultByTitle(outcome, `built-in agent ${MARKER}`).status).toBe('passed');
    expect(loopCalls.length).toBeGreaterThan(0);
    const [act] = loopCalls;
    expect(act!.prompt).toContain(`Execute this test step: inspect ${MARKER} with {note}`);
    expect(act!.prompt).toContain(`{"note":"${MARKER}"}`);
    expect(act!.prompt).toContain(`Test: built-in agent ${MARKER}`);
    expect(act!.system).toContain(`context ${MARKER}`);
    expect(fakeCalls).toHaveLength(1);
    expect(fakeCalls[0]!.instruction).toBe(`the page does not show ${MARKER}`);
    expect(fakeCalls[0]!.prompt).toContain(`Test: built-in agent ${MARKER}`);
    expect(fakeCalls[0]!.system).toContain(`context ${MARKER}`);
    expect(JSON.stringify([loopCalls, fakeCalls])).not.toContain(SECRET);
  });
});
