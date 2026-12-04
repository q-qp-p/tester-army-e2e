import { randomUUID } from 'node:crypto';
import { expect } from 'e2e';
import { test } from './fixtures.ts';

test('reporting a bug opens a GitHub issue', async ({ app, screen, services }) => {
  const title = `Checkout fails ${randomUUID()}`;

  await app.open('/');
  await screen.getByRole('textbox', { name: 'Title' }).fill(title);
  await screen.getByRole('button', { name: 'Report bug' }).click();
  await expect(screen.getByRole('heading', { name: 'Thanks for the report' })).toBeVisible();

  const response = await fetch(`${services.github.url}/repos/octocat/hello-world/issues`, {
    headers: { authorization: `Bearer ${services.github.token}` },
  });

  const issues = await response.json();

  expect(issues.map((issue: { title: string }) => issue.title)).toContain(title);
});
