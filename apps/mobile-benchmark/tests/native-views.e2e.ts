import type { Locator } from 'e2e';
import type { MobileScreen } from '@e2e-dev/mobile';
import { attempt, expect, expectChanging, expectMoving, flakyGap, knownGap, openScenario, outcome, QUICK, test } from './fixtures.ts';

const REFUSAL = { timeout: 5_000 };

async function openCase(screen: MobileScreen, name: string): Promise<void> {
  await screen.getByTestId('open-native').tap();
  await screen.getByTestId(`case_${name}`).tap();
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

async function volumeOf(status: Locator): Promise<number> {
  const match = /^volume: (\d+)$/.exec((await status.textContent()) ?? '');
  return match === null ? Number.NaN : Number(match[1]);
}

test.describe('native views', { platforms: ['android'] }, () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Native Views');
  });

  test('a form saved in the Views activity comes back to React Native when Done closes it', QUICK, async ({ screen }) => {
    await openCase(screen, 'form');
    await screen.getByTestId('name_field').fill('Ada Lovelace');
    await screen.getByTestId('age_field').fill('36');
    await screen.getByTestId('password_field').fill('hunter22');
    const save = screen.getByTestId('save_button');
    await screen.scrollUntilVisible(save);
    await save.tap();
    await expect(screen.getByTestId('saves')).toHaveText('saves: 1');
    await screen.getByTestId('native_done').tap();
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: done');
    await expect(screen.getByTestId('native-status')).toHaveText('native-status: closed');
    await expect(screen.getByTestId('native-opens')).toHaveText('native-opens: 1');
    await expect(screen.getByTestId('value-name')).toHaveText('name: Ada Lovelace');
    await expect(screen.getByTestId('value-age')).toHaveText('age: 36');
    await expect(screen.getByTestId('value-password-length')).toHaveText('password-length: 8');
    await expect(screen.getByTestId('value-plan')).toHaveText('plan: Free');
  });

  test('the keyboard over the Views form is dismissed, and the Save button below the fields is scrolled to and pressed', async ({ screen }) => {
    await openCase(screen, 'form');
    await screen.getByTestId('name_field').fill('Ada');
    expect(await outcome(screen.keyboard.dismiss())).toBe('done');
    await expect.poll(() => screen.keyboard.isShown()).toBe(false);
    const save = screen.getByTestId('save_button');
    await screen.scrollUntilVisible(save);
    await save.tap();
    await expect(screen.getByTestId('saves')).toHaveText('saves: 1');
  });

  test('the close button of the Views toolbar reports cancel and no values', async ({ screen }) => {
    await screen.getByTestId('open-native').tap();
    await screen.getByRole('button', 'Cancel').tap();
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: cancel');
    await expect(screen.getByTestId('native-status')).toHaveText('native-status: closed');
    await expect(screen.getByTestId('value-name')).toBeHidden();
  });

  test('the toolbar up button and system back each leave a Views case for the case list, and back from the list closes the activity as back', async ({ screen }) => {
    await openCase(screen, 'form');
    await expect(screen.getByTestId('name_field')).toBeVisible();
    await screen.getByRole('button', 'Navigate up').tap();
    await expect(screen.getByTestId('case_form')).toBeVisible();
    await expect(screen.getByTestId('name_field')).toBeHidden();
    await screen.getByTestId('case_pager').tap();
    await expect(screen.getByTestId('page')).toHaveText('page: Overview');
    await screen.back();
    await expect(screen.getByTestId('case_form')).toBeVisible();
    await screen.back();
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: back');
    await expect(screen.getByTestId('native-opens')).toHaveText('native-opens: 1');
  });

  test('a CheckBox, a Material switch, and the buttons of a RadioGroup read their role, name, and state and flip on a tap', async ({ screen }) => {
    await openCase(screen, 'form');
    const terms = screen.getByTestId('terms_checkbox');
    await expect(terms).toHaveRole('checkbox');
    await expect(terms).toHaveAccessibleName('Accept terms');
    await expect(terms).not.toBeChecked();
    await terms.check();
    await expect(terms).toBeChecked();
    await expect(screen.getByTestId('terms')).toHaveText('terms: yes');

    const notifications = screen.getByRole('switch', 'Notifications');
    await expect(notifications).not.toBeChecked();
    await notifications.tap();
    await expect(notifications).toBeChecked();
    await expect(screen.getByTestId('notifications')).toHaveText('notifications: on');

    const pro = screen.getByRole('radio', 'Pro');
    await expect(screen.getByRole('radio', 'Free')).toBeChecked();
    await pro.tap();
    await expect(pro).toBeChecked();
    await expect(screen.getByRole('radio', 'Free')).not.toBeChecked();
    await expect(screen.getByTestId('plan')).toHaveText('plan: Pro');
    await expect(screen.getByTestId('save_button')).toBeDisabled();
  });

  test('a text field named by its hint takes text, a phone field reformats the digits typed into it, and the password toggle reveals what was typed', async ({ screen }) => {
    await openCase(screen, 'form');
    const name = screen.getByTestId('name_field');
    await expect(name).toHaveRole('textbox');
    await expect(name).toHaveAccessibleName('Name');
    await name.fill('Ada');
    await expect(name).toHaveValue('Ada');

    const phone = screen.getByTestId('phone_field');
    await phone.fill('5551234567');
    await expect(screen.getByTestId('phone')).toHaveText('phone: (555) 123-4567');
    await expect(phone).toHaveValue('(555) 123-4567');

    const password = screen.getByTestId('password_field');
    await password.fill('hunter22');
    const toggle = screen.getByRole('button', 'Show password');
    await expect(toggle).not.toBeChecked();
    await toggle.tap();
    await expect(toggle).toBeChecked();
    await expect(password).toHaveValue('hunter22');
  });

  test('a tap at either end of a SeekBar and a drag to its middle set the progress under the finger', async ({ screen }) => {
    await openCase(screen, 'form');
    const status = screen.getByTestId('volume');
    await expect(status).toHaveText('volume: 30');
    const seekBar = screen.getByTestId('volume_seekbar');
    await expect(seekBar).toHaveRole('slider');
    await expect(seekBar).toHaveAccessibleName('Volume');
    const track = await boxOf(seekBar);
    const y = track.y + track.height / 2;
    await seekBar.tap({ position: { x: track.width - 2, y: track.height / 2 } });
    await expect.poll(() => volumeOf(status)).toBeGreaterThanOrEqual(95);
    await seekBar.tap({ position: { x: 2, y: track.height / 2 } });
    await expect.poll(() => volumeOf(status)).toBeLessThanOrEqual(5);
    await screen.swipe({ from: { x: track.x + 2, y }, to: { x: track.x + track.width / 2, y } });
    await expect.poll(() => volumeOf(status)).toBeGreaterThanOrEqual(45);
    expect(await volumeOf(status)).toBeLessThanOrEqual(55);
  });

  test('an item is picked from a dropdown Spinner, from a Spinner that opens a dialog, and from the suggestions of an autocomplete field', async ({ context, screen }) => {
    await openCase(screen, 'form');
    const country = screen.getByTestId('country_spinner');
    await expect(country).toHaveRole('combobox');
    await country.tap();
    await screen.getByText('Germany').tap();
    await expect(screen.getByTestId('country')).toHaveText('country: Germany');
    await expect(screen.getByText('France')).toBeHidden();

    const language = screen.getByTestId('language_spinner');
    await screen.scrollUntilVisible(language);
    await language.tap();
    await screen.getByText('Polish').tap();
    await expect(screen.getByTestId('language')).toHaveText('language: Polish');

    const city = screen.getByTestId('city_field');
    await screen.scrollUntilVisible(city);
    knownGap(context, { androidDevice: 'the field holds the text and shows its suggestions, and the driver still fails the fill as not verified' });
    expect(await outcome(city.fill('Ber'))).toBe('done');
    await screen.getByText('Bergen').tap();
    await expect(city).toHaveValue('Bergen');
    await expect(screen.getByText('Berlin')).toBeHidden();
  });

  test('each of the three buttons of an alert dialog reports itself, and single choice and multi choice lists apply their checked items on OK', async ({ screen }) => {
    await openCase(screen, 'dialogs');
    await screen.getByTestId('open_alert').tap();
    await expect(screen.getByText('Delete draft?')).toBeVisible();
    await screen.getByRole('button', 'Later').tap();
    await expect(screen.getByTestId('alert_result')).toHaveText('alert-result: later');
    await screen.getByTestId('open_alert').tap();
    await screen.getByRole('button', 'Delete').tap();
    await expect(screen.getByTestId('alert_result')).toHaveText('alert-result: delete');

    await screen.getByTestId('open_single_choice').tap();
    await expect(screen.getByText('Red')).toBeChecked();
    await screen.getByText('Green').tap();
    await expect(screen.getByText('Green')).toBeChecked();
    await expect(screen.getByText('Red')).not.toBeChecked();
    await screen.getByRole('button', 'OK').tap();
    await expect(screen.getByTestId('color')).toHaveText('color: Green');

    await screen.getByTestId('open_multi_choice').tap();
    await screen.getByText('Cheese').tap();
    await screen.getByText('Olives').tap();
    await expect(screen.getByText('Olives')).toBeChecked();
    await expect(screen.getByText('Mushrooms')).not.toBeChecked();
    await screen.getByRole('button', 'OK').tap();
    await expect(screen.getByTestId('toppings')).toHaveText('toppings: Cheese,Olives');
    await expect(screen.getByTestId('behind_presses')).toHaveText('behind-presses: 0');
  });

  test('a day of the next month picked in the platform date picker and a time picked on the clock of the time picker are reported once OK closes each', async ({ screen }) => {
    await openCase(screen, 'dialogs');
    await screen.getByTestId('open_date').tap();
    await screen.getByRole('button', 'Next month').tap();
    await screen.getByLabel('14 February 2026').tap();
    await screen.getByRole('button', 'OK').tap();
    await expect(screen.getByTestId('date')).toHaveText('date: 2026-02-14');

    await screen.getByTestId('open_time').tap();
    await screen.getByLabel('14').tap();
    await screen.getByLabel('45').tap();
    await screen.getByRole('button', 'OK').tap();
    await expect(screen.getByTestId('time')).toHaveText('time: 14:45');
    await expect(screen.getByTestId('behind_presses')).toHaveText('behind-presses: 0');
  });

  test('an item is picked from a popup menu, from the toolbar overflow menu, and from the context menu a long press opens', async ({ screen }) => {
    await openCase(screen, 'dialogs');
    await screen.getByTestId('open_popup').tap();
    await screen.getByText('Share').tap();
    await expect(screen.getByTestId('popup_result')).toHaveText('popup-result: share');

    await screen.getByLabel('More options').tap();
    await screen.getByText('Settings').tap();
    await expect(screen.getByTestId('overflow_result')).toHaveText('overflow-result: settings');

    await screen.getByTestId('context_target').longPress();
    await screen.getByText('Remove').tap();
    await expect(screen.getByTestId('context_result')).toHaveText('context-result: remove');
    await expect(screen.getByTestId('behind_presses')).toHaveText('behind-presses: 0');
  });

  test('the action of a snackbar is pressed, and the snackbar leaves the screen', async ({ screen }) => {
    await openCase(screen, 'dialogs');
    await screen.getByTestId('show_snackbar').tap();
    await expect(screen.getByText('Message archived')).toBeVisible();
    await screen.getByRole('button', 'Undo').tap();
    await expect(screen.getByTestId('snackbar_result')).toHaveText('snackbar-result: undo');
    await expect(screen.getByText('Message archived')).toBeHidden();
    await expect(screen.getByTestId('behind_presses')).toHaveText('behind-presses: 0');
  });

  test('a button behind an open bottom sheet dialog refuses a tap, an option far down the sheet is picked, and back dismisses the sheet before the button takes a tap', async ({ screen }) => {
    await openCase(screen, 'dialogs');
    await screen.getByTestId('open_sheet').tap();
    await expect(screen.getByText('Option 1')).toBeVisible();
    const behind = await attempt(screen.getByTestId('behind_button').tap(REFUSAL));
    await screen.scrollUntilVisible(screen.getByText('Option 24'));
    await screen.getByText('Option 24').tap();
    await expect(screen.getByTestId('sheet_result')).toHaveText('sheet-result: Option 24');
    await expect(screen.getByTestId('sheet_dismissals')).toHaveText('sheet-dismissals: 0');
    await expect(screen.getByTestId('behind_presses')).toHaveText('behind-presses: 0');
    expect(behind).toBe('refused');

    await screen.getByTestId('open_sheet').tap();
    await expect(screen.getByText('Option 1')).toBeVisible();
    await screen.back();
    await expect(screen.getByTestId('sheet_dismissals')).toHaveText('sheet-dismissals: 1');
    await screen.getByTestId('behind_button').tap();
    await expect(screen.getByTestId('behind_presses')).toHaveText('behind-presses: 1');
    await expect(screen.getByTestId('sheet_result')).toHaveText('sheet-result: Option 24');
  });

  test('a swipe to the left across a recycled row dismisses that row and presses nothing', async ({ screen }) => {
    await openCase(screen, 'list');
    const list = await boxOf(screen.getByTestId('rows'));
    const title = await boxOf(screen.getByText('Row 3'));
    const y = title.y + title.height / 2;
    await screen.swipe({ from: { x: list.x + list.width * 0.8, y }, to: { x: list.x + list.width * 0.1, y }, duration: 300 });
    await expect(screen.getByTestId('dismissed')).toHaveText('dismissed: Row 3');
    await expect(screen.getByTestId('row_count')).toHaveText('row-count: 499');
    await expect(screen.getByText('Row 3')).toBeHidden();
    await expect(screen.getByTestId('row_presses')).toHaveText('row-presses: 0');
    await expect(screen.getByTestId('favorite_presses')).toHaveText('favorite-presses: 0');
  });

  test('row 300 of a 500 row RecyclerView is reached by flings and its image button, named only by a content description, is pressed once', async ({ screen }) => {
    await openCase(screen, 'list');
    const rows = screen.getByTestId('rows');
    await expect(screen.getByText('Row 1')).toBeVisible();
    while (Math.max(...(await rowsAtRest(screen))) < 250) await rows.swipe({ direction: 'down', distance: 0.6, duration: 100 });
    const favorite = screen.getByRole('button', 'Favorite row 300');
    await rows.scrollUntilVisible(favorite, { direction: Math.min(...(await rowsAtRest(screen))) > 300 ? 'up' : 'down' });
    await favorite.tap();
    await expect(screen.getByTestId('last_favorite')).toHaveText('last-favorite: Row 300 x1');
    await expect(screen.getByTestId('favorite_presses')).toHaveText('favorite-presses: 1');
    await expect(screen.getByTestId('row_presses')).toHaveText('row-presses: 0');
    await expect(screen.getByTestId('row_count')).toHaveText('row-count: 500');
  });

  test('a row held until it lifts and dragged onto the third row lands in the slot of that row', async ({ context, screen }) => {
    flakyGap(context, {
      android: 'dragTo left the row one slot short of the target row on some runs (order 2,1,3,4, not 2,3,1,4); passed 9 of 11 runs on the emulator and 7 of 8 on the physical device',
    });
    await openCase(screen, 'list');
    const order = screen.getByTestId('order');
    await expect(order).toHaveText('order: 1,2,3,4');
    await screen.getByText('Row 1').dragTo(screen.getByText('Row 3'));
    await expect(order).toHaveText('order: 2,3,1,4');
    await expect(screen.getByTestId('row_count')).toHaveText('row-count: 500');
    await expect(screen.getByTestId('dismissed')).toHaveText('dismissed: none');
    await expect(screen.getByTestId('row_presses')).toHaveText('row-presses: 0');
  });

  test('a pull down on the list at its top refreshes it once, and a chip far along the horizontal list nested in it is pressed without moving the rows', async ({ screen }) => {
    await openCase(screen, 'list');
    await screen.getByTestId('rows').swipe({ direction: 'up', distance: 0.6 });
    await expect(screen.getByTestId('refreshes')).toHaveText('refreshes: 1');

    const chip = screen.getByRole('button', 'Chip 15');
    await screen.getByTestId('chips').scrollUntilVisible(chip, { direction: 'right' });
    await chip.tap();
    await expect(screen.getByTestId('chip')).toHaveText('chip: Chip 15');
    await expect(screen.getByText('Row 1')).toBeVisible();
    await expect(screen.getByTestId('refreshes')).toHaveText('refreshes: 1');
    await expect(screen.getByTestId('row_presses')).toHaveText('row-presses: 0');
  });

  test('a swipe turns the pager one page, and a tab far along the scrollable tab bar turns it to that page', async ({ screen }) => {
    await openCase(screen, 'pager');
    await expect(screen.getByTestId('page')).toHaveText('page: Overview');
    await screen.getByTestId('pager').swipe({ direction: 'right' });
    await expect(screen.getByTestId('page')).toHaveText('page: Activity');
    await expect(screen.getByRole('tab', 'Activity')).toBeSelected();
    await expect(screen.getByRole('tab', 'Overview')).not.toBeSelected();

    const advanced = screen.getByRole('tab', 'Advanced');
    await screen.getByTestId('tabs').scrollUntilVisible(advanced, { direction: 'right' });
    await advanced.tap();
    await expect(screen.getByTestId('page')).toHaveText('page: Advanced');
    await expect(advanced).toBeSelected();
    await screen.getByRole('button', 'Open advanced').tap();
    await expect(screen.getByTestId('opened')).toHaveText('opened: Advanced');
  });

  test('a toolbar action opens the navigation drawer, an item picked in it closes it, and back closes an open drawer without leaving the case', async ({ screen }) => {
    await openCase(screen, 'pager');
    const state = screen.getByTestId('drawer_state');
    await expect(state).toHaveText('drawer: closed');
    await screen.getByRole('button', 'Open drawer').tap();
    await expect(state).toHaveText('drawer: open');
    await screen.getByText('Archive').tap();
    await expect(screen.getByTestId('drawer_selection')).toHaveText('drawer-selection: archive');
    await expect(state).toHaveText('drawer: closed');

    await screen.getByRole('button', 'Open drawer').tap();
    await expect(state).toHaveText('drawer: open');
    await screen.back();
    await expect(state).toHaveText('drawer: closed');
    await expect(screen.getByTestId('page')).toHaveText('page: Overview');
    await expect(screen.getByTestId('opened')).toHaveText('opened: none');
  });

  test('the message of a toast is on the screen while the toast shows', async ({ context, screen }) => {
    await openCase(screen, 'dialogs');
    await screen.getByTestId('show_toast').tap();
    knownGap(context, {
      android: 'a Toast on the screen has no node in the tree: the system draws it in a window of its own, so getByText on its message matches nothing while it shows',
    });
    await expect(screen.getByText('Saved to drafts')).toBeVisible();
    await expect(screen.getByTestId('toasts')).toHaveText('toasts: 1');
  });

  test('a SeekBar reads its progress as its value', async ({ context, screen }) => {
    await openCase(screen, 'form');
    await expect(screen.getByTestId('volume')).toHaveText('volume: 30');
    knownGap(context, {
      android: 'a SeekBar is observed with an empty value: its progress is not read, so toHaveValue has nothing to match',
    });
    await expect(screen.getByTestId('volume_seekbar')).toHaveValue('30');
  });

  test('the overflow button of a toolbar reads as a button and opens its menu', async ({ context, screen }) => {
    await openCase(screen, 'dialogs');
    knownGap(context, {
      android: 'the overflow button of a toolbar, a clickable ImageView, is observed as an image, so getByRole with button does not match it',
    });
    await expect(screen.getByLabel('More options')).toHaveRole('button');
    await screen.getByRole('button', 'More options').tap();
    await screen.getByText('Refresh').tap();
    await expect(screen.getByTestId('overflow_result')).toHaveText('overflow-result: refresh');
  });

  test('a text field keeps the name its hint gives it once it holds a value', async ({ context, screen }) => {
    await openCase(screen, 'form');
    const name = screen.getByTestId('name_field');
    await expect(name).toHaveAccessibleName('Name');
    await name.fill('Ada');
    await expect(name).toHaveValue('Ada');
    knownGap(context, {
      android: 'a text field that holds text is named by that text: the hint that named it while it was empty is gone, so getByLabel with the hint stops matching once the field is filled',
    });
    await expect(name).toHaveAccessibleName('Name');
    await expect(screen.getByLabel('Name')).toHaveValue('Ada');
  });

  test('a tap on the still button of the motion case counts once while progress indicators, an endless animation, a text rewritten every frame, and a gliding button run around it', async ({ screen }) => {
    await openCase(screen, 'motion');
    await expectMoving(screen.getByTestId('glider'));
    await expectChanging(screen.getByTestId('frame'));
    await screen.getByTestId('motion_button').tap();
    await expect(screen.getByTestId('motion_presses')).toHaveText('motion-presses: 1');
    await expect(screen.getByTestId('glider_presses')).toHaveText('glider-presses: 0');
    await expect(screen.getByTestId('track_presses')).toHaveText('track-presses: 0');
    await expect(screen.getByTestId('motion')).toHaveText('motion: on');
  });

  test('a status line of the motion case reads its text on the first try while everything animates', { timeout: 30_000 }, async ({ screen }) => {
    await openCase(screen, 'motion');
    await expectMoving(screen.getByTestId('glider'));
    expect(await screen.getByTestId('motion').textContent()).toBe('motion: on');
  });

  test('five taps on the still button of the motion case with everything animating take at most 2.5 seconds longer than the same taps with motion off', async ({ context, screen }) => {
    await openCase(screen, 'motion');
    const button = screen.getByTestId('motion_button');
    const toggle = screen.getByTestId('motion_toggle');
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
    await expect(screen.getByTestId('motion_presses')).toHaveText('motion-presses: 10');
    await expect(screen.getByTestId('glider_presses')).toHaveText('glider-presses: 0');
    await expect(screen.getByTestId('track_presses')).toHaveText('track-presses: 0');
    const waited = 'the animations keep the screen changing, so every tap waited out the 1.5 second transition window';
    knownGap(context, {
      androidEmulator: `${waited}: five taps took 8.7 to 9.0 seconds with motion on and 2.7 to 2.8 seconds with it off`,
      androidDevice: `${waited}: five taps took 8.9 to 11.6 seconds with motion on and 2.9 to 6.1 seconds with it off`,
    });
    expect(moving).toBeLessThanOrEqual(still + 2_500);
  });

  test('a tap on the button that glides along its track in the motion case presses it once and never the track', async ({ context, screen }) => {
    flakyGap(context, {
      androidEmulator: 'on a slow emulator the tap went to where the button was when it was read and landed on the track; passed 1 of 2 runs on the CI emulator and 3 of 3 on the lab one',
    });
    await openCase(screen, 'motion');
    const glider = screen.getByTestId('glider');
    await expectMoving(glider);
    await glider.tap();
    await expect(screen.getByTestId('glider_presses')).toHaveText('glider-presses: 1');
    await expect(screen.getByTestId('track_presses')).toHaveText('track-presses: 0');
    await expect(screen.getByTestId('motion_presses')).toHaveText('motion-presses: 0');
  });
});
