import type { Locator, Screen } from 'e2e';
import { attempt, expect, expectChanging, expectMoving, flakyGap, knownGap, openScenario, outcome, QUICK, test } from './fixtures.ts';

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

test.describe('native uikit', { platforms: ['ios'] }, () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Native UIKit');
  });

  test('values set on the UIKit controls read with native roles and states, and come back to React Native when Done closes the screen', async ({ screen }) => {
    await openCase(screen, 'controls');
    const name = screen.getByTestId('name-field');
    await name.fill('Ada Lovelace');
    await name.press('Enter');

    const wifi = screen.getByTestId('wifi-switch');
    await expect(wifi).toHaveRole('switch');
    await expect(wifi).toHaveAccessibleName('Wi-Fi');
    await expect(wifi).not.toBeChecked();
    await wifi.check();
    await expect(wifi).toBeChecked();

    const range = screen.getByTestId('range-control');
    await expect(range).toHaveRole('tablist');
    await expect(range.getByRole('tab', 'Day')).toBeSelected();
    await range.getByRole('tab', 'Week').tap();
    await expect(range.getByRole('tab', 'Week')).toBeSelected();
    await expect(range.getByRole('tab', 'Day')).not.toBeSelected();

    const copies = screen.getByTestId('copies-stepper');
    await expect(copies).toHaveRole('spinbutton');
    await expect(copies).toHaveAccessibleName('Copies');
    await screen.getByRole('button', 'Copies, Increment').tap();
    await expect(screen.getByTestId('copies')).toHaveText('copies: 2');

    const brightness = screen.getByTestId('brightness-slider');
    await expect(brightness).toHaveRole('slider');
    await expect(brightness).toHaveAccessibleName('Brightness');
    await expect(brightness).toHaveValue('50%');
    const track = await boxOf(brightness, 'brightness-slider');
    const y = track.y + track.height / 2;
    await screen.swipe({ from: { x: track.x + track.width / 2, y }, to: { x: '99%', y }, duration: 500 });
    await expect(brightness).toHaveValue('100%');

    await screen.back();
    await screen.getByTestId('native-done').tap();
    await expect(screen.getByTestId('native-status')).toHaveText('native-status: closed');
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: done');
    await expect(screen.getByTestId('value-name')).toHaveText('name: Ada Lovelace');
    await expect(screen.getByTestId('value-wifi')).toHaveText('wifi: on');
    await expect(screen.getByTestId('value-range')).toHaveText('range: week');
    await expect(screen.getByTestId('value-copies')).toHaveText('copies: 2');
    await expect(screen.getByTestId('value-brightness')).toHaveText('brightness: 100');
    await expect(screen.getByTestId('value-due')).toHaveText('due: 2026-01-15');
    await expect(screen.getByTestId('native-opens')).toHaveText('native-opens: 1');
  });

  test('Cancel closes the UIKit screen and reports none of the values set there', async ({ screen }) => {
    await openCase(screen, 'controls');
    await screen.getByTestId('wifi-switch').check();
    await expect(screen.getByTestId('wifi')).toHaveText('wifi: on');
    await screen.back();
    await screen.getByTestId('native-cancel').tap();
    await expect(screen.getByTestId('native-status')).toHaveText('native-status: closed');
    await expect(screen.getByTestId('closed-by')).toHaveText('closed-by: cancel');
    await expect(screen.getByTestId(/^value-/)).toHaveCount(0);
  });

  test('an option of a pop-up button becomes its title, and a tap below a wheel selection moves the wheel one row', async ({ screen }) => {
    await openCase(screen, 'controls');
    const priority = screen.getByTestId('priority-button');
    await expect(priority).toHaveAccessibleName('Normal');
    await priority.tap();
    await expect(screen.getByRole('listitem').getByRole('button', 'Normal')).toBeSelected();
    await screen.getByRole('button', 'Low').tap();
    await expect(priority).toHaveAccessibleName('Low');
    await expect(screen.getByTestId('priority')).toHaveText('priority: low');

    const wheel = screen.getByTestId('size-wheel');
    await expect(wheel.getByDisplayValue('M')).toBeVisible();
    const box = await boxOf(wheel, 'size-wheel');
    await wheel.tap({ position: { x: box.width / 2, y: box.height / 2 + 34 } });
    await expect(screen.getByTestId('size')).toHaveText('size: l');
    await expect(wheel.getByDisplayValue('L')).toBeVisible();
    await expect(screen.getByTestId('priority')).toHaveText('priority: low');
  });

  test('a tap on a compact date picker opens its calendar, and the day tapped there becomes the due date', async ({ context, screen }) => {
    await openCase(screen, 'controls');
    await screen.getByTestId('due-date').getByRole('button', 'Date Picker').tap();
    const day = screen.getByLabel(/(January 20|20 January)$/);
    knownGap(context, {
      ios: 'the tap goes to the middle of the date picker, left of the date it shows, and is reported done with no calendar open',
    });
    await expect(day).toBeVisible(REFUSAL);
    await day.tap();
    await expect(screen.getByTestId('due')).toHaveText('due: 2026-01-20');
  });

  test('a scroll to row 150 of 300 brings it into reach, and its detail button reports that row without selecting it', async ({ screen }) => {
    await openCase(screen, 'table');
    await screen.getByTestId('row-3').tap();
    await expect(screen.getByTestId('selected')).toHaveText('selected: row-3');
    const row = screen.getByTestId('row-150');
    await screen.scrollUntilVisible(row, { distance: 0.5, timeout: 100_000 });
    await row.getByRole('button', 'More Info').tap();
    await expect(screen.getByTestId('detail')).toHaveText('detail: row-150');
    await expect(screen.getByTestId('detail-taps')).toHaveText('detail-taps: 1');
    await expect(screen.getByTestId('selected')).toHaveText('selected: row-3');
    await expect(screen.getByTestId('row-taps')).toHaveText('row-taps: 1');
  });

  test('a table row swiped from either edge shows that edge\'s actions, and a swipe across the whole row deletes it', async ({ screen }) => {
    await openCase(screen, 'table');
    await screen.getByTestId('row-4').swipe({ direction: 'right' });
    await expect(screen.getByRole('button', 'Delete')).toBeVisible();
    await screen.getByRole('button', 'Flag').tap();
    await expect(screen.getByTestId('swipe-action')).toHaveText('swipe-action: flag row-4');
    await screen.getByTestId('row-2').swipe({ direction: 'left' });
    await screen.getByRole('button', 'Pin').tap();
    await expect(screen.getByTestId('swipe-action')).toHaveText('swipe-action: pin row-2');
    await expect(screen.getByTestId('rows-left')).toHaveText('rows-left: 300');

    const row = await boxOf(screen.getByTestId('row-6'), 'row 6');
    const y = row.y + row.height / 2;
    await screen.swipe({ from: { x: row.x + row.width - 8, y }, to: { x: row.x + 4, y }, duration: 300 });
    await expect(screen.getByTestId('swipe-action')).toHaveText('swipe-action: delete row-6');
    await expect(screen.getByTestId('rows-left')).toHaveText('rows-left: 299');
    await expect(screen.getByTestId('row-6')).toHaveCount(0);
    await expect(screen.getByTestId('row-5')).toBeVisible();
    await expect(screen.getByTestId('row-7')).toBeVisible();
    await expect(screen.getByTestId('row-taps')).toHaveText('row-taps: 0');
  });

  test('a shelf scrolled sideways and a shelf scrolled down to each bring a far cell into reach, and each cell counts its own taps', async ({ context, screen }) => {
    await openCase(screen, 'collection');
    const near = screen.getByTestId('cell-1-2');
    knownGap(context, { iosDevice: 'the tap on a cell of the first shelf is refused as covered by an unnamed element' });
    expect(await outcome(near.tap())).toBe('done');
    await near.tap();
    await expect(screen.getByTestId('taps-1-2')).toHaveText('taps: 2');

    const far = screen.getByTestId('cell-2-9');
    await screen.scrollUntilVisible(far, { direction: 'right' });
    await far.tap();
    await expect(screen.getByTestId('last-cell')).toHaveText('last-cell: 2-9');
    await expect(screen.getByTestId('taps-2-9')).toHaveText('taps: 1');

    const last = screen.getByTestId('cell-6-1');
    await screen.scrollUntilVisible(last);
    await last.tap();
    await expect(screen.getByTestId('last-cell')).toHaveText('last-cell: 6-1');
    await expect(screen.getByTestId('last-cell-taps')).toHaveText('last-cell-taps: 1');
    await expect(screen.getByTestId('total-taps')).toHaveText('total-taps: 4');
  });

  test('an alert field and an action sheet take their touches while the button behind them is refused, and a tap outside the sheet cancels it', async ({ screen }) => {
    await openCase(screen, 'alerts');
    await screen.getByTestId('open-rename').tap();
    const alert = prompt(screen, 'alert', 'Rename file');
    await screen.getByTestId('rename-field').fill('Budget');
    const behindAlert = await attempt(screen.getByTestId('behind-button').tap(REFUSAL));
    await alert.getByRole('button', 'Rename').tap();
    await expect(screen.getByTestId('renamed-to')).toHaveText('renamed-to: Budget');

    await screen.getByTestId('open-action-sheet').tap();
    const sheet = prompt(screen, 'dialog', 'Delete this draft?');
    const behindSheet = await attempt(screen.getByTestId('behind-button').tap(REFUSAL));
    await sheet.getByRole('button', 'Archive').tap();
    await expect(screen.getByTestId('sheet-choice')).toHaveText('sheet-choice: archive');

    await screen.getByTestId('open-action-sheet').tap();
    await expect(sheet).toBeVisible();
    await screen.getByTestId('PopoverDismissRegion').tap({ position: { x: 20, y: 80 } });
    await expect(screen.getByTestId('sheet-choice')).toHaveText('sheet-choice: cancel');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
    expect([behindAlert, behindSheet]).toEqual(['refused', 'refused']);
  });

  test('an alert reads as an alert named after its title', async ({ context, screen }) => {
    await openCase(screen, 'alerts');
    await screen.getByTestId('open-rename').tap();
    await expect(prompt(screen, 'alert', 'Rename file')).toBeVisible();
    knownGap(context, { iosSimulator: 'on a simulator the alert reads as a group, on iOS 26 and iOS 27; a physical iPhone reads it as an alert' });
    await expect(screen.getByRole('alert', 'Rename file')).toBeVisible(REFUSAL);
  });

  test('dismissing an action sheet cancels it and chooses none of its actions', async ({ context, screen }) => {
    await openCase(screen, 'alerts');
    await screen.getByTestId('open-action-sheet').tap();
    await expect(prompt(screen, 'dialog', 'Delete this draft?')).toBeVisible();
    const dismissed = await outcome(context.alert('dismiss'));
    if (dismissed === 'done') await expect(screen.getByTestId('sheet-choice')).toHaveText('sheet-choice: cancel');
    else expect(dismissed).toContain('alert dismiss recognized no button label');
    knownGap(context, {
      ios: 'context.alert dismiss finds no button to press in a sheet that shows no Cancel button, and fails',
    });
    expect(dismissed).toBe('done');
  });

  test('a long press on a view opens its context menu, and the item chosen reports once without tapping the view', async ({ screen }) => {
    await openCase(screen, 'alerts');
    const card = screen.getByTestId('context-card');
    await card.tap();
    await expect(screen.getByTestId('card-taps')).toHaveText('card-taps: 1');
    await card.longPress();
    await screen.getByRole('button', 'Share').tap();
    await expect(screen.getByTestId('context-choice')).toHaveText('context-choice: share');
    await expect(screen.getByTestId('card-taps')).toHaveText('card-taps: 1');
  });

  test('a page sheet keeps the button behind it out of reach, grows when dragged by its grabber, and once dismissed by a tap outside that button takes a tap', async ({ screen }) => {
    await openCase(screen, 'presentation');
    await screen.getByTestId('open-sheet').tap();
    await expect(screen.getByTestId('sheet-detent')).toHaveText('sheet-detent: medium');
    const grabber = screen.getByRole('button', 'Sheet Grabber');
    await expect(grabber).toHaveValue('Half screen');
    const behind = await attempt(screen.getByTestId('behind-button').tap(REFUSAL));
    const handle = await boxOf(grabber, 'sheet grabber');
    const x = handle.x + handle.width / 2;
    await screen.swipe({ from: { x, y: handle.y + handle.height / 2 }, to: { x, y: 100 }, duration: 600 });
    await expect(screen.getByTestId('sheet-detent')).toHaveText('sheet-detent: large');
    await expect(grabber).toHaveValue('Expanded');
    await screen.getByTestId('close-sheet').tap();
    await expect(screen.getByTestId('sheet-closed-by')).toHaveText('sheet-closed-by: button');

    await screen.getByTestId('open-sheet').tap();
    await expect(screen.getByTestId('sheet-detent')).toHaveText('sheet-detent: medium');
    await screen.getByTestId('PopoverDismissRegion').tap({ position: { x: 200, y: 120 } });
    await expect(screen.getByTestId('sheet-closed-by')).toHaveText('sheet-closed-by: outside');
    await screen.getByTestId('behind-button').tap();
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 1');
    expect(behind).toBe('refused');
  });

  test('a page sheet swiped down as soon as it has opened is dismissed', async ({ context, screen }) => {
    await openCase(screen, 'presentation');
    await screen.getByTestId('open-sheet').tap();
    const title = await boxOf(screen.getByText('Delivery options'), 'sheet title');
    const x = title.x + title.width / 2;
    await screen.swipe({ from: { x, y: title.y + title.height / 2 }, to: { x, y: '96%' }, duration: 300 });
    knownGap(context, {
      iosSimulator: 'the swipe that starts right after the sheet opens is reported done and the sheet stays open',
    });
    await expect(screen.getByTestId('sheet-closed-by')).toHaveText('sheet-closed-by: outside');
  });

  test('a popover option is chosen while the button behind the popover is refused', async ({ screen }) => {
    await openCase(screen, 'presentation');
    await screen.getByTestId('open-popover').tap();
    await expect(screen.getByTestId('popover-medium')).toBeVisible();
    const behind = await attempt(screen.getByTestId('behind-button').tap(REFUSAL));
    await screen.getByTestId('popover-large').tap();
    await expect(screen.getByTestId('popover-choice')).toHaveText('popover-choice: large');
    await expect(screen.getByTestId('popover-medium')).toHaveCount(0);
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
    expect(behind).toBe('refused');
  });

  test('a pushed screen names its back button after the long title of the screen before it, and that button returns there', async ({ screen }) => {
    await openCase(screen, 'presentation');
    await screen.getByTestId('open-detail').tap();
    await expect(screen.getByTestId('detail-status')).toHaveText('detail-status: pending');
    await screen.getByTestId('mark-reviewed').tap();
    await expect(screen.getByTestId('detail-status')).toHaveText('detail-status: reviewed');
    const back = screen.getByTestId('BackButton');
    await expect(back).toHaveAccessibleName(/^(Sheets, popovers, and pushed screens|Back)$/);
    await back.tap();
    await expect(screen.getByTestId('returns')).toHaveText('returns: 1');
    await expect(screen.getByTestId('detail-visits')).toHaveText('detail-visits: 1');
    await expect(screen.getByTestId('reviewed')).toHaveText('reviewed: yes');
  });

  test('row 150 of 300 is reached by a scroll with the default step, and its detail button takes the tap', async ({ context, screen }) => {
    flakyGap(context, {
      ios: 'the scroll stops with row 150 under the floating search bar in most runs, and the tap on its detail button is then refused as not hittable, 1 of 5 runs pass',
    });
    await openCase(screen, 'table');
    const row = screen.getByTestId('row-150');
    await screen.scrollUntilVisible(row, { timeout: 90_000 });
    expect(await outcome(row.getByRole('button', 'More Info').tap(REFUSAL))).toBe('done');
    await expect(screen.getByTestId('detail')).toHaveText('detail: row-150');
    await expect(screen.getByTestId('row-taps')).toHaveText('row-taps: 0');
  });

  test('a cell that the right edge of the screen cuts off takes a tap', async ({ context, screen }) => {
    await openCase(screen, 'collection');
    const cell = screen.getByTestId('cell-1-3');
    const whole = await boxOf(screen.getByTestId('cell-1-2'), 'cell-1-2');
    const cut = await boxOf(cell, 'cell-1-3');
    expect(cut.width).toBeLessThan(whole.width);
    knownGap(context, {
      iosSimulator: 'the tap is refused: the cell reads as covered by its own title label',
    });
    expect(await outcome(cell.tap(REFUSAL))).toBe('done');
    await expect(screen.getByTestId('last-cell')).toHaveText('last-cell: 1-3');
    await expect(screen.getByTestId('total-taps')).toHaveText('total-taps: 1');
  });

  test('a tap on a still button counts once while an activity indicator, a layer animation, a repeating view animation, and a label rewritten every frame run beside it', QUICK, async ({ screen }) => {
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
      iosSimulator: `${waited}: five taps took 8.1 seconds with the animations running and 2.5 seconds with them stopped`,
      iosDevice: `${waited}: five taps took 11.1 seconds with the animations running and 5.8 seconds with them stopped`,
    });
    expect(moving).toBeLessThanOrEqual(still + 2_500);
  });

  test('a tap on a button that never stops gliding along its track presses it once and never the track', async ({ screen }) => {
    await openCase(screen, 'motion');
    const glider = screen.getByTestId('glider');
    await expectMoving(glider);
    await glider.tap();
    await expect(screen.getByTestId('glider-presses')).toHaveText('glider-presses: 1');
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 0');
  });
});
