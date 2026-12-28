import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { fakeCalls, installFakeModel, judgment } from '../helpers/fake-model.ts';
import { createProject, resultByTitle, runExisting, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';

const SUITE = `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('opens the file and a page beside it', async ({ app, context, screen }) => {
  await app.open();
  await expect(screen.getByRole('heading', 'Home')).toBeVisible();
  await screen.navigate('pages/about.html');
  await expect(screen.getByRole('heading', 'About')).toBeVisible();
  await screen.getByRole('link', 'Home').tap();
  await expect(screen.getByRole('heading', 'Home')).toBeVisible();
  expect(await screen.url()).toMatch(/^file:.*\\/site\\/index\\.html$/);
});

for (const target of ['../secret.html', '/etc/hosts', 'file:///etc/hosts', '..%2fsecret.html', 'pages']) {
  test('screen.navigate refuses ' + JSON.stringify(target), async ({ app, screen }) => {
    await app.open();
    await screen.navigate(target);
  });
}

test('screen.navigate refuses a file outside the directory', async ({ app, screen }) => {
  await app.open();
  await screen.navigate('../secret.html');
});
`;

const AGENT_SUITE = `import { test } from '@e2e-dev/web';

test('the agent cannot be led out of the directory', async ({ app, agent }) => {
  await app.open();
  await agent.act('Read the notes');
});
`;

const JUDGMENT_SUITE = `import { test } from '@e2e-dev/web';

test('judges from the tree', async ({ app, agent }) => {
  await app.open();
  await agent.assert('the page shows Home');
});

test('judges with vision on', async ({ app, agent }) => {
  await app.open();
  await agent.assert('the page shows Home', { vision: true });
});

test('judges from pixels alone', async ({ app, agent }) => {
  await app.open();
  await agent.assert('the page shows Home', { vision: 'only' });
});
`;

const SITE = {
  'site/index.html': '<!doctype html><title>Home</title><h1>Home</h1><a href="pages/about.html">About</a><a href="../secret.html">Notes</a>',
  'site/pages/about.html': '<!doctype html><title>About</title><h1>About</h1><a href="../index.html">Home</a>',
  'secret.html': '<!doctype html><h1>TOP-SECRET-NOTES</h1>',
};

const fileUrl = (project: FixtureProject): string => pathToFileURL(path.join(project.dir, 'site', 'index.html')).href;

describe('a file app', () => {
  let project: FixtureProject;
  let outcome: RunOutcome;

  beforeAll(async () => {
    project = createProject({ 'tests/file.e2e.ts': SUITE, ...SITE });
    outcome = await runExisting(project, { appUrl: fileUrl(project) });
  });

  afterAll(() => project?.cleanup());

  it('opens the file with no server, and the pages in its directory', () => {
    const result = resultByTitle(outcome, 'opens the file and a page beside it');
    expect(result.status, JSON.stringify(result.attempts.at(-1)?.error)).toBe('passed');
  });

  it('keeps the screen text and a screenshot of a failure', () => {
    const attempt = resultByTitle(outcome, 'screen.navigate refuses a file outside the directory').attempts[0]!;
    expect(attempt.failure).toMatchObject({ url: expect.stringMatching(/index\.html$/), screen: expect.anything(), screenshot: expect.anything() });
  });

  it('reports the file relative to the project as the app', () => {
    expect(outcome.report.run.targets.map((target) => target.appIdentity)).toEqual(['site/index.html']);
  });

  it('refuses a file outside the directory, however it is spelled, and a directory', () => {
    for (const target of ['../secret.html', '/etc/hosts', 'file:///etc/hosts', '..%2fsecret.html']) {
      const error = resultByTitle(outcome, `screen.navigate refuses ${JSON.stringify(target)}`).attempts[0]!.error;
      expect(error, target).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining("stays in the directory of the app's file") });
    }
    expect(resultByTitle(outcome, 'screen.navigate refuses "pages"').attempts[0]!.error).toMatchObject({
      code: 'POLICY_DENIED',
      message: expect.stringContaining('opens a file, not a directory'),
    });
    expect(resultByTitle(outcome, 'screen.navigate refuses a file outside the directory').attempts[0]!.error).toMatchObject({ code: 'POLICY_DENIED' });
  });
});

describe('the agent on a file app', () => {
  it('gets the screenshot it asks for, and is refused a file outside the directory by URL', async () => {
    const model = installFakeLoopModel((call) => {
      if (call.turn === 1) return [{ toolName: 'screenshot', input: {} }];
      if (call.turn === 2) return [{ toolName: 'navigate', input: { url: '../secret.html' } }];
      return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read the notes' } }];
    });
    const project = createProject({ 'tests/agent.e2e.ts': AGENT_SUITE, ...SITE });
    try {
      const outcome = await runExisting(project, { appUrl: fileUrl(project), config: { tests: 'tests/**/*.e2e.ts', agents: { default: { model } } } });
      expect(loopCalls).toHaveLength(3);
      expect(loopCalls[1]!.imageParts).toBe(1);
      expect(loopCalls[2]!.lastToolResult).toContain('POLICY_DENIED');
      expect(loopCalls[2]!.lastToolResult).toContain("stays in the directory of the app's file");
      expect(resultByTitle(outcome, 'the agent cannot be led out of the directory').attempts).toHaveLength(1);
      for (const call of loopCalls) {
        expect([call.prompt, call.lastPrompt, ...call.toolResults].join('\n')).not.toContain('TOP-SECRET-NOTES');
      }
    } finally {
      project.cleanup();
    }
  }, 120_000);
});

describe('a judgment on a file app', () => {
  let project: FixtureProject;
  let outcome: RunOutcome;

  beforeAll(async () => {
    const judge = installFakeModel(() => judgment(true, 'the heading reads Home'));
    project = createProject({ 'tests/judgment.e2e.ts': JUDGMENT_SUITE, ...SITE });
    outcome = await runExisting(project, { appUrl: fileUrl(project), config: { tests: 'tests/**/*.e2e.ts', agents: { default: { model: judge } } } });
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('sends the judge a screenshot when vision asks for one', () => {
    expect(outcome.results.map((result) => result.status), JSON.stringify([outcome.report.run.errors, outcome.results.map((r) => r.attempts.at(-1)?.error)])).toEqual(['passed', 'passed', 'passed']);
    expect(fakeCalls.map((call) => call.images.length)).toEqual([0, 1, 1]);
  });
});
