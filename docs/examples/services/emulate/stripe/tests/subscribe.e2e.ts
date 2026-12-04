import { randomUUID } from 'node:crypto';
import { expect } from 'e2e';
import { test } from './fixtures.ts';

test('subscribing creates a Stripe customer', async ({ app, screen, services }) => {
  const email = `ada+${randomUUID()}@example.com`;

  await app.open('/');
  await screen.getByRole('textbox', { name: 'Email' }).fill(email);
  await screen.getByRole('button', { name: 'Subscribe' }).click();
  await expect(screen.getByRole('heading', { name: 'You are subscribed' })).toBeVisible();

  const response = await fetch(`${services.stripe.url}/v1/customers?email=${encodeURIComponent(email)}`, {
    headers: { authorization: 'Bearer sk_test_123' },
  });
  const { data } = await response.json();

  expect(data).toEqual([expect.objectContaining({ email })]);
});
