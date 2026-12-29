import { QUICK, expect, openScenario, test } from './fixtures.ts';

test('screen.scrollTo reaches the last row of the list and comes back to the first', { ...QUICK, timeout: 180_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Huge Virtualized List');
  await expect(screen.getByTestId('row-1')).toBeVisible();
  await expect(screen.getByTestId('row-600')).toBeHidden();

  await screen.scrollTo('bottom', { timeout: 90_000 });
  await expect(screen.getByTestId('row-600')).toBeInViewport();
  await expect(screen.getByTestId('row-1')).toBeHidden();

  await screen.scrollTo('top', { timeout: 90_000 });
  await expect(screen.getByTestId('row-1')).toBeInViewport();
  await expect(screen.getByText(/^All 600 rows are loaded/)).toBeVisible();
});

test('locator.scrollTo scrolls the list it names', { ...QUICK, timeout: 180_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Huge Virtualized List');
  const list = screen.getByTestId('huge-list');
  await list.scrollTo('bottom', { timeout: 90_000 });
  await expect(screen.getByTestId('row-600')).toBeInViewport();
  await list.scrollTo('bottom', { timeout: 30_000 });
  await expect(screen.getByTestId('row-600')).toBeInViewport();
});
