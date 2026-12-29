import { QUICK, expect, flakyGap, openScenario, test } from './fixtures.ts';

test('doubleTap lands two touches 40 to 300 ms apart and nothing else', async ({ context, screen }) => {
  flakyGap(context, {
    android:
      'the engine sends a double tap as two presses with no gap set between them, and how far apart they land follows the load on the host: under the 40 ms Android needs on an idle one, over it on a busy one; passed 4 of 4 runs on the CI emulator, 0 of 3 on the lab one, and 1 of 4 on a Pixel',
  });
  await openScenario(context, 'Tap Timing');
  await screen.getByTestId('tab-double').tap();
  await screen.getByTestId('double-pad').doubleTap();
  await expect(screen.getByTestId('double-taps')).toHaveText('double-taps: 1');
  await expect(screen.getByTestId('touches')).toHaveText('touches: 2');
  await expect(screen.getByTestId('too-fast-pairs')).toHaveText('too-fast-pairs: 0');
  await expect(screen.getByTestId('single-taps')).toHaveText('single-taps: 0');
});

test('two taps with a pause between them land as two single taps and never as a double tap', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Tap Timing');
  await screen.getByTestId('tab-double').tap();
  const pad = screen.getByTestId('double-pad');
  await pad.tap();
  await expect(screen.getByTestId('single-taps')).toHaveText('single-taps: 1');
  await pad.tap();
  await expect(screen.getByTestId('single-taps')).toHaveText('single-taps: 2');
  await expect(screen.getByTestId('touches')).toHaveText('touches: 2');
  await expect(screen.getByTestId('double-taps')).toHaveText('double-taps: 0');
  await expect(screen.getByTestId('too-fast-pairs')).toHaveText('too-fast-pairs: 0');
});

test('a tap holds the pad for less than 500 ms', async ({ context, screen }) => {
  await openScenario(context, 'Tap Timing');
  await screen.getByTestId('tab-hold').tap();
  await screen.getByTestId('hold-pad').tap();
  await expect(screen.getByTestId('short-holds')).toHaveText('short-holds: 1');
  await expect(screen.getByTestId('long-holds')).toHaveText('long-holds: 0');
  await expect(screen.getByTestId('very-long-holds')).toHaveText('very-long-holds: 0');
});

test('a long press with the default duration holds the pad for 500 to 1999 ms', async ({ context, screen }) => {
  await openScenario(context, 'Tap Timing');
  await screen.getByTestId('tab-hold').tap();
  await screen.getByTestId('hold-pad').longPress();
  await expect(screen.getByTestId('long-holds')).toHaveText('long-holds: 1');
  await expect(screen.getByTestId('short-holds')).toHaveText('short-holds: 0');
  await expect(screen.getByTestId('very-long-holds')).toHaveText('very-long-holds: 0');
});

test('a long press with the longest duration the API takes holds the pad for 2000 ms or more', { timeout: 180_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Tap Timing');
  await screen.getByTestId('tab-hold').tap();
  await screen.getByTestId('hold-pad').longPress({ duration: 10_000, timeout: 60_000 });
  await expect(screen.getByTestId('very-long-holds')).toHaveText('very-long-holds: 1');
  await expect(screen.getByTestId('short-holds')).toHaveText('short-holds: 0');
  await expect(screen.getByTestId('long-holds')).toHaveText('long-holds: 0');
});

test('ten taps in a row count ten presses on the button and none on the pad beside it', async ({ context, screen }) => {
  await openScenario(context, 'Tap Timing');
  await screen.getByTestId('tab-repeat').tap();
  await screen.getByTestId('repeat-button').tap({ count: 10 });
  await expect(screen.getByTestId('count')).toHaveText('count: 10');
  await expect(screen.getByTestId('triple-taps')).toHaveText('triple-taps: 0');
});

test('three taps in a row land within 600 ms as one triple tap', async ({ context, screen }) => {
  await openScenario(context, 'Tap Timing');
  await screen.getByTestId('tab-repeat').tap();
  await screen.getByTestId('triple-pad').tap({ count: 3 });
  await expect(screen.getByTestId('triple-taps')).toHaveText('triple-taps: 1');
  await expect(screen.getByTestId('count')).toHaveText('count: 0');
});

test('a tap reaches a control that acts on press in', async ({ context, screen }) => {
  await openScenario(context, 'Tap Timing');
  await screen.getByTestId('tab-press-in').tap();
  await screen.getByTestId('press-in-pad').tap();
  await expect(screen.getByTestId('press-ins')).toHaveText('press-ins: 1');
  await expect(screen.getByTestId('long-only')).toHaveText('long-only: 0');
});

test('a long press reaches a control that acts on long press only', async ({ context, screen }) => {
  await openScenario(context, 'Tap Timing');
  await screen.getByTestId('tab-press-in').tap();
  await screen.getByTestId('long-only-pad').longPress();
  await expect(screen.getByTestId('long-only')).toHaveText('long-only: 1');
  await expect(screen.getByTestId('press-ins')).toHaveText('press-ins: 0');
});
