import type { Locator } from 'e2e';
import type { MobileScreen } from '@e2e-dev/mobile';
import { attempt, expect, expectChanging, expectMoving, knownGap, openScenario, outcome, QUICK, test } from './fixtures.ts';

const REFUSAL = { timeout: 5_000 };

async function openCase(screen: MobileScreen, name: string): Promise<void> {
  await screen.getByTestId('open-native').tap();
  await screen.getByTestId(`case-${name}`).tap();
}

async function boxOf(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (box === null) throw new Error('the element has no box');
  return box;
}

async function shownRows(screen: MobileScreen): Promise<number[]> {
  const titles = await screen.getByText(/^Row \d+$/).allTextContents();
  return titles.map((title) => Number(title.slice('Row '.length)));
}

async function rowsAtRest(screen: MobileScreen): Promise<number[]> {
  let rows = await shownRows(screen);
  await expect
    .poll(async () => {
      const before = rows.join();
      rows = await shownRows(screen);
      return rows.join() === before;
    })
    .toBe(true);
  return rows;
}

test.describe('native compose', { platforms: ['android'] }, () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Native Compose');
  });

  test('a form saved in the Compose activity comes back to React Native when Done closes it', QUICK, async ({ screen }) => {
    await openCase(screen, 'form');
    await screen.getByTestId('name-field').fill('Ada Lovelace');
    await screen.getByTestId('password-field').fill('hunter22');
    await screen.keyboard.press('Enter');
    await screen.getByTestId('save-button').tap();
    await expect(screen.getByTestId('saves')).toHaveText('saves: 1');
    await screen.getByTestId('native-done').tap();
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: done');
    await expect(screen.getByTestId('native-status')).toHaveText('native-status: closed');
    await expect(screen.getByTestId('native-opens')).toHaveText('native-opens: 1');
    await expect(screen.getByTestId('value-name')).toHaveText('name: Ada Lovelace');
    await expect(screen.getByTestId('value-password-length')).toHaveText('password-length: 8');
    await expect(screen.getByTestId('value-plan')).toHaveText('plan: Free');
  });

  test('the keyboard that covers the Save button of the Compose form is dismissed, and the button under it takes a tap', async ({ context, screen }) => {
    await openCase(screen, 'form');
    await screen.getByTestId('name-field').fill('Ada');
    knownGap(context, { androidDevice: 'keyboard.dismiss fails with UNSUPPORTED_CAPABILITY: the keyboard stayed up after the drag it tried' });
    expect(await outcome(screen.keyboard.dismiss())).toBe('done');
    await expect.poll(() => screen.keyboard.isShown()).toBe(false);
    await screen.getByTestId('save-button').tap();
    await expect(screen.getByTestId('saves')).toHaveText('saves: 1');
  });

  test('the close icon of the Compose activity reports cancel and no values', async ({ screen }) => {
    await screen.getByTestId('open-native').tap();
    await screen.getByTestId('native-cancel').tap();
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: cancel');
    await expect(screen.getByTestId('native-status')).toHaveText('native-status: closed');
    await expect(screen.getByTestId('value-name')).toBeHidden();
  });

  test('system back leaves a Compose case for the case list, and from the list closes the activity as back', async ({ screen }) => {
    await openCase(screen, 'form');
    await expect(screen.getByTestId('name-field')).toBeVisible();
    await screen.back();
    await expect(screen.getByTestId('case-form')).toBeVisible();
    await expect(screen.getByTestId('name-field')).toBeHidden();
    await screen.back();
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: back');
    await expect(screen.getByTestId('native-opens')).toHaveText('native-opens: 1');
  });

  test('a toggleable row that merges a checkbox with its text, a radio row, and a switch each read their state and flip on a tap', async ({ screen }) => {
    await openCase(screen, 'form');
    const terms = screen.getByTestId('terms-row');
    await expect(terms).toHaveRole('checkbox');
    await expect(terms).not.toBeChecked();
    await terms.check();
    await expect(terms).toBeChecked();
    await expect(screen.getByTestId('terms')).toHaveText('terms: yes');

    const pro = screen.getByTestId('plan-pro');
    await expect(pro).toHaveRole('radio');
    await expect(screen.getByTestId('plan-free')).toBeChecked();
    await pro.tap();
    await expect(pro).toBeChecked();
    await expect(screen.getByTestId('plan-free')).not.toBeChecked();
    await expect(screen.getByTestId('plan')).toHaveText('plan: Pro');

    const notifications = screen.getByTestId('notifications-switch');
    await expect(notifications).not.toBeChecked();
    await notifications.tap();
    await expect(notifications).toBeChecked();
    await expect(screen.getByTestId('notifications')).toHaveText('notifications: on');
  });

  test('an item of an exposed dropdown menu, which opens in its own popup window, is picked and lands in the field', async ({ screen }) => {
    await openCase(screen, 'form');
    const field = screen.getByTestId('country-field');
    await expect(field).toHaveValue('Poland');
    await field.tap();
    await screen.getByText('Germany').tap();
    await expect(screen.getByTestId('country')).toHaveText('country: Germany');
    await expect(field).toHaveValue('Germany');
    await expect(screen.getByText('France')).toBeHidden();
  });

  test('taps along a slider with ten steps set the step under each tap', async ({ screen }) => {
    await openCase(screen, 'form');
    const slider = screen.getByTestId('volume-slider');
    await expect(slider).toHaveRole('slider');
    const track = await boxOf(slider);
    await slider.tap({ position: { x: track.width * 0.5, y: track.height / 2 } });
    await expect(screen.getByTestId('volume')).toHaveText('volume: 50');
    await slider.tap({ position: { x: track.width * 0.82, y: track.height / 2 } });
    await expect(screen.getByTestId('volume')).toHaveText('volume: 80');
  });

  test('a day picked in a Material 3 date picker dialog and a time picked on a time picker dial are reported once OK closes each', async ({ screen }) => {
    await openCase(screen, 'dialogs');
    await screen.getByTestId('open-date').tap();
    await screen.getByText(/^Tuesday, (?:January 20,|20 January) 2026$/).tap();
    await screen.getByText('OK').tap();
    await expect(screen.getByTestId('date')).toHaveText('date: 2026-01-20');

    await screen.getByTestId('open-time').tap();
    await screen.getByLabel('14 hours').tap();
    await screen.getByLabel('45 minutes').tap();
    await screen.getByText('OK').tap();
    await expect(screen.getByTestId('time')).toHaveText('time: 14:45');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('an alert dialog button, an app bar overflow menu item, and a snackbar action are each pressed in their own surface', async ({ screen }) => {
    await openCase(screen, 'dialogs');
    await screen.getByTestId('open-alert').tap();
    await expect(screen.getByText('Discard draft?')).toBeVisible();
    await screen.getByText('Discard').tap();
    await expect(screen.getByTestId('alert-result')).toHaveText('alert-result: discard');

    await screen.getByLabel('More options').tap();
    await screen.getByText('Settings').tap();
    await expect(screen.getByTestId('menu-result')).toHaveText('menu-result: settings');

    await screen.getByTestId('show-snackbar').tap();
    await expect(screen.getByText('Message archived')).toBeVisible();
    await screen.getByText('Undo').tap();
    await expect(screen.getByTestId('snackbar-result')).toHaveText('snackbar-result: undo');
    await expect(screen.getByText('Message archived')).toBeHidden();
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('a button behind an open modal bottom sheet refuses a tap, an option far down the sheet is picked, and back dismisses the sheet before the button takes a tap', async ({ screen }) => {
    await openCase(screen, 'dialogs');
    await screen.getByTestId('open-sheet').tap();
    await expect(screen.getByText('Option 1')).toBeVisible();
    const behind = await attempt(screen.getByTestId('behind-button').tap(REFUSAL));
    await screen.scrollUntilVisible(screen.getByText('Option 24'));
    await screen.getByText('Option 24').tap();
    await expect(screen.getByTestId('sheet-result')).toHaveText('sheet-result: Option 24');
    await expect(screen.getByTestId('sheet-dismissals')).toHaveText('sheet-dismissals: 0');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
    expect(behind).toBe('refused');

    await screen.getByTestId('open-sheet').tap();
    await expect(screen.getByText('Option 1')).toBeVisible();
    await screen.back();
    await expect(screen.getByTestId('sheet-dismissals')).toHaveText('sheet-dismissals: 1');
    await screen.getByTestId('behind-button').tap();
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 1');
    await expect(screen.getByTestId('sheet-result')).toHaveText('sheet-result: Option 24');
  });

  test('a swipe to the left across a lazy row dismisses that row and presses nothing', async ({ screen }) => {
    await openCase(screen, 'list');
    const row = await boxOf(screen.getByTestId('row-3'));
    const y = row.y + row.height / 2;
    await screen.swipe({ from: { x: row.x + row.width * 0.8, y }, to: { x: row.x + row.width * 0.1, y }, duration: 300 });
    await expect(screen.getByTestId('dismissed')).toHaveText('dismissed: Row 3');
    await expect(screen.getByTestId('row-count')).toHaveText('row-count: 499');
    await expect(screen.getByTestId('row-3')).toBeHidden();
    await expect(screen.getByTestId('row-presses')).toHaveText('row-presses: 0');
    await expect(screen.getByTestId('favorite-presses')).toHaveText('favorite-presses: 0');
  });

  test('row 300 of a 500 row lazy list is reached by flings and its icon button, named only by a content description, is pressed once', async ({ screen }) => {
    await openCase(screen, 'list');
    const rows = screen.getByTestId('rows');
    await expect(screen.getByTestId('row-1')).toBeVisible();
    while (Math.max(...(await rowsAtRest(screen))) < 250) await rows.swipe({ direction: 'down', distance: 0.6, duration: 100 });
    const favorite = screen.getByLabel('Favorite row 300');
    await rows.scrollUntilVisible(favorite, { direction: Math.min(...(await rowsAtRest(screen))) > 300 ? 'up' : 'down' });
    await favorite.tap();
    await expect(screen.getByTestId('last-favorite')).toHaveText('last-favorite: Row 300 x1');
    await expect(screen.getByTestId('favorite-presses')).toHaveText('favorite-presses: 1');
    await expect(screen.getByTestId('row-presses')).toHaveText('row-presses: 0');
    await expect(screen.getByTestId('row-count')).toHaveText('row-count: 500');
  });

  test('a pull down on the list at its top refreshes it once, and a chip far along the horizontal row inside it is pressed without moving the list', async ({ screen }) => {
    await openCase(screen, 'list');
    await screen.getByTestId('rows').swipe({ direction: 'up', distance: 0.6 });
    await expect(screen.getByTestId('refreshes')).toHaveText('refreshes: 1');

    const chip = screen.getByTestId('chip-15');
    await screen.getByTestId('chips').scrollUntilVisible(chip, { direction: 'right' });
    await chip.tap();
    await expect(screen.getByTestId('chip')).toHaveText('chip: Chip 15');
    await expect(screen.getByTestId('row-1')).toBeVisible();
    await expect(screen.getByTestId('refreshes')).toHaveText('refreshes: 1');
    await expect(screen.getByTestId('row-presses')).toHaveText('row-presses: 0');
  });

  test('a swipe turns the pager one page, a tab far along the scrollable tab row turns it to that page, and a navigation bar item is selected by a tap', async ({ screen }) => {
    await openCase(screen, 'pager');
    await expect(screen.getByTestId('page')).toHaveText('page: Overview');
    await screen.getByTestId('pager').swipe({ direction: 'right' });
    await expect(screen.getByTestId('page')).toHaveText('page: Activity');
    await expect(screen.getByTestId('tab-activity')).toBeSelected();
    await expect(screen.getByTestId('tab-overview')).not.toBeSelected();

    const advanced = screen.getByTestId('tab-advanced');
    await screen.getByTestId('tabs').scrollUntilVisible(advanced, { direction: 'right' });
    await advanced.tap();
    await expect(screen.getByTestId('page')).toHaveText('page: Advanced');
    await screen.getByTestId('open-page').tap();
    await expect(screen.getByTestId('opened')).toHaveText('opened: Advanced');

    const search = screen.getByTestId('nav-search');
    await expect(search).not.toBeSelected();
    await search.tap();
    await expect(search).toBeSelected();
    await expect(screen.getByTestId('nav-home')).not.toBeSelected();
    await expect(screen.getByTestId('destination')).toHaveText('destination: Search');
    await expect(screen.getByTestId('page')).toHaveText('page: Advanced');
  });

  test('a button inside a card that merges its descendants, the card itself, and a control drawn on a canvas with only a semantics click action are each pressed exactly once', async ({ screen }) => {
    await openCase(screen, 'semantics');
    await screen.getByTestId('track-button').tap();
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 1');
    await expect(screen.getByTestId('card-presses')).toHaveText('card-presses: 0');
    await screen.getByText('Order 1042').tap();
    await expect(screen.getByTestId('card-presses')).toHaveText('card-presses: 1');
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 1');
    await screen.getByRole('button', 'Reorder').tap();
    await expect(screen.getByTestId('canvas-presses')).toHaveText('canvas-presses: 1');
    await expect(screen.getByTestId('card-presses')).toHaveText('card-presses: 1');
  });

  test('a heading, a row with cleared and set semantics, a disabled button, and a custom toggle read the role, name, and state their semantics set', async ({ screen }) => {
    await openCase(screen, 'semantics');
    await expect(screen.getByRole('heading', 'Recent orders')).toBeVisible();
    await expect(screen.getByTestId('rating')).toHaveAccessibleName('Rated 4 out of 5');
    await expect(screen.getByLabel('Star 1')).toBeHidden();

    const submit = screen.getByTestId('submit-button');
    await expect(submit).toHaveRole('button');
    await expect(submit).toBeDisabled();
    await attempt(submit.tap({ timeout: 3_000 }));
    await expect(screen.getByTestId('submit-presses')).toHaveText('submit-presses: 0');

    const airplane = screen.getByTestId('airplane-toggle');
    await expect(airplane).not.toBeChecked();
    await airplane.tap();
    await expect(airplane).toBeChecked();
    await expect(screen.getByTestId('airplane')).toHaveText('airplane: on');
  });

  test('buttons and toggles that merge their descendants are named by the text and content descriptions inside them', async ({ context, screen }) => {
    await openCase(screen, 'semantics');
    knownGap(context, {
      android: 'a Compose node that merges its descendants is observed with an empty name: the text or content description of the child inside it is not read as its name, so getByRole with a name matches nothing',
    });
    await expect(screen.getByTestId('track-button')).toHaveAccessibleName('Track');
    await expect(screen.getByTestId('share-button')).toHaveAccessibleName('Share order');
    await expect(screen.getByTestId('airplane-toggle')).toHaveAccessibleName('Airplane mode');
    await screen.getByRole('button', 'Share order').tap();
    await expect(screen.getByTestId('share-presses')).toHaveText('share-presses: 1');
  });

  test('a Material 3 Switch reads as a switch, and tabs and navigation bar items read as tabs', async ({ context, screen }) => {
    await openCase(screen, 'form');
    knownGap(context, {
      android: 'a Compose node with the Switch or Tab role is observed as a group: Compose puts both roles in the role description of a plain View',
    });
    await expect(screen.getByTestId('notifications-switch')).toHaveRole('switch');
    await screen.back();
    await screen.getByTestId('case-pager').tap();
    await expect(screen.getByTestId('tab-overview')).toHaveRole('tab');
    await expect(screen.getByTestId('nav-home')).toHaveRole('tab');
  });

  test('a Material 3 Slider reads its position as its value', async ({ context, screen }) => {
    await openCase(screen, 'form');
    await expect(screen.getByTestId('volume')).toHaveText('volume: 30');
    knownGap(context, {
      android: 'a Compose Slider is observed with an empty value: its position is not read, so toHaveValue has nothing to match',
    });
    await expect(screen.getByTestId('volume-slider')).toHaveValue('30');
  });

  test('a tap on the still button of the motion case counts once while progress indicators, an endless animation, a text rewritten every frame, and a gliding button run around it', async ({ screen }) => {
    await openCase(screen, 'motion');
    await expectMoving(screen.getByTestId('glider'));
    await expectChanging(screen.getByTestId('frame'));
    await screen.getByTestId('motion-button').tap();
    await expect(screen.getByTestId('motion-presses')).toHaveText('motion-presses: 1');
    await expect(screen.getByTestId('glider-presses')).toHaveText('glider-presses: 0');
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 0');
    await expect(screen.getByTestId('motion')).toHaveText('motion: on');
  });

  test('a status line of the motion case reads its text on the first try while everything animates', { timeout: 30_000 }, async ({ screen }) => {
    await openCase(screen, 'motion');
    await expectMoving(screen.getByTestId('glider'));
    expect(await screen.getByTestId('motion').textContent()).toBe('motion: on');
  });

  test('five taps on the still button of the motion case with everything animating take at most 2.5 seconds longer than the same taps with motion off', async ({ context, screen }) => {
    await openCase(screen, 'motion');
    const button = screen.getByTestId('motion-button');
    const toggle = screen.getByTestId('motion-toggle');
    const status = screen.getByTestId('motion');
    const fiveTaps = async (): Promise<number> => {
      const since = Date.now();
      for (let tap = 0; tap < 5; tap += 1) await button.tap();
      return Date.now() - since;
    };
    await expectMoving(screen.getByTestId('glider'));
    await toggle.tap();
    await expect(status).toHaveText('motion: off');
    const still = await fiveTaps();
    await toggle.tap();
    await expect(status).toHaveText('motion: on');
    const moving = await fiveTaps();
    await expectMoving(screen.getByTestId('glider'));
    await expect(screen.getByTestId('motion-presses')).toHaveText('motion-presses: 10');
    await expect(screen.getByTestId('glider-presses')).toHaveText('glider-presses: 0');
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 0');
    const waited = 'the animations keep the screen changing, so every tap waited out the 1.5 second transition window';
    knownGap(context, {
      androidEmulator: `${waited}: five taps took 8.7 to 8.8 seconds with motion on and 2.8 to 2.9 seconds with it off`,
      androidDevice: `${waited}: five taps took 8.7 to 11.1 seconds with motion on and 2.9 to 6.5 seconds with it off`,
    });
    expect(moving).toBeLessThanOrEqual(still + 2_500);
  });

  test('a tap on the button that glides along its track in the motion case presses it once and never the track', async ({ screen }) => {
    await openCase(screen, 'motion');
    const glider = screen.getByTestId('glider');
    await expectMoving(glider);
    await glider.tap();
    await expect(screen.getByTestId('glider-presses')).toHaveText('glider-presses: 1');
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 0');
    await expect(screen.getByTestId('motion-presses')).toHaveText('motion-presses: 0');
  });
});
