import { randomUUID } from 'node:crypto';
import { expect, test } from 'e2e';
import { AgentMailClient } from 'agentmail';

const agentmail = new AgentMailClient();

async function createInbox() {
  const inbox = await agentmail.inboxes.create({ clientId: randomUUID() });

  return {
    ...inbox,
    [Symbol.asyncDispose]: () => agentmail.inboxes.delete(inbox.inboxId),
  };
}

test('signing up sends a welcome email', async ({ app, screen }) => {
  await using inbox = await createInbox();

  await app.open('/');
  await screen.getByRole('textbox', { name: 'Email' }).fill(inbox.email);
  await screen.getByRole('button', { name: 'Sign up' }).click();

  let id = '';

  await expect(async () => {
    const { messages } = await agentmail.inboxes.messages.list(inbox.inboxId);

    expect(messages).toHaveLength(1);
    id = messages[0]?.messageId ?? '';
  }).toPass({ timeout: 60_000 });

  const email = await agentmail.inboxes.messages.get(inbox.inboxId, id);

  expect(email.subject).toMatch(/welcome/i);
  expect(email.html).toContain('Confirm your email');
});
