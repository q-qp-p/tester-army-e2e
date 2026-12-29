import type { MobileContext } from '@e2e-dev/mobile';
import { QUICK, expect, openScenario, test } from './fixtures.ts';

const APP_ID = 'dev.e2e.benchmark';
const LINK = 'e2e-benchmark://app-lifecycle';

async function followLink(context: MobileContext, url: string, arrived: () => Promise<boolean>): Promise<void> {
  const { screen } = context;
  await screen.navigate(url);
  const prompt = screen.getByRole('button', 'Open');
  await expect
    .poll(async () => {
      if (await prompt.isVisible()) await prompt.tap();
      return arrived();
    }, { timeout: 10_000 })
    .toBe(true);
}

test('a relaunch restores the saved draft, forgets the in-memory note, and counts one more launch', async ({ app, context, screen }) => {
  await openScenario(context, 'App Lifecycle');
  await screen.getByTestId('clear-persisted').tap();
  await expect(screen.getByTestId('launch-count')).toHaveText('launch-count: 0');
  await expect(screen.getByTestId('draft-saved')).toHaveText('draft-saved:');

  await screen.getByTestId('draft-input').fill('Ship on Friday');
  await expect(screen.getByTestId('draft-saved')).toHaveText('draft-saved: Ship on Friday');
  await screen.getByTestId('memory-input').fill('scratch note');
  await expect(screen.getByTestId('memory-value')).toHaveText('memory-value: scratch note');

  await openScenario(context, 'App Lifecycle', async () => {
    await app.close();
    await app.open();
  });
  await expect(screen.getByTestId('draft-saved')).toHaveText('draft-saved: Ship on Friday');
  await expect(screen.getByTestId('draft-input')).toHaveValue('Ship on Friday');
  await expect(screen.getByTestId('memory-value')).toHaveText('memory-value:');
  await expect(screen.getByTestId('memory-input')).toHaveValue('');
  await expect(screen.getByTestId('launch-count')).toHaveText('launch-count: 1');
});

test('sending the app home and bringing it back keeps the in-memory note and counts one return to the foreground', QUICK, async ({ app, context, screen }) => {
  await openScenario(context, 'App Lifecycle');
  await expect(screen.getByTestId('foreground-count')).toHaveText('foreground-count: 0');
  await screen.getByTestId('memory-input').fill('still here');
  await expect(screen.getByTestId('memory-value')).toHaveText('memory-value: still here');

  await context.home();
  await app.open();
  expect((await context.foregroundApp()).bundleId).toBe(APP_ID);
  await expect(screen.getByTestId('memory-value')).toHaveText('memory-value: still here');
  await expect(screen.getByTestId('foreground-count')).toHaveText('foreground-count: 1');
  await expect(screen.getByTestId('app-state')).toHaveText('app-state: active');
});

test('a deep link to the open screen arrives as one url event without restarting the app', async ({ context, screen }) => {
  await openScenario(context, 'App Lifecycle');
  await expect(screen.getByTestId('link-events')).toHaveText('link-events: 0');
  await screen.getByTestId('memory-input').fill('before the link');

  await followLink(context, `${LINK}?ref=warm`, () => screen.getByText(/^last-link: .*ref=warm/).isVisible());
  await expect(screen.getByTestId('link-events')).toHaveText('link-events: 1');
  await expect(screen.getByTestId('last-link')).toContainText('ref=warm');
  await expect(screen.getByTestId('memory-value')).toHaveText('memory-value: before the link');
  await expect(screen.getByTestId('initial-link')).toHaveText('initial-link: none');
});

test('a deep link that starts the closed app lands on the screen and is reported as its initial link', async ({ app, context, screen }) => {
  await app.close();
  const initial = screen.getByTestId('initial-link');
  await followLink(context, `${LINK}?ref=cold`, () => initial.isVisible());
  await expect(initial).toContainText('ref=cold');
  expect((await context.foregroundApp()).bundleId).toBe(APP_ID);
});
