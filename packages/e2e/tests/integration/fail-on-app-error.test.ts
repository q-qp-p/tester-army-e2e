import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Engine, EngineEvent } from '@e2e-dev/core/lib/engine/index';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import type { E2EConfig } from '../../src/index.ts';
import type { RunOutcome } from '../../src/run/runner.ts';
import { createFakeEngine, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, resultByTitle, runExisting, runProject, type FixtureProject } from '../helpers/run-project.ts';

const sessionModule = new URL('../../dist/session/host.js', import.meta.url).href;
const { SessionHost } = (await import(sessionModule)) as typeof import('../../src/session/host.ts');
const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');

const SECRET = 'tok-secret-4242';
const errorsByPath = new Map([
  ['/boom-secret', `leaked ${SECRET}`],
]);
const HINT = '. Read them with app.errors of the context that threw them, or set failOnAppError: false on a test that expects them';
const NO_ERRORS = 'reports no uncaught app errors: the handle it opened declares no errors, and';

const SUITE = `import { test } from 'e2e';

test('passes on a quiet page', async ({ screen }) => {
  await screen.navigate('/quiet');
});

test('fails on a page that throws', async ({ screen }) => {
  await screen.navigate('/boom');
});

test('fails on an error in a client it launched', async ({ screen, launch }) => {
  await screen.navigate('/quiet');
  const made = await launch({ name: 'made' });
  await made.screen.navigate('/boom-made');
  await made.dispose();
});

test('fails on an error a client it left open throws as it closes', async ({ screen, launch }) => {
  await screen.navigate('/quiet');
  const made = await launch({ name: 'left-open' });
  await made.screen.navigate('/throws-on-close');
});

test('keeps its own failure', async ({ screen }) => {
  await screen.navigate('/boom');
  throw new Error('the test failed first');
});

test('marked to fail', { fail: 'planted bug' }, async ({ screen }) => {
  await screen.navigate('/boom');
});

test('retries', { retries: 1 }, async ({ screen }) => {
  globalThis.appErrorTries = (globalThis.appErrorTries ?? 0) + 1;
  await screen.navigate(globalThis.appErrorTries === 1 ? '/boom' : '/quiet');
});

test('redacts a secret', async ({ screen }) => {
  await screen.navigate('/boom-secret');
});

test('counts every error', async ({ screen }) => {
  await screen.navigate('/boom-many');
});

test.describe('teardown', () => {
  test.afterEach(async ({ screen }) => {
    await screen.navigate('/boom-teardown');
  });

  test('counts an error in afterEach', async ({ screen }) => {
    await screen.navigate('/quiet');
  });
});

test.describe('screen', () => {
  test.afterEach(async ({ screen }) => {
    await screen.navigate('/torn-down');
  });

  test('shows the screen the app threw on', async ({ screen }) => {
    await screen.navigate('/boom-screen');
  });
});

test.describe('members', { serial: true }, () => {
  test('member that opts out', { failOnAppError: false }, async ({ screen }) => {
    await screen.navigate('/boom-member');
  });

  test('member after it', async ({ screen }) => {
    await screen.navigate('/quiet');
  });

  test('member that throws', async ({ screen }) => {
    await screen.navigate('/boom-last');
  });
});
`;

function throwingEngine(options: { readonly errors?: boolean } = {}): Engine {
  const throwsOnClose = new Set<number>();
  const thrown = (onEvent: ((event: EngineEvent) => void) | undefined, message: string): void => {
    onEvent?.({ type: 'pageError', text: message, error: { name: 'TypeError', message, stack: `TypeError: ${message}\n    at page (app.js:1:1)` } });
  };
  const fake: FakeEngineHandle = createFakeEngine({
    ...(options.errors === false ? {} : { errors: true }),
    scene: () => {
      const count: ScriptedNode = { id: 'count', role: 'status', name: 'Count', text: '0' };

      return [
        { id: 'page', role: 'main', name: 'Page' },
        {
          id: 'more',
          role: 'button',
          name: 'More',
          on: () => {
            count.text = String(Number(count.text) + 1);
          },
        },
        count,
      ];
    },
    onNavigate: (url, index) => {
      const { pathname } = new URL(url);
      const onEvent = fake.opens[index]?.onEvent;
      if (pathname === '/throws-on-close') {
        throwsOnClose.add(index);
      }
      if (!pathname.startsWith('/boom')) {
        return;
      }

      const message = errorsByPath.get(pathname) ?? `failed ${pathname}`;
      const count = pathname === '/boom-many' ? 600 : 1;
      for (let each = 0; each < count; each += 1) {
        thrown(onEvent, count === 1 ? message : `error ${each}`);
      }
    },
    onClose: (index) => {
      if (throwsOnClose.has(index)) {
        thrown(fake.opens[index]?.onEvent, 'thrown as it closed');
      }
    },
  });
  return fake.engine;
}

async function runOn(files: Readonly<Record<string, string>>, config: Partial<E2EConfig>, check: (outcome: RunOutcome) => void): Promise<void> {
  const { outcome, project } = await runProject(files, { config: { cache: 'off', ...config } });
  try {
    check(outcome);
  } finally {
    project.cleanup();
  }
}

const summary = (outcome: RunOutcome): readonly string[] =>
  outcome.results.map((result) => `${result.target.name} ${result.test.title} ${result.attempts[0]?.error?.code ?? result.status}`).toSorted();

describe('failOnAppError in a run', { timeout: 120_000 }, () => {
  let project: FixtureProject;
  let outcome: RunOutcome;
  const providerKey = process.env.OPENAI_API_KEY;

  beforeAll(async () => {
    delete (globalThis as { appErrorTries?: number }).appErrorTries;
    project = createProject({ 'tests/errors.e2e.ts': SUITE });
    outcome = await runExisting(project, {
      config: { targets: [{ name: 'throwing', engine: throwingEngine() }], failOnAppError: true, secrets: { token: SECRET }, cache: 'off' },
    });
  }, 120_000);

  afterAll(() => {
    project?.cleanup();
    if (providerKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = providerKey;
    }
  });

  const error = (title: string) => resultByTitle(outcome, title).attempts[0]?.error;

  it('fails a test whose app threw, in its own context, a client it launched, or afterEach, and passes one whose app did not', () => {
    expect(error('fails on a page that throws')).toMatchObject({
      code: 'APP_ERROR',
      category: 'test',
      phase: 'body',
      message: `the app threw an error nothing caught, and failOnAppError is on: "TypeError: failed /boom"${HINT}`,
    });
    expect(resultByTitle(outcome, 'passes on a quiet page').status).toBe('passed');
    expect(error('fails on an error in a client it launched')?.message).toContain('"TypeError: failed /boom-made"');
    expect(error('fails on an error a client it left open throws as it closes')?.message).toContain('"TypeError: thrown as it closed"');
    expect(error('counts an error in afterEach')).toMatchObject({ phase: 'afterEach', message: expect.stringContaining('"TypeError: failed /boom-teardown"') });
    assertValidReport(outcome.report);
  });

  it('keeps the failure the test met first, passes a test marked to fail for it, and retries', () => {
    expect(error('keeps its own failure')).toMatchObject({ code: 'ERROR', message: 'the test failed first' });
    expect(resultByTitle(outcome, 'keeps its own failure').attempts[0]?.secondaryErrors).toEqual([]);
    expect(resultByTitle(outcome, 'marked to fail')).toMatchObject({ status: 'passed', attempts: [{ expectedFailure: { reason: 'planted bug', error: { code: 'APP_ERROR' } } }] });
    expect(resultByTitle(outcome, 'retries').attempts.map((attempt) => attempt.error?.code)).toEqual(['APP_ERROR', undefined]);
    expect(resultByTitle(outcome, 'retries').status).toBe('flaky');
  });

  it('redacts a configured secret', () => {
    expect(error('redacts a secret')?.message).toContain('"TypeError: leaked <secret:token>"');
    expect(error('redacts a secret')?.message).not.toContain(SECRET);
  });

  it('counts every error, beyond the 500 app.errors keeps, and quotes the first', () => {
    expect(error('counts every error')?.message).toBe(
      `the app threw 600 errors nothing caught, and failOnAppError is on: "TypeError: error 0"; "TypeError: error 1"; "TypeError: error 2"; and 597 more${HINT}`,
    );
  });

  it('shows the screen the app threw on in the failure evidence, before teardown navigates away', () => {
    expect(resultByTitle(outcome, 'shows the screen the app threw on').attempts[0]).toMatchObject({
      error: { code: 'APP_ERROR' },
      failure: { url: expect.stringMatching(/\/boom-screen$/) },
    });
    expect(resultByTitle(outcome, 'counts an error in afterEach').attempts[0]?.failure?.url).toMatch(/\/boom-teardown$/);
  });

  it('checks each serial group member on its own', () => {
    const members = outcome.report.run.serialGroups[0]?.attempts[0]?.members ?? [];
    expect(members.map((member) => member.error?.message)).toEqual([undefined, undefined, expect.stringContaining('"TypeError: failed /boom-last"')]);
  });
});

describe('failOnAppError and the cache', { timeout: 120_000 }, () => {
  const tapExecutor: StepExecutor = {
    name: 'tap-executor',
    version: 'test',
    async runStep(context) {
      const observation = await context.observe();
      await context.actions.tap({ id: nodeIdFor(observation.text, /button "More"/) });
      return { status: 'passed', summary: 'tapped More', verify: [{ role: 'status', name: 'Count', check: 'exact', expected: '1' }] };
    },
  };

  it('leaves a recording the app threw after unconfirmed, although an afterEach assertion passes later', () =>
    runOn(
      {
        'tests/act.e2e.ts': `import { test, expect } from 'e2e';

test.afterEach(async ({ screen }) => {
  await expect(screen.getByRole('main')).toBeVisible();
});

test('acts, then the app throws', async ({ screen, agent }) => {
  await screen.navigate('/quiet');
  await agent.act('tap More');
  await screen.navigate('/boom');
});
`,
      },
      {
        targets: [{ name: 'throwing', engine: throwingEngine() }],
        agents: { default: { executor: tapExecutor } },
        failOnAppError: true,
        cache: 'read-write',
      },
      (outcome) => {
        const attempt = resultByTitle(outcome, 'acts, then the app throws').attempts[0];
        expect(attempt?.error?.code).toBe('APP_ERROR');
        expect(attempt?.steps.find((step) => step.api === 'agent.act')?.cache?.write).toBe('unconfirmed');
        expect(attempt?.steps.find((step) => step.api === 'expect.toBeVisible')?.status).toBe('passed');
      },
    ));
});

describe('failOnAppError on targets', { timeout: 120_000 }, () => {
  const TARGET_SUITE = `import { test } from 'e2e';

test('throws', async ({ screen }) => {
  await screen.navigate('/boom');
});

test('asks for it', { failOnAppError: true }, async ({ screen }) => {
  await screen.navigate('/boom');
});

test('opts out', { failOnAppError: false }, async ({ screen }) => {
  await screen.navigate('/boom');
});
`;
  const targets = (errors: boolean) => [
    { name: 'plain', engine: throwingEngine({ errors }) },
    { name: 'strict', engine: throwingEngine({ errors }), failOnAppError: true },
  ];

  it("is off unless asked, a target's own wins over the config, and a test's over both", () =>
    runOn({ 'tests/errors.e2e.ts': TARGET_SUITE }, { targets: targets(true) }, (outcome) => {
      expect(summary(outcome)).toEqual([
        'plain asks for it APP_ERROR',
        'plain opts out passed',
        'plain throws passed',
        'strict asks for it APP_ERROR',
        'strict opts out passed',
        'strict throws APP_ERROR',
      ]);
    }));

  it('fails each attempt that asks it of a handle that reports no errors, naming the test and the target', () =>
    runOn({ 'tests/errors.e2e.ts': TARGET_SUITE }, { targets: targets(false) }, (outcome) => {
      expect(outcome.status).toBe('error');
      expect(summary(outcome)).toEqual([
        'plain asks for it UNSUPPORTED_CAPABILITY',
        'plain opts out passed',
        'plain throws passed',
        'strict asks for it UNSUPPORTED_CAPABILITY',
        'strict opts out passed',
        'strict throws UNSUPPORTED_CAPABILITY',
      ]);
      const message = (target: string, title: string) =>
        outcome.results.find((result) => result.target.name === target && result.test.title === title)?.attempts[0]?.error?.message;
      expect(message('plain', 'asks for it')).toBe(
        `target "plain" (engine fake) ${NO_ERRORS} test "asks for it" in tests/errors.e2e.ts turns failOnAppError on in its own or its group's options; turn it off there, or keep the test off this target with its targets or platforms option`,
      );
      expect(message('strict', 'throws')).toBe(
        `target "strict" (engine fake) ${NO_ERRORS} failOnAppError is on for it in the config; set failOnAppError on the targets whose engine reports errors instead, or failOnAppError: false on this one`,
      );
    }));

  it('refuses a launch() of a client on a target whose handle reports no errors, and allows it with the option off', () =>
    runOn(
      {
        'tests/launch.e2e.ts': `import { test } from 'e2e';

test('launches a silent client', { targets: ['reporting'] }, async ({ launch }) => {
  await launch({ name: 'silent-client', target: 'silent' });
});

test('launches it with the option off', { targets: ['reporting'], failOnAppError: false }, async ({ launch }) => {
  const made = await launch({ name: 'silent-client', target: 'silent' });
  await made.dispose();
});
`,
      },
      {
        targets: [
          { name: 'reporting', engine: throwingEngine(), failOnAppError: true },
          { name: 'silent', engine: throwingEngine({ errors: false }) },
        ],
      },
      (outcome) => {
        const result = (title: string) => outcome.results.find((each) => each.target.name === 'reporting' && each.test.title === title);
        expect(result('launches a silent client')?.attempts[0]?.error).toMatchObject({
          code: 'UNSUPPORTED_CAPABILITY',
          message: expect.stringContaining('launch() opened context "silent-client" on target "silent" (engine fake), which reports no uncaught app errors'),
        });
        expect(result('launches it with the option off')?.status).toBe('passed');
      },
    ));
});

describe('failOnAppError in e2e mcp open_session {test}', { timeout: 120_000 }, () => {
  const SESSION_TESTS = {
    'tests/throws.e2e.ts': `import { test } from 'e2e';\n\ntest('throws', async ({ screen }) => {\n  await screen.navigate('/boom');\n});\n`,
    'tests/quiet.e2e.ts': `import { test } from 'e2e';\n\ntest('stays quiet', async ({ screen }) => {\n  await screen.navigate('/quiet');\n});\n`,
    'tests/opts-out.e2e.ts': `import { test } from 'e2e';\n\ntest('opts out', { failOnAppError: false }, async ({ screen }) => {\n  await screen.navigate('/boom');\n});\n`,
    'tests/left-open.e2e.ts': `import { test } from 'e2e';\n\ntest('leaves a client open', async ({ screen, launch }) => {\n  await screen.navigate('/quiet');\n  const made = await launch({ name: 'left-open' });\n  await made.screen.navigate('/throws-on-close');\n});\n`,
    'tests/teardown.e2e.ts': `import { test } from 'e2e';\n\ntest.afterEach(async ({ screen }) => {\n  await screen.navigate('/boom-teardown');\n});\n\ntest('throws in afterEach', async ({ screen }) => {\n  await screen.navigate('/quiet');\n});\n`,
  };

  function host(project: FixtureProject, engine: Engine) {
    return new SessionHost({
      locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
      loadConfig: async (configPath) => ({
        ...resolveConfig({ targets: [{ name: 'throwing', engine }], failOnAppError: true, cache: 'off' } as E2EConfig as never, { projectRoot: project.dir, env: {}, configPath }),
        configPath,
      }),
      loadEngineConfig: () => Promise.reject(new Error('these sessions open on the config')),
      env: {},
      headed: false,
      log: () => undefined,
    });
  }

  it('fails the test when its body ends, and reports what the app threw after it at close_session, a client the test left open closing included', async () => {
    const project = createProject(SESSION_TESTS);
    const sessions = host(project, throwingEngine());
    try {
      expect((await sessions.open({ test: 'tests/throws.e2e.ts' })).text).toMatch(
        /^Test "throws" \(tests\/throws\.e2e\.ts:\d+\) failed after \S+; \d+ steps? ran\.\nAPP_ERROR: the app threw an error nothing caught, and failOnAppError is on: "TypeError: failed \/boom"\./,
      );
      await sessions.close('done');

      for (const [file, title] of [['quiet', 'stays quiet'], ['opts-out', 'opts out']]) {
        expect((await sessions.open({ test: `tests/${file}.e2e.ts` })).text).toMatch(new RegExp(`^Test "${title}" .* passed`));
        expect((await sessions.close('done')).text).not.toContain('APP_ERROR');
      }

      expect((await sessions.open({ test: 'tests/teardown.e2e.ts' })).text).toMatch(/^Test "throws in afterEach" .* passed/);
      expect((await sessions.close('done')).text).toContain('Cleanup (afterEach): APP_ERROR: the app threw an error nothing caught, and failOnAppError is on: "TypeError: failed /boom-teardown".');

      expect((await sessions.open({ test: 'tests/left-open.e2e.ts' })).text).toMatch(/^Test "leaves a client open" .* passed/);
      expect((await sessions.close('done')).text).toContain('Cleanup (afterEach): APP_ERROR: the app threw an error nothing caught, and failOnAppError is on: "TypeError: thrown as it closed".');
    } finally {
      await sessions.closeAll('done');
      project.cleanup();
    }
  });

  it('refuses a test that asks it of a handle that reports no errors, once the handle opens', async () => {
    const project = createProject(SESSION_TESTS);
    const sessions = host(project, throwingEngine({ errors: false }));
    try {
      await expect(sessions.open({ test: 'tests/quiet.e2e.ts' })).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: `target "throwing" (engine fake) ${NO_ERRORS} failOnAppError is on for it in the config; set failOnAppError on the targets whose engine reports errors instead, or failOnAppError: false on this one`,
      });
      expect((await sessions.open({ test: 'tests/opts-out.e2e.ts' })).text).toMatch(/^Test "opts out" .* passed/);
      await sessions.close('done');
    } finally {
      project.cleanup();
    }
  });
});
