import { randomUUID } from 'node:crypto';
import { expect, test } from 'e2e';
import { Resend } from 'resend';

const resend = new Resend(process.env.RESEND_API_KEY);

test('a welcome email reaches a delivered test address', async ({ app, screen }) => {
  const address = `delivered+${randomUUID()}@resend.dev`;

  await app.open('/');
  await screen.getByRole('textbox', { name: 'Email' }).fill(address);
  await screen.getByRole('button', { name: 'Sign up' }).click();
  await expect(screen.getByRole('heading', { name: 'Check your inbox' })).toBeVisible();

  let id = '';

  await expect(async () => {
    const { data, error } = await resend.emails.list({ limit: 100 });

    expect(error).toBeNull();

    const sent = data?.data.filter((email) => email.to.includes(address)) ?? [];

    expect(sent).toHaveLength(1);
    expect(sent[0]?.last_event).toBe('delivered');
    id = sent[0]?.id ?? '';
  }).toPass({ timeout: 60_000 });

  const { data: email, error } = await resend.emails.get(id);

  expect(error).toBeNull();
  expect(email?.to).toEqual([address]);
  expect(email?.subject).toBe('Welcome to Acme');
  expect(email?.html).toContain('Confirm your email');
});

test('a welcome email to a bounced test address bounces', async ({ app, screen }) => {
  const address = `bounced+${randomUUID()}@resend.dev`;

  await app.open('/');
  await screen.getByRole('textbox', { name: 'Email' }).fill(address);
  await screen.getByRole('button', { name: 'Sign up' }).click();
  await expect(screen.getByRole('heading', { name: 'Check your inbox' })).toBeVisible();

  await expect
    .poll(
      async () => {
        const { data, error } = await resend.emails.list({ limit: 100 });

        expect(error).toBeNull();

        return data?.data.find((email) => email.to.includes(address))?.last_event;
      },
      { timeout: 60_000 },
    )
    .toBe('bounced');
});

test('a welcome email arrives at the receiving domain', async ({ app, screen }) => {
  test.skip(
    process.env.RESEND_RECEIVING_DOMAIN === undefined || process.env.RESEND_FROM === undefined,
    'Set RESEND_RECEIVING_DOMAIN and a verified RESEND_FROM to send real email.',
  );

  const address = `${randomUUID()}@${process.env.RESEND_RECEIVING_DOMAIN}`;

  await app.open('/');
  await screen.getByRole('textbox', { name: 'Email' }).fill(address);
  await screen.getByRole('button', { name: 'Sign up' }).click();
  await expect(screen.getByRole('heading', { name: 'Check your inbox' })).toBeVisible();

  let id = '';

  await expect(async () => {
    const { data, error } = await resend.emails.receiving.list({ to: [address] });

    expect(error).toBeNull();
    expect(data?.data).toHaveLength(1);
    id = data?.data[0]?.id ?? '';
  }).toPass({ timeout: 90_000 });

  const { data: email, error } = await resend.emails.receiving.get(id);

  expect(error).toBeNull();
  expect(email?.subject).toBe('Welcome to Acme');
  expect(email?.html).toContain('Confirm your email');
});
