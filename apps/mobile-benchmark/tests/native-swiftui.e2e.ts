import type { Locator, Screen } from 'e2e';
import { attempt, expect, expectChanging, expectMoving, flakyGap, KEYBOARD_STAYS_UP, knownGap, openScenario, outcome, QUICK, test } from './fixtures.ts';

type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>;

const REFUSAL = { timeout: 5_000 };

async function openCase(screen: Screen, name: string): Promise<void> {
  await screen.getByTestId('open-native').tap();
  await screen.getByTestId(`case-${name}`).tap();
}

async function boxOf(locator: Locator, name: string): Promise<Box> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (box === null) throw new Error(`${name} has no box`);
  return box;
}

function prompt(screen: Screen, role: 'alert' | 'dialog', name: string): Locator {
  return screen.getByRole(role, name).or(screen.getByRole('group', name));
}

function listRow(screen: Screen, row: number): Locator {
  return screen.getByRole('listitem').filter({ has: screen.getByTestId(`row-${row}`) });
}

test.describe('native swiftui', { platforms: ['ios'] }, () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Native SwiftUI');
  });

  test('values set and saved in the SwiftUI form come back to React Native when Done closes the screen', async ({ context, screen }) => {
    await openCase(screen, 'form');
    const save = screen.getByTestId('save-form');
    await expect(save).toBeDisabled();
    await screen.getByTestId('name-field').fill('Ada Lovelace');
    const password = screen.getByTestId('password-field');
    await password.fill('hunter22');
    await password.press('Enter');
    await expect(screen.getByTestId('password-length')).toHaveText('password-length: 8');
    await expect(save).toBeEnabled();

    const toggle = screen.getByTestId('newsletter-toggle');
    await expect(toggle).toHaveRole('switch');
    await expect(toggle).toHaveAccessibleName('Newsletter');
    await expect(toggle).not.toBeChecked();
    knownGap(context, { iosDevice: 'check on the SwiftUI toggle is refused as not hittable while the toggle is in plain view' });
    expect(await outcome(toggle.check())).toBe('done');
    await expect(toggle).toBeChecked();

    const stepper = screen.getByTestId('guests-stepper');
    await expect(stepper).toHaveRole('spinbutton');
    await expect(stepper).toHaveValue('1');
    await screen.getByTestId('guests-stepper-Increment').tap();
    await expect(stepper).toHaveValue('2');
    await expect(stepper).toHaveAccessibleName('Guests: 2');

    await expect(screen.getByRole('tab', 'Medium')).toBeSelected();
    await screen.getByRole('tab', 'Large').tap();
    await expect(screen.getByRole('tab', 'Large')).toBeSelected();
    await expect(screen.getByRole('tab', 'Medium')).not.toBeSelected();

    const slider = screen.getByTestId('volume-slider');
    await expect(slider).toHaveRole('slider');
    await expect(slider).toHaveAccessibleName('Volume');
    await expect(slider).toHaveValue('50%');
    const track = await boxOf(slider, 'volume-slider');
    const y = track.y + track.height / 2;
    await screen.swipe({ from: { x: track.x + track.width / 2, y }, to: { x: '99%', y }, duration: 500 });
    await expect(slider).toHaveValue('100%');

    await screen.getByRole('button', 'Date Picker').tap();
    await screen.getByLabel(/(January 20|20 January)$/).tap();
    await expect(screen.getByTestId('date')).toHaveText('date: 2026-01-20');
    await screen.getByTestId('PopoverDismissRegion').tap({ position: { x: 370, y: 80 } });
    await save.tap();
    await expect(screen.getByTestId('saves')).toHaveText('saves: 1');
    await screen.back();
    const notNow = screen.getByRole('button', 'Not Now');
    const offered = await notNow.waitFor({ timeout: 5_000 }).then(
      () => true,
      () => false,
    );
    if (offered) await notNow.tap();
    await screen.getByRole('button', 'Done').tap();
    await expect(screen.getByTestId('native-status')).toHaveText('native-status: closed');
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: done');
    await expect(screen.getByTestId('value-name')).toHaveText('name: Ada Lovelace');
    await expect(screen.getByTestId('value-password-length')).toHaveText('password-length: 8');
    await expect(screen.getByTestId('value-newsletter')).toHaveText('newsletter: on');
    await expect(screen.getByTestId('value-guests')).toHaveText('guests: 2');
    await expect(screen.getByTestId('value-volume')).toHaveText('volume: 100');
    await expect(screen.getByTestId('value-size')).toHaveText('size: large');
    await expect(screen.getByTestId('value-date')).toHaveText('date: 2026-01-20');
    await expect(screen.getByTestId('native-opens')).toHaveText('native-opens: 1');
  });

  test('Cancel closes the SwiftUI screen and reports no values, saved or not', async ({ screen }) => {
    await openCase(screen, 'form');
    const name = screen.getByTestId('name-field');
    await name.fill('Grace');
    await name.press('Enter');
    await screen.getByTestId('save-form').tap();
    await expect(screen.getByTestId('saves')).toHaveText('saves: 1');
    await screen.back();
    await screen.getByRole('button', 'Cancel').tap();
    await expect(screen.getByTestId('native-status')).toHaveText('native-status: closed');
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: cancel');
    await expect(screen.getByTestId(/^value-/)).toHaveCount(0);
  });

  test('the Done button of the SwiftUI toolbar is found by its accessibility identifier', async ({ context, screen }) => {
    await screen.getByTestId('open-native').tap();
    knownGap(context, {
      iosSimulator: 'on iOS 26 a SwiftUI toolbar button is two nodes with one identifier, the button and a wrapper around it, so the test id is ambiguous; iOS 27 has one node',
    });
    expect(await outcome(screen.getByTestId('native-done').tap(REFUSAL))).toBe('done');
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: done');
  });

  test('a tap on a menu picker opens its menu, and the option tapped there becomes the plan', async ({ context, screen }) => {
    await openCase(screen, 'form');
    const picker = screen.getByTestId('plan-picker');
    await picker.tap();
    knownGap(context, {
      ios: 'the tap goes to the middle of the picker row, where nothing opens the menu, and is reported done',
    });
    await expect(screen.getByRole('button', 'Team')).toBeVisible(REFUSAL);
    await screen.getByRole('button', 'Team').tap();
    await expect(screen.getByTestId('plan')).toHaveText('plan: team');
    await expect(picker).toHaveAccessibleName('Plan, Team');
  });

  test('a tap below a wheel selection moves the wheel one row, and an option picked on a pushed list comes back as the value', async ({ screen }) => {
    await openCase(screen, 'pickers');
    const wheel = screen.getByTestId('flavor-wheel');
    await expect(wheel.getByDisplayValue('Vanilla')).toBeVisible();
    const box = await boxOf(wheel, 'flavor-wheel');
    await wheel.tap({ position: { x: box.width / 2, y: box.height / 2 + 34 } });
    await expect(screen.getByTestId('flavor')).toHaveText('flavor: chocolate');
    await expect(wheel.getByDisplayValue('Chocolate')).toBeVisible();

    const country = screen.getByTestId('country-picker');
    await expect(country).toHaveValue('Canada');
    await country.tap();
    await expect(screen.getByRole('button', 'Canada')).toBeSelected();
    await screen.getByRole('button', 'Japan').tap();
    await expect(screen.getByTestId('country')).toHaveText('country: japan');
    await expect(country).toHaveValue('Japan');
    await expect(screen.getByTestId('flavor')).toHaveText('flavor: chocolate');
  });

  test('a sheet takes a tap while the button behind it is out of reach, grows when dragged, and once swiped away that button takes a tap', async ({ screen }) => {
    await openCase(screen, 'sheets');
    await screen.getByTestId('open-sheet').tap();
    await expect(screen.getByTestId('sheet-detent')).toHaveText('sheet-detent: medium');
    const grabber = screen.getByRole('button', 'Sheet Grabber');
    await expect(grabber).toHaveValue('Half screen');
    const behind = await attempt(screen.getByTestId('behind-button').tap(REFUSAL));
    await screen.getByTestId('sheet-row-green').tap();
    await expect(screen.getByTestId('sheet-choice')).toHaveText('sheet-choice: green');

    const title = screen.getByText('Note');
    const medium = await boxOf(title, 'sheet title');
    const x = medium.x + medium.width / 2;
    await screen.swipe({ from: { x, y: medium.y + medium.height / 2 }, to: { x, y: 100 }, duration: 600 });
    await expect(screen.getByTestId('sheet-detent')).toHaveText('sheet-detent: large');
    await expect(grabber).toHaveValue('Expanded');
    const large = await boxOf(title, 'sheet title');
    await screen.swipe({ from: { x, y: large.y + large.height / 2 }, to: { x, y: '96%' }, duration: 300 });
    await expect(screen.getByTestId('sheet-closed-by')).toHaveText('sheet-closed-by: outside');
    await expect(screen.getByTestId('sheet-label')).toHaveText('sheet-label: green');
    await screen.getByTestId('behind-button').tap();
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 1');
    expect(behind).toBe('refused');
  });

  test('a dialog action and an alert field take their touches while the button behind them is refused', async ({ screen }) => {
    await openCase(screen, 'sheets');
    await screen.getByTestId('open-dialog').tap();
    const dialog = prompt(screen, 'dialog', 'Delete this draft?');
    await expect(dialog).toBeVisible();
    const behindDialog = await attempt(screen.getByTestId('behind-button').tap(REFUSAL));
    await dialog.getByRole('button', 'Delete draft').tap();
    await expect(screen.getByTestId('dialog-choice')).toHaveText('dialog-choice: delete');

    await screen.getByTestId('open-rename').tap();
    await screen.getByPlaceholder('New name').fill('Budget');
    const behindAlert = await attempt(screen.getByTestId('behind-button').tap(REFUSAL));
    await screen.getByRole('button', 'Rename').tap();
    await expect(screen.getByTestId('renamed-to')).toHaveText('renamed-to: Budget');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
    expect([behindDialog, behindAlert]).toEqual(['refused', 'refused']);
  });

  test('a confirmation dialog reads as a dialog named after its title', async ({ context, screen }) => {
    await openCase(screen, 'sheets');
    await screen.getByTestId('open-dialog').tap();
    await expect(prompt(screen, 'dialog', 'Delete this draft?')).toBeVisible();
    knownGap(context, { iosSimulator: 'on a simulator the dialog reads as a group, on iOS 26 and iOS 27; a physical iPhone reads it as a dialog' });
    await expect(screen.getByRole('dialog', 'Delete this draft?')).toBeVisible(REFUSAL);
  });

  test('dismissing a confirmation dialog keeps the draft and never chooses its destructive action', async ({ context, screen }) => {
    await openCase(screen, 'sheets');
    await screen.getByTestId('open-dialog').tap();
    await expect(prompt(screen, 'dialog', 'Delete this draft?')).toBeVisible();
    const dismissed = await outcome(context.alert('dismiss'));
    if (dismissed === 'done') await expect(screen.getByTestId('dialog-choice')).toHaveText('dialog-choice: keep');
    else expect(dismissed).toContain('alert dismiss recognized no button label');
    knownGap(context, {
      ios: 'context.alert dismiss finds no button to press in a dialog that shows only its destructive action, and fails',
    });
    expect(dismissed).toBe('done');
  });

  test('an item of a toolbar submenu and a destructive item of a long-press menu are each chosen once, and the row is not pressed', async ({ screen }) => {
    await openCase(screen, 'menus');
    await screen.getByTestId('toolbar-menu').tap();
    await screen.getByRole('button', 'Sort by').tap();
    await screen.getByRole('button', 'Date').tap();
    await expect(screen.getByTestId('menu-choice')).toHaveText('menu-choice: sort-date');
    await expect(screen.getByTestId('menu-choices')).toHaveText('menu-choices: 1');

    await screen.getByTestId('context-row').longPress();
    await screen.getByRole('button', 'Remove').tap();
    await expect(screen.getByTestId('menu-choice')).toHaveText('menu-choice: remove');
    await expect(screen.getByTestId('menu-choices')).toHaveText('menu-choices: 2');
    await expect(screen.getByTestId('row-presses')).toHaveText('row-presses: 0');
  });

  test('a tap on a menu button in a list row opens its menu, and the submenu item tapped there is the one choice made', async ({ context, screen }) => {
    await openCase(screen, 'menus');
    knownGap(context, {
      iosSimulator: 'the tap is refused: the menu button reads as covered by its own label',
      iosDevice: 'the tap on the menu button is reported done and no menu opens',
    });
    expect(await outcome(screen.getByTestId('actions-menu').tap(REFUSAL))).toBe('done');
    await screen.getByRole('button', 'Move to').tap();
    await screen.getByRole('button', 'Archive').tap();
    await expect(screen.getByTestId('menu-choice')).toHaveText('menu-choice: move-archive');
    await expect(screen.getByTestId('menu-choices')).toHaveText('menu-choices: 1');
  });

  test('a scroll to row 150 of 200 brings its button into reach, and the tap presses that row only', async ({ context, screen }) => {
    flakyGap(context, {
      iosDevice: 'the scroll now and then stops with the row under the top bar: the tap is refused as not hittable, or is reported done and sends the list back to its top; passed 1 of 3 runs',
    });
    await openCase(screen, 'list');
    const press = screen.getByTestId('press-150');
    await screen.scrollUntilVisible(press, { timeout: 90_000 });
    await press.tap();
    await expect(screen.getByTestId('last-pressed')).toHaveText('last-pressed: row-150');
    await expect(screen.getByTestId('presses-150')).toHaveText('presses: 1');
    await expect(screen.getByTestId('total-presses')).toHaveText('total-presses: 1');
  });

  test('a row swiped from either edge shows that edge\'s actions, and a swipe across the whole row deletes it', async ({ screen }) => {
    await openCase(screen, 'list');
    await listRow(screen, 3).swipe({ direction: 'right' });
    await screen.getByRole('button', 'Flag').tap();
    await expect(screen.getByTestId('swipe-action')).toHaveText('swipe-action: flag row-3');
    await listRow(screen, 2).swipe({ direction: 'left' });
    await screen.getByRole('button', 'Pin').tap();
    await expect(screen.getByTestId('swipe-action')).toHaveText('swipe-action: pin row-2');
    await expect(screen.getByTestId('rows-left')).toHaveText('rows-left: 200');

    const row = await boxOf(listRow(screen, 4), 'row 4');
    const y = row.y + row.height / 2;
    await screen.swipe({ from: { x: row.x + row.width - 8, y }, to: { x: row.x + 4, y }, duration: 300 });
    await expect(screen.getByTestId('swipe-action')).toHaveText('swipe-action: delete row-4');
    await expect(screen.getByTestId('rows-left')).toHaveText('rows-left: 199');
    await expect(screen.getByTestId('row-4')).toHaveCount(0);
    await expect(screen.getByTestId('row-3')).toBeVisible();
    await expect(screen.getByTestId('row-5')).toBeVisible();
    await expect(screen.getByTestId('total-presses')).toHaveText('total-presses: 0');
  });

  test('a combined card, an icon button, a selected chip, a valued rating, a progress bar, and a disclosure read as shown and follow each tap', async ({ context, screen }) => {
    await openCase(screen, 'semantics');
    const card = screen.getByTestId('order-card');
    await expect(card).toHaveRole('button');
    await expect(card).toHaveAccessibleName(/^Order 1042, Arrives Tuesday(, Track)?$/);
    await card.getByRole('button', 'Track').tap();
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 1');

    const favorite = screen.getByTestId('favorite-button');
    await expect(favorite).toHaveAccessibleName(/^Favou?rite$/);
    await favorite.tap();
    await expect(screen.getByTestId('favorite')).toHaveText('favorite: yes');
    await screen.getByRole('link', 'Open the docs').tap();
    await expect(screen.getByTestId('link-opened')).toHaveText('link-opened: /docs');
    await expect(screen.getByText('Internal build 4512')).toBeVisible();

    const daily = screen.getByTestId('chip-daily');
    const weekly = screen.getByTestId('chip-weekly');
    await expect(daily).toBeSelected();
    await weekly.tap();
    await expect(weekly).toBeSelected();
    await expect(daily).not.toBeSelected();

    const rating = screen.getByTestId('rating');
    await expect(rating).toHaveAccessibleName('Rating');
    await expect(rating).toHaveValue('3 of 5');
    await rating.getByRole('image').nth(4).tap();
    await expect(rating).toHaveValue('5 of 5');

    const upload = screen.getByTestId('upload-progress');
    await expect(upload).toHaveRole('progressbar');
    await expect(upload).toHaveValue('40%');
    await screen.getByTestId('advance-upload').tap();
    await expect(upload).toHaveValue('60%');

    const beta = screen.getByTestId('beta-toggle');
    await expect(beta).toHaveCount(0);
    await screen.getByRole('button', 'Advanced').tap();
    knownGap(context, {
      iosDevice: 'on the shorter screen of the iPhone 16 the Advanced header lies under the status panel pinned to the bottom: the tap is reported done, lands on the panel, and the group stays collapsed',
    });
    await expect(screen.getByTestId('advanced')).toHaveText('advanced: expanded');
    await screen.swipe({ direction: 'down', distance: 0.4 });
    await beta.check();
    await expect(beta).toBeChecked();
    await expect(screen.getByTestId('beta')).toHaveText('beta: on');
  });

  test('a tap on a calendar day under the pinned bottom bar selects that day, and the bar takes no press', async ({ context, screen }) => {
    await openCase(screen, 'pickers');
    await screen.getByLabel(/(January 20|20 January)$/).tap();
    knownGap(context, {
      ios: 'the day reads as visible under the bar pinned to the bottom, and the tap is reported done after it lands on the bar, which counts a press',
    });
    await expect(screen.getByTestId('delivery-day')).toHaveText('delivery-day: 2026-01-20');
    await expect(screen.getByTestId('bar-presses')).toHaveText('bar-presses: 0');
  });

  test('the keyboard over a SwiftUI form is put away by a keyboard dismissal', async ({ context, screen }) => {
    await openCase(screen, 'form');
    await screen.getByTestId('name-field').fill('Grace');
    knownGap(context, {
      iosSimulator: 'keyboard.dismiss fails with UNSUPPORTED_CAPABILITY: the keyboard stayed up after the drag it tried',
    });
    expect(await outcome(screen.keyboard.dismiss())).toBe('done');
    knownGap(context, KEYBOARD_STAYS_UP);
    await screen.getByTestId('save-form').tap();
    await expect(screen.getByTestId('saves')).toHaveText('saves: 1');
  });

  test('the delete control of a row in edit mode reveals Delete, and the tap on it removes that row only', async ({ context, screen }) => {
    await openCase(screen, 'list');
    await screen.getByRole('button', 'Edit').tap();
    knownGap(context, {
      ios: 'the tap is refused: the delete control is two image nodes in one place, and each reads as covered by the other',
    });
    expect(await outcome(listRow(screen, 2).getByRole('image', 'remove').first().tap(REFUSAL))).toBe('done');
    await screen.getByRole('button', 'Delete').tap();
    await expect(screen.getByTestId('rows-left')).toHaveText('rows-left: 199');
    await expect(screen.getByTestId('row-2')).toHaveCount(0);
  });

  test('a drag on the grabber of a sheet as soon as it has opened grows the sheet to its large detent', async ({ context, screen }) => {
    await openCase(screen, 'sheets');
    await screen.getByTestId('open-sheet').tap();
    const grabber = await boxOf(screen.getByRole('button', 'Sheet Grabber'), 'sheet grabber');
    const x = grabber.x + grabber.width / 2;
    await screen.swipe({ from: { x, y: grabber.y + grabber.height / 2 }, to: { x, y: 100 }, duration: 600 });
    knownGap(context, {
      iosSimulator: 'on iOS 26 the drag is reported done and the sheet stays at medium: it starts before the sheet has finished opening, and the same drag repeated a moment later grows the sheet',
    });
    await expect(screen.getByTestId('sheet-detent')).toHaveText('sheet-detent: large');
  });

  test('a tap on a still button counts once while a spinner, a repeating shape, a symbol effect, and a text redrawn every frame run beside it', QUICK, async ({ screen }) => {
    await openCase(screen, 'motion');
    await expectChanging(screen.getByTestId('frame'));
    await screen.getByTestId('motion-button').tap();
    await expect(screen.getByTestId('motion-presses')).toHaveText('motion-presses: 1');
    await expect(screen.getByTestId('glider-presses')).toHaveText('glider-presses: 0');
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 0');
  });

  test('a status line reads right on the first try while every animation runs', { timeout: 30_000 }, async ({ screen }) => {
    await openCase(screen, 'motion');
    expect(await screen.getByTestId('motion').textContent()).toBe('motion: on');
    await expectChanging(screen.getByTestId('frame'));
  });

  test('five taps on a still button with every animation running take at most 2.5 seconds longer than with them stopped', async ({ context, screen }) => {
    await openCase(screen, 'motion');
    const button = screen.getByTestId('motion-button');
    const toggle = screen.getByTestId('motion-toggle');
    const fiveTaps = async (): Promise<number> => {
      const since = Date.now();
      for (let tap = 0; tap < 5; tap += 1) await button.tap();
      return Date.now() - since;
    };
    await toggle.tap();
    await expect(screen.getByTestId('motion')).toHaveText('motion: off');
    const still = await fiveTaps();
    await toggle.tap();
    await expect(screen.getByTestId('motion')).toHaveText('motion: on');
    const moving = await fiveTaps();
    await expectChanging(screen.getByTestId('frame'));
    await expect(screen.getByTestId('motion-presses')).toHaveText('motion-presses: 10');
    const waited = 'the screen never reads as still, so every tap waits out the 1.5 second transition window';
    knownGap(context, {
      iosSimulator: `${waited}: five taps took 8.0 to 8.2 seconds with the animations running and 2.5 seconds with them stopped`,
      iosDevice: `${waited}: five taps took 10.9 seconds with the animations running and 5.7 seconds with them stopped`,
    });
    expect(moving).toBeLessThanOrEqual(still + 2_500);
  });

  test('a tap on a button that never stops gliding along its track presses it once and never the track', async ({ context, screen }) => {
    flakyGap(context, {
      ios: 'the tap is refused while the gliding button reads as covered by itself at the place it has moved to; the retries take 3 to 30 seconds and run out in some runs, 14 of 15 runs pass',
    });
    await openCase(screen, 'motion');
    const glider = screen.getByTestId('glider');
    await expectMoving(glider);
    expect(await outcome(glider.tap())).toBe('done');
    await expect(screen.getByTestId('glider-presses')).toHaveText('glider-presses: 1');
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 0');
  });
});
