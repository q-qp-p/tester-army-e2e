import { credentials } from 'e2e';
import type { Credential } from 'e2e';
import { QUICK, expect, openScenario, test } from './fixtures.ts';

test.describe('login form', QUICK, () => {
  let account: Credential;

  test.beforeEach(async ({ context }) => {
    account = credentials.user('benchmark');
    await openScenario(context, 'Login Form');
  });

  test('rejects a malformed email', async ({ screen }) => {
    await screen.getByTestId('email-input').fill('not-an-email');
    await screen.getByTestId('password-input').fill(account.password);
    await screen.getByTestId('password-input').press('Enter');
    await screen.getByTestId('login-button').tap();
    await expect(screen.getByTestId('error-message')).toHaveText('Enter a valid email address');
  });

  test('rejects an unknown account', async ({ screen }) => {
    await screen.getByTestId('email-input').fill('someone@example.com');
    await screen.getByTestId('password-input').fill(account.password);
    await screen.getByTestId('password-input').press('Enter');
    await screen.getByTestId('login-button').tap();
    await expect(screen.getByTestId('error-message')).toHaveText('Invalid credentials');
  });

  test('signs in and logs out', async ({ screen }) => {
    await screen.getByTestId('email-input').fill(account.username);
    await screen.getByTestId('password-input').fill(account.password);
    await screen.getByTestId('password-input').press('Enter');
    await screen.getByTestId('login-button').tap();
    const notNow = screen.getByRole('button', 'Not Now');
    const offered = await notNow.waitFor({ timeout: 5_000 }).then(
      () => true,
      () => false,
    );
    if (offered) await notNow.tap();
    await expect(screen.getByTestId('success-message')).toHaveText('Logged in successfully');

    await screen.getByTestId('logout-button').tap();
    await expect(screen.getByTestId('login-button')).toBeVisible();
  });
});
