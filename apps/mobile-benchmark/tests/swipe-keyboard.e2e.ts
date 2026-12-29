import { QUICK, expect, openScenario, test } from './fixtures.ts';

test('swipe a results list while the keyboard is up', { ...QUICK, platforms: ['ios'] }, async ({ context, screen }) => {
  await openScenario(context, 'Debounced Search');
  await screen.getByTestId('search-input').fill('e');
  await expect(screen.getByTestId('result-Echo Environment')).toBeAttached();
  await expect(screen.getByTestId('result-Alpha Report')).toBeVisible();
  await expect.poll(() => screen.keyboard.isShown()).toBe(true);
  await screen.getByTestId('search-results').swipe({ direction: 'up' });
});
