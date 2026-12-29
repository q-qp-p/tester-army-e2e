import { QUICK, expect, openScenario, test } from './fixtures.ts';

const SLOW = { timeout: 15_000 };

test.describe('busy app', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Busy App');
  });

  test('three taps sent while the JavaScript thread is blocked for 3 seconds each count once', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-js').tap();
    await screen.getByTestId('block-js').tap();
    const quick = screen.getByTestId('quick-tap');
    await quick.tap();
    await quick.tap();
    await quick.tap();
    await expect(screen.getByTestId('quick-presses')).toHaveText('quick-presses: 3', SLOW);
    await expect(screen.getByTestId('block-status')).toHaveText('block-status: done 1');
  });

  test('Enter submits a field whose submit handler blocks the JavaScript thread for 2.5 seconds', async ({ screen }) => {
    await screen.getByTestId('tab-submit').tap();
    const input = screen.getByTestId('busy-input');
    await input.fill('order 7');
    await input.press('Enter');
    await expect(screen.getByTestId('submitted')).toHaveText('submitted: order 7', SLOW);
  });

  test('a status that takes 6 seconds to load is read once it arrives', async ({ screen }) => {
    await screen.getByTestId('tab-slow').tap();
    await screen.getByTestId('load').tap();
    await expect(screen.getByTestId('load-status')).toHaveText('load-status: loaded', SLOW);
  });

  test('a tap lands once during a burst of 200 state updates, and the burst completes', async ({ screen }) => {
    await screen.getByTestId('tab-burst').tap();
    await screen.getByTestId('start-burst').tap();
    await screen.getByTestId('burst-target').tap();
    await expect(screen.getByTestId('burst-target-presses')).toHaveText('burst-target-presses: 1');
    await expect(screen.getByTestId('burst-count')).toHaveText('burst-count: 200', SLOW);
  });
});
