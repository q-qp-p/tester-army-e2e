import type { MobileScreen } from '@e2e-dev/mobile';
import { attempt, expect, knownGap, openScenario, QUICK, test } from './fixtures.ts';

const HIDDEN = [
  ['box-outside', 'a box wholly outside its clipping frame is hidden'],
  ['box-none', 'a box with display none is hidden'],
  ['box-offscreen', 'a box translated off the screen is hidden'],
] as const;

const CUT = [
  ['box-three-quarters', 'three quarters'],
  ['box-half', 'half'],
  ['box-quarter', 'a quarter'],
] as const;

const BELOW_THE_FRAME = { x: 40, y: 290 };

async function expectOneMiss(screen: MobileScreen): Promise<void> {
  await screen.getByTestId('miss-pad').tap({ position: BELOW_THE_FRAME });
  await expect(screen.getByTestId('missed-taps')).toHaveText('missed-taps: 1');
}

test('a box wholly inside the clipping frame is visible and a tap reaches it', async ({ context, screen }) => {
  await openScenario(context, 'Visibility Edges');
  const box = screen.getByTestId('box-full');
  await expect(box).toBeVisible();
  await box.tap();
  await expect(screen.getByTestId('pressed')).toHaveText('pressed: box-full');
  await expect(screen.getByTestId('missed-taps')).toHaveText('missed-taps: 0');
  await expect(screen.getByTestId('cover-presses')).toHaveText('cover-presses: 0');
});

for (const [id, title] of HIDDEN) {
  test(title, async ({ context, screen }) => {
    await openScenario(context, 'Visibility Edges');
    await expect(screen.getByTestId('box-full')).toBeVisible();
    if (id === 'box-outside') knownGap(context, { ios: 'iOS reports a box its parent clips away as on screen' });
    await expect(screen.getByTestId(id)).toBeHidden();
  });
}

for (const [id, share] of CUT) {
  test(`a tap on a box that shows ${share} of itself above the frame's bottom edge reaches that box or is refused, and touches nothing else`, async ({ context, screen }) => {
    await openScenario(context, 'Visibility Edges');
    await expect(screen.getByTestId('box-full')).toBeVisible();
    const tap = await attempt(screen.getByTestId(id).tap());
    await expectOneMiss(screen);
    await expect(screen.getByTestId('pressed')).toHaveText(tap === 'done' ? `pressed: ${id}` : 'pressed: none');
    await expect(screen.getByTestId('cover-presses')).toHaveText('cover-presses: 0');
  });
}

test('a tap on a box wholly under an opaque sibling is refused and does not press the sibling', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Visibility Edges');
  await expect(screen.getByTestId('cover')).toBeVisible();
  expect(await attempt(screen.getByTestId('box-covered').tap({ timeout: 5_000 }))).toBe('refused');
  await expectOneMiss(screen);
  await expect(screen.getByTestId('cover-presses')).toHaveText('cover-presses: 0');
  await expect(screen.getByTestId('pressed')).toHaveText('pressed: none');
});
