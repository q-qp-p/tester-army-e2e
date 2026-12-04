import { randomUUID } from 'node:crypto';
import { expect } from 'e2e';
import { test } from './fixtures.ts';

test('sending feedback posts it to #feedback', async ({ app, screen, services }) => {
  const feedback = `The new search is great ${randomUUID()}`;

  await app.open('/');
  await screen.getByRole('textbox', { name: 'Feedback' }).fill(feedback);
  await screen.getByRole('button', { name: 'Send' }).click();
  await expect(screen.getByRole('heading', { name: 'Thanks for your feedback' })).toBeVisible();

  const slack = async (method: string, body: object = {}) => {
    const response = await fetch(`${services.slack.url}/api/${method}`, {
      method: 'POST',
      headers: { authorization: 'Bearer xoxb-test', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    return response.json();
  };

  const { channels } = await slack('conversations.list');
  const channel = channels.find((entry: { name: string }) => entry.name === 'feedback');
  const { messages } = await slack('conversations.history', { channel: channel.id });

  expect(messages.map((message: { text: string }) => message.text)).toContain(feedback);
});
