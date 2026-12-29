import { QUICK, expect, flakyGap, knownGap, openScenario, test } from './fixtures.ts';

test('taps after scrolls in a list with sticky section headers reach the rows and never a header', { timeout: 300_000 }, async ({ context, screen }) => {
  await openScenario(context, 'List Edges');
  await screen.getByTestId('tab-sections').tap();
  const list = screen.getByTestId('section-list');
  const pressed = screen.getByTestId('item-pressed');
  const headerPresses = screen.getByTestId('header-presses');

  const lower = screen.getByTestId('item-E3');
  await list.scrollUntilVisible(lower, { direction: 'down', timeout: 120_000 });
  await lower.tap();
  await expect(pressed).toHaveText('item-pressed: item-E3');
  await expect(headerPresses).toHaveText('header-presses: 0');

  const upper = screen.getByTestId('item-C1');
  await list.scrollUntilVisible(upper, { direction: 'up', timeout: 120_000 });
  await upper.tap();
  await expect(pressed).toHaveText('item-pressed: item-C1');
  await expect(headerPresses).toHaveText('header-presses: 0');
});

test('a tap on a row action that the list edge cuts off reaches the action and not the button below the list', async ({ context, screen }) => {
  await openScenario(context, 'List Edges');
  await screen.getByTestId('tab-sliver').tap();
  await expect(screen.getByTestId('sliver-row-5')).toBeVisible();
  const action = screen.getByTestId('sliver-action-6');
  await screen.getByTestId('sliver-list').scrollUntilVisible(action, { direction: 'down' });
  await action.tap();
  await expect(screen.getByTestId('action-pressed')).toHaveText('action-pressed: sliver-action-6');
  await expect(screen.getByTestId('footer-presses')).toHaveText('footer-presses: 0');
});

test('taps at both ends of a list under an opaque bottom bar reach the rows and never the bar', { timeout: 300_000 }, async ({ context, screen }) => {
  flakyGap(context, {
    androidEmulator: 'on a slow emulator the tap on the last row, sent right after the scroll that found it, pressed nothing or the bar; passed 0 of 4 runs on the CI emulator and 2 of 2 on the lab one',
  });
  await openScenario(context, 'List Edges');
  await screen.getByTestId('tab-bar').tap();
  const list = screen.getByTestId('covered-list');
  const pressed = screen.getByTestId('row-pressed');
  const barPresses = screen.getByTestId('bar-presses');

  const last = screen.getByTestId('covered-row-30');
  knownGap(context, {
    ios: 'a swipe on the list starts on the bar that covers its lower part, so the list never moves',
  });
  await list.scrollUntilVisible(last, { direction: 'down', timeout: 120_000 });
  knownGap(context, {
    androidDevice: 'the scroll stops with the last row still under the bar, and the tap on that row lands on the bar and is reported as done',
  });
  await last.tap();
  await expect(pressed).toHaveText('row-pressed: covered-row-30');
  await expect(barPresses).toHaveText('bar-presses: 0');

  const first = screen.getByTestId('covered-row-1');
  await list.scrollUntilVisible(first, { direction: 'up', timeout: 120_000 });
  await first.tap();
  await expect(pressed).toHaveText('row-pressed: covered-row-1');
  await expect(barPresses).toHaveText('bar-presses: 0');
});

test('a tap on a row that shows 12 dp at the bottom edge of its list reaches that row', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'List Edges');
  await screen.getByTestId('tab-peek').tap();
  await expect(screen.getByTestId('peek-row-3')).toBeVisible();
  await screen.getByTestId('peek-row-4').tap();
  await expect(screen.getByTestId('peek-row-pressed')).toHaveText('peek-row-pressed: peek-row-4');
  await expect(screen.getByTestId('peek-card-pressed')).toHaveText('peek-card-pressed: none');
  await expect(screen.getByTestId('missed-taps')).toHaveText('missed-taps: 0');
});

test('a tap on a card that shows 12 dp at the right edge of its list reaches that card', async ({ context, screen }) => {
  await openScenario(context, 'List Edges');
  await screen.getByTestId('tab-peek').tap();
  await expect(screen.getByTestId('peek-card-2')).toBeVisible();
  await screen.getByTestId('peek-card-3').tap();
  await expect(screen.getByTestId('peek-card-pressed')).toHaveText('peek-card-pressed: peek-card-3');
  await expect(screen.getByTestId('peek-row-pressed')).toHaveText('peek-row-pressed: none');
  await expect(screen.getByTestId('missed-taps')).toHaveText('missed-taps: 0');
});

test('every row is visible in a page that scrolls by only 20 dp', async ({ context, screen }) => {
  await openScenario(context, 'List Edges');
  await screen.getByTestId('tab-one-page').tap();
  for (const row of [1, 2, 3, 4, 5]) {
    await expect(screen.getByTestId(`one-page-row-${row}`)).toBeVisible();
  }
  await expect(screen.getByTestId('one-page-pressed')).toHaveText('one-page-pressed: no');
});

test('a tap on the bottom button of a page that scrolls by only 20 dp reaches the button', async ({ context, screen }) => {
  await openScenario(context, 'List Edges');
  await screen.getByTestId('tab-one-page').tap();
  await screen.getByTestId('one-page-bottom').tap();
  await expect(screen.getByTestId('one-page-pressed')).toHaveText('one-page-pressed: yes');
});
