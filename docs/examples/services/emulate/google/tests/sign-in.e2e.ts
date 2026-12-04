import { expect } from 'e2e';
import { test } from './fixtures.ts';

test('signing in with Google shows the account name', async ({ app, screen }) => {
  await app.open('/');
  await screen.getByRole('link', { name: 'Sign in with Google' }).click();
  await screen.getByRole('button', { name: /ada@example\.com/ }).click();

  await expect(screen.getByRole('heading', { name: 'Signed in as Ada Lovelace' })).toBeVisible();
});
