import { QUICK, expect, openScenario, test } from './fixtures.ts';

test('scrollUntilVisible delivers each tap after long scrolls in both directions', { ...QUICK, platforms: ['ios'], timeout: 300_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Tap After Scroll');
  const list = screen.getByTestId('scroll-tap-list');
  const pressed = screen.getByTestId('scroll-tap-last-pressed');
  const pressCount = screen.getByTestId('scroll-tap-press-count');
  const counterBox = await pressCount.boundingBox();
  const listBox = await list.boundingBox();
  if (counterBox === null || listBox === null) throw new Error('The press feedback and list must be visible');
  expect(counterBox.y + counterBox.height).toBeLessThanOrEqual(listBox.y);
  await expect(pressCount).toHaveText('Presses: 0');
  const targets = [40, 5, 45, 10, 50, 15, 55, 20, 60, 25];
  let previous = 0;
  for (const row of targets) {
    const target = screen.getByTestId(`row-${row}`);
    await list.scrollUntilVisible(target, { direction: row > previous ? 'down' : 'up' });
    await target.tap();
    await expect(pressed).toHaveText(`Pressed: row-${row}`);
    previous = row;
  }
  await expect(pressCount).toHaveText(`Presses: ${targets.length}`);
});
