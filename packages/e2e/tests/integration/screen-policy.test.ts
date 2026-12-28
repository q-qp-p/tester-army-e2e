import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigurationError } from '@e2e-dev/core/engine';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { createFakeEngine, FAKE_APP_URL, type FakeEngineBehavior } from '../helpers/fake-engine.ts';
import { resultByTitle, runProject, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';
import { PNG_1X1 } from '../helpers/snapshot.ts';

const BLOCKED = 'the app hides this screen from automation';

const SUITE = `import { test, expect } from 'e2e';

test('a locator reads the screen', async ({ app, screen }) => {
  await app.open();
  await expect(screen.getByRole('button', 'Submit')).toBeVisible();
  await screen.getByRole('button', 'Submit').tap();
});

test('the agent acts', async ({ app, agent }) => {
  await app.open();
  await agent.act('Tap Submit');
});

test('a failure', async ({ app, screen }) => {
  await app.open();
  await screen.getByRole('button', 'Submit').tap();
  throw new Error('failed on purpose');
});
`;

const pixels = { data: PNG_1X1, mediaType: 'image/png', scale: 1 } as const;

async function runOn(behavior: FakeEngineBehavior): Promise<{ outcome: RunOutcome; project: FixtureProject }> {
  const model = installFakeLoopModel((call) =>
    call.turn === 1
      ? [{ toolName: 'screenshot', input: {} }]
      : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'tapped Submit' } }],
  );
  const fake = createFakeEngine({ platform: 'web', artifacts: true, pixels: () => ({ pixels }), ...behavior });
  return runProject(
    { 'tests/policy.e2e.ts': SUITE },
    { appUrl: FAKE_APP_URL, config: { targets: [{ name: 'fake', engine: fake.engine }], trace: 'on', agents: { default: { model } } } },
  );
}

describe('an app at a URL', () => {
  let outcome: RunOutcome;
  let project: FixtureProject;
  let imageParts: readonly number[];

  beforeAll(async () => {
    ({ outcome, project } = await runOn({}));
    imageParts = loopCalls.map((call) => call.imageParts);
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('sends the model the screenshot it asked for, keeps a screenshot of the failure, and traces the screen', () => {
    expect(resultByTitle(outcome, 'the agent acts').status).toBe('passed');
    expect(imageParts.some((count) => count > 0)).toBe(true);
    const failed = resultByTitle(outcome, 'a failure').attempts[0]!;
    expect(failed.failure).toMatchObject({ screen: expect.anything(), screenshot: expect.anything() });
    expect(resultByTitle(outcome, 'the agent acts').attempts[0]!.steps.some((step) => step.screen !== undefined)).toBe(true);
  });
});

describe('an engine that blocks its screen', () => {
  let outcome: RunOutcome;
  let project: FixtureProject;
  let modelCalls: number;

  beforeAll(async () => {
    ({ outcome, project } = await runOn({ observe: () => { throw new ConfigurationError('POLICY_DENIED', BLOCKED); } }));
    modelCalls = loopCalls.length;
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('refuses the agent before any model call', () => {
    const error = resultByTitle(outcome, 'the agent acts').attempts[0]!.error;
    expect(error).toMatchObject({ code: 'POLICY_DENIED', message: expect.stringContaining(BLOCKED) });
    expect(modelCalls).toBe(0);
  });

  it('keeps the screen out of the trace and the failure evidence', () => {
    for (const result of outcome.results) {
      for (const attempt of result.attempts) {
        expect(attempt.steps.filter((step) => step.screen !== undefined), JSON.stringify(result.test)).toEqual([]);
      }
    }
    const failed = resultByTitle(outcome, 'a failure').attempts[0]!;
    expect(failed.error?.message).toContain('failed on purpose');
    expect(failed.failure ?? {}).not.toHaveProperty('screen');
    expect(failed.failure ?? {}).not.toHaveProperty('nodes');
    expect(failed.failure ?? {}).not.toHaveProperty('screenshot');
  });
});

it('keeps failure screenshots when observe() throws UNSUPPORTED_CAPABILITY', async () => {
  const { outcome, project } = await runOn({
    observe: () => { throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'observation refused'); },
  });
  try {
    const failed = resultByTitle(outcome, 'a failure').attempts[0]!;
    expect(failed.error?.message).toContain('failed on purpose');
    expect(failed.failure).toHaveProperty('screenshot');
    expect(failed.failure ?? {}).not.toHaveProperty('screen');
  } finally {
    project.cleanup();
  }
});
