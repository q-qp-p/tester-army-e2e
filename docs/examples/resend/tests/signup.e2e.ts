import { randomUUID } from 'node:crypto';
import { expect, test } from 'e2e';
import { Resend } from 'resend';

const resend = new Resend(process.env.RESEND_API_KEY);

test('signing up sends a welcome email', async ({ app, screen }) => {
  const address = `delivered+${randomUUID()}@resend.dev`;

  await app.open('/');
  await screen.getByRole('textbox', { name: 'Email' }).fill(address);
  await screen.getByRole('button', { name: 'Sign up' }).click();

  let id = '';

  await expect(async () => {
    const { data, error } = await resend.emails.list({ limit: 100 });

    expect(error).toBeNull();

    const sent = data?.data.find((email) => email.to.includes(address));

    expect(sent?.last_event).toBe('delivered');
    id = sent?.id ?? '';
  }).toPass();

  const { data: email, error } = await resend.emails.get(id);

  expect(error).toBeNull();
  expect(email?.subject).toMatch(/welcome/i);
  expect(email?.html).toContain('Confirm your email');
});
