import { QUICK, expect, openScenario, test } from './fixtures.ts';

test('home lists the scenarios and opens one', { tags: ['smoke', ...QUICK.tags] }, async ({ app, context, screen }) => {
  await openScenario(context, 'Login Form', async () => {
    await app.open();
    await expect(screen.getByTestId('Login Form')).toBeVisible();
    await expect(screen.getByTestId('Modal Flow')).toBeVisible();
  });
  await expect(screen.getByTestId('login-button')).toBeVisible();

  await screen.back();
  await expect(screen.getByTestId('Login Form')).toBeVisible();
});
