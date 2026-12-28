import { expect, it } from 'vitest';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { snapshot, TINY_PIXELS } from '../helpers/snapshot.ts';
import { startWith } from '../helpers/fake-engine.ts';

runAgentStepsOnFakeTime();

const ready = () =>
  defineEngine({ name: 'fake', version: '1', platform: 'custom', appIdentity: () => 'fake', start: startWith({ observe: async () => snapshot([{ ref: { id: 'n1', revision: '' }, role: 'text', name: 'Ready' }]) }) });

it("appends the agents entry's system to the exploring assertion's rules", async () => {
  const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Ready is shown' } }]);
  const { fixtures } = await attemptFixtures(ready(), { config: { agents: { default: { model, system: 'Plans are called tiers.' } } } });
  await fixtures.agent.assert('the screen says Ready', { explore: true });
  expect(loopCalls[0]!.system).toContain('You are judging exactly one assertion');
  expect(loopCalls[0]!.system).toContain('Plans are called tiers.');
});

it('drops an inconclusive code an act verdict sends, so the act fails with its own code', async () => {
  const model = installFakeLoopModel(() => [
    { toolName: 'complete_step', input: { status: 'failed', summary: 'no Save button', errorCode: 'ASSERTION_INCONCLUSIVE' } },
  ]);
  const { fixtures } = await attemptFixtures(ready(), { config: { agents: { default: { model } } } });
  await expect(fixtures.agent.act('save the form')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  expect(loopCalls).toHaveLength(1);
});

it('refuses fallback pixels when a built-in exploring assertion requests semantic evidence', async () => {
  const model = installFakeLoopModel(() => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'must not see pixels' } }]);
  const pixelsOnly = defineEngine({ name: 'pixels-only', version: '1', platform: 'custom', appIdentity: () => 'pixels-only', start: startWith({ observe: async () => snapshot([{ ref: { id: 'root', revision: '' } }], { treeUnavailable: true, pixels: TINY_PIXELS }) }) });
  const { fixtures } = await attemptFixtures(pixelsOnly, { config: { agents: { default: { model } } } });
  await expect(fixtures.agent.assert('inspect the screen', { explore: true, screenshot: false })).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  expect(loopCalls).toHaveLength(0);
});

it.each([
  { look: 'opening', code: 'POLICY_DENIED', modelCalls: 0 },
  { look: 'later', code: 'ASSERTION_INCONCLUSIVE', modelCalls: 2 },
])("handles a vision: 'only' exploring assertion whose $look look has no pixels", async ({ look, code, modelCalls }) => {
  let pixels = look === 'later';
  const screen = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    appIdentity: () => 'fake',
    start: startWith({ observe: async (options) =>
      snapshot(
        [{ ref: { id: 'n1', revision: '' }, role: 'text', name: 'Ready' }],
        options?.pixels === true && pixels
          ? { pixels: TINY_PIXELS }
          : {},
      ) }),
  });
  const model = installFakeLoopModel(({ turn }) => {
    if (turn === 1) {
      pixels = false;
      return [{ toolName: 'observe', input: {} }];
    }
    return [{ toolName: 'complete_step', input: { status: 'failed', summary: 'no pixels to judge', errorCode: 'ASSERTION_INCONCLUSIVE' } }];
  });
  const { fixtures } = await attemptFixtures(screen, { config: { agents: { default: { model } } } });
  await expect(fixtures.agent.assert('the screen says Ready', { explore: true, vision: 'only' })).rejects.toMatchObject({ code });
  expect(loopCalls).toHaveLength(modelCalls);
  const laterResult = loopCalls[1]?.lastToolResult;
  const missingPixels = expect.stringContaining("vision: 'only' requires available pixel evidence");
  expect(laterResult).toEqual(look === 'later' ? missingPixels : undefined);
  expect(laterResult ?? '').not.toContain('Ready');
});
