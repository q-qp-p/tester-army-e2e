import { QUICK, expect, openScenario, test } from './fixtures.ts';

test.describe('never settles', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Never Settles');
  });

  test('a tap lands once on a screen that never stops animating', { ...QUICK, timeout: 60_000 }, async ({ screen }) => {
    await screen.getByTestId('settle-target').tap();
    await expect(screen.getByTestId('target-presses')).toHaveText('target-presses: 1');
  });

  test('a fill reaches a field on a screen that never stops animating', { timeout: 60_000 }, async ({ screen }) => {
    await screen.getByTestId('settle-input').fill('still moving');
    await expect(screen.getByTestId('settle-echo')).toHaveText('settle-echo: still moving');
  });

  test('a tap on a row whose text changes every 250 ms presses that row', { timeout: 60_000 }, async ({ screen }) => {
    await screen.getByTestId('churn-row-4').tap();
    await expect(screen.getByTestId('row-pressed')).toHaveText('row-pressed: churn-row-4');
  });

  test('a text that changes every 100 ms reads as visible', { timeout: 60_000 }, async ({ screen }) => {
    await expect(screen.getByTestId('ticker')).toBeVisible();
  });
});
