import { QUICK, expect, openScenario, test } from './fixtures.ts';

test('a tap right after a push reaches the pushed step, whose button sits where the old one was', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Stack Transitions');
  await screen.getByTestId('stack-continue').tap();
  await screen.getByTestId('stack-continue').last().tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Step two complete');
});

test('a tap right after a push without a header reaches the pushed step, whose bounds match the old one', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Stack Transitions');
  await screen.getByTestId('tab-plain').tap();
  await screen.getByTestId('plain-continue').tap();
  await screen.getByTestId('plain-continue').last().tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Step two complete');
});
