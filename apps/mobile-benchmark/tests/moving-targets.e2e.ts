import { attempt, expect, flakyGap, knownGap, openScenario, QUICK, test } from './fixtures.ts';

const REFUSAL = { timeout: 5_000 };
const HOLD_MS = 2_000;

test.describe('moving targets', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Moving Targets');
  });

  test('a tap on a row presses that row while a late banner pushes the list down one row', async ({ context, screen }) => {
    flakyGap(context, {
      iosDevice: 'some runs send the tap to where the row was read, after the banner moved it',
    });
    await screen.getByTestId('tab-shift').tap();
    await screen.getByTestId('restart-shift').tap();
    await screen.getByTestId('shift-row-3').tap();
    await expect(screen.getByTestId('row-pressed')).toHaveText('row-pressed: shift-row-3');
  });

  test('a tap on a button that another button replaces in place presses the first one or is refused, never the replacement', async ({ context, screen }) => {
    await screen.getByTestId('tab-swap').tap();
    await screen.getByTestId('prepare-swap').tap();
    const outcome = await attempt(screen.getByTestId('archive').tap(REFUSAL));
    await screen.getByTestId('delete').tap();
    knownGap(context, {
      iosDevice: 'the tap goes to where the button was read, after another one replaced it',
    });
    await expect(screen.getByTestId('delete-presses')).toHaveText('delete-presses: 1');
    await expect(screen.getByTestId('archive-presses')).toHaveText(outcome === 'done' ? 'archive-presses: 1' : 'archive-presses: 0');
  });

  test('one tap on a wizard button advances exactly one step, and the button the next step mounts in its place stays unpressed', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-advance').tap();
    await screen.getByTestId('next-step').tap();
    const step = screen.getByTestId('step');
    const presses = screen.getByTestId('advance-presses');
    await expect(step).toHaveText('step: 2');
    await expect(presses).toHaveText('advance-presses: 1');
    const since = Date.now();
    await expect
      .poll(
        async () => ({
          step: await step.textContent(),
          presses: await presses.textContent(),
          held: Date.now() - since >= HOLD_MS,
        }),
        { timeout: 15_000, intervals: [200] },
      )
      .toEqual({ step: 'step: 2', presses: 'advance-presses: 1', held: true });
  });

  test('a tap on a button that mounts disabled waits until it is ready and presses it once', async ({ screen }) => {
    await screen.getByTestId('tab-late-handler').tap();
    await screen.getByTestId('show-late').tap();
    await screen.getByTestId('late-button').tap();
    await expect(screen.getByTestId('late-presses')).toHaveText('late-presses: 1');
    await expect(screen.getByTestId('early-presses')).toHaveText('early-presses: 0');
  });
});
