import { expect } from 'e2e';
import { test } from './fixtures.ts';

test('verifying a phone number checks the code Twilio sent', async ({ app, screen, services }) => {
  const phone = '+15550002222';

  await app.open('/');
  await screen.getByRole('textbox', { name: 'Phone number' }).fill(phone);
  await screen.getByRole('button', { name: 'Send code' }).click();
  await expect(screen.getByRole('textbox', { name: 'Code' })).toBeVisible();

  const { url, accountSid, authToken } = services.twilio;
  const response = await fetch(`${url}/_twilio/simulate/verification-code?To=${encodeURIComponent(phone)}`, {
    headers: { authorization: `Basic ${btoa(`${accountSid}:${authToken}`)}` },
  });
  const { code } = await response.json();

  await screen.getByRole('textbox', { name: 'Code' }).fill(code);
  await screen.getByRole('button', { name: 'Verify' }).click();
  await expect(screen.getByRole('heading', { name: 'Phone verified' })).toBeVisible();
});
