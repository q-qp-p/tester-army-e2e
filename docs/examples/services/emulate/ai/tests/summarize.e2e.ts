import { expect } from 'e2e';
import { test } from './fixtures.ts';

test("summarizing an article shows the model's reply", async ({ app, screen }) => {
  await app.open('/');
  await screen.getByRole('textbox', { name: 'Article' }).fill('A long article about local testing.');
  await screen.getByRole('button', { name: 'Summarize' }).click();

  await expect(screen.getByText('A short summary of the article.')).toBeVisible();
});
