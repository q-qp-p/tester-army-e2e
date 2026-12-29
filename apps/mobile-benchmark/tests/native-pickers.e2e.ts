import type { Locator } from 'e2e';
import { QUICK, attempt, expect, knownGap, openScenario, test } from './fixtures.ts';

type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>;

const REFUSAL = { timeout: 5_000 };
const WHEEL_ROW = 34;
const POPOVER_ALONE = { iosDevice: 'while the popover is open the screen reads as the popover alone, so the value shown behind it cannot be read' };

async function boxOf(locator: Locator, name: string): Promise<Box> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (box === null) throw new Error(`${name} has no box`);
  return box;
}

async function tapRowBelow(wheel: Locator): Promise<void> {
  const box = await boxOf(wheel, 'the wheel');
  await wheel.tap({ position: { x: box.width / 2, y: box.height / 2 + WHEEL_ROW } });
}

test.describe('native pickers', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Native Pickers');
  });

  test('a tap on day 20 of the inline calendar sets the date to 2026-01-20', { platforms: ['ios'] }, async ({ screen }) => {
    await screen.getByTestId('display-inline').tap();
    await screen.getByText('20').tap();
    await expect(screen.getByTestId('date')).toHaveText('date: 2026-01-20');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('choosing day 20 in the popover of the compact date picker sets the date to 2026-01-20', { platforms: ['ios'] }, async ({ context, screen }) => {
    await screen.getByRole('button', 'Date Picker').tap();
    await screen.getByText('20').tap();
    knownGap(context, POPOVER_ALONE);
    await expect(screen.getByTestId('date')).toHaveText('date: 2026-01-20');
    await expect(screen.getByTestId('date-changes')).toHaveText('date-changes: 1');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('a tap on the dismiss region around the open date popover closes it and presses nothing behind it', { platforms: ['ios'] }, async ({ context, screen }) => {
    await screen.getByRole('button', 'Date Picker').tap();
    const dismiss = screen.getByRole('button', 'dismiss popup');
    await expect(dismiss).toBeVisible();
    const tapped = await attempt(dismiss.tap(REFUSAL));
    knownGap(context, {
      ios: 'the tap on the dismiss region is refused as covered by the popover that sits in its middle',
    });
    expect(tapped).toBe('done');
    await expect(dismiss).toHaveCount(0);
    await expect(screen.getByTestId('date')).toHaveText('date: 2026-01-15');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
    await screen.getByTestId('behind-pad').tap();
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 1');
  });

  test('a tap on the row below the selected day of the date wheels moves the date one day forward', { platforms: ['ios'] }, async ({ screen }) => {
    await screen.getByTestId('display-spinner').tap();
    await tapRowBelow(screen.getByDisplayValue('15'));
    await expect(screen.getByTestId('date')).toHaveText('date: 2026-01-16');
  });

  test('a tap on the row below the selected minute in the popover of the compact time picker moves the time one minute forward', { platforms: ['ios'] }, async ({ context, screen }) => {
    await screen.getByTestId('tab-time').tap();
    await screen.getByRole('button', 'Time Picker').tap();
    await tapRowBelow(screen.getByDisplayValue(/minutes$/));
    knownGap(context, POPOVER_ALONE);
    await expect(screen.getByTestId('time')).toHaveText('time: 09:01');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('a swipe that runs the select wheel to its end selects the last of eight options', { platforms: ['ios'] }, async ({ screen }) => {
    await screen.getByTestId('tab-select').tap();
    await screen.getByDisplayValue('Earth').swipe({ direction: 'down', distance: 1 });
    await expect(screen.getByTestId('wheel-planet')).toHaveText('wheel-planet: neptune');
  });

  test('choosing day 20 in the calendar dialog and confirming sets the date to 2026-01-20', { platforms: ['android'] }, async ({ screen }) => {
    await screen.getByTestId('open-date-default').tap();
    await screen.getByText('20').tap();
    await screen.getByRole('button', 'OK').tap();
    await expect(screen.getByTestId('date')).toHaveText('date: 2026-01-20');
    await expect(screen.getByTestId('date-changes')).toHaveText('date-changes: 1');
    await expect(screen.getByTestId('date-dismissals')).toHaveText('date-dismissals: 0');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('stepping the day spinner of the date dialog once and confirming moves the date one day forward', { platforms: ['android'] }, async ({ screen }) => {
    await screen.getByTestId('open-date-spinner').tap();
    await screen.getByRole('button', '16').tap();
    await expect(screen.getByDisplayValue('16')).toBeVisible();
    await screen.getByRole('button', 'OK').tap();
    await expect(screen.getByTestId('date')).toHaveText('date: 2026-01-16');
    await expect(screen.getByTestId('date-changes')).toHaveText('date-changes: 1');
  });

  test('choosing hour 10 and minute 30 on the clock dialog and confirming sets the time to 10:30', { platforms: ['android'] }, async ({ screen }) => {
    await screen.getByTestId('tab-time').tap();
    await screen.getByTestId('open-time-default').tap();
    await screen.getByLabel('10').tap();
    await screen.getByLabel('30').tap();
    await screen.getByRole('button', 'OK').tap();
    await expect(screen.getByTestId('time')).toHaveText('time: 10:30');
    await expect(screen.getByTestId('time-changes')).toHaveText('time-changes: 1');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('choosing the last of eight options in the select dialog selects it for that select only', { platforms: ['android'] }, async ({ screen }) => {
    await screen.getByTestId('tab-select').tap();
    await screen.getByTestId('planet-dialog').tap();
    await screen.getByText('Neptune').tap();
    await expect(screen.getByTestId('dialog-planet')).toHaveText('dialog-planet: neptune');
    await expect(screen.getByTestId('dropdown-planet')).toHaveText('dropdown-planet: earth');
    await expect(screen.getByTestId('select-changes')).toHaveText('select-changes: 1');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('choosing an option in the select dropdown selects it for that select only', { platforms: ['android'] }, async ({ screen }) => {
    await screen.getByTestId('tab-select').tap();
    await screen.getByTestId('planet-dropdown').tap();
    await screen.getByText('Mars').tap();
    await expect(screen.getByTestId('dropdown-planet')).toHaveText('dropdown-planet: mars');
    await expect(screen.getByTestId('dialog-planet')).toHaveText('dialog-planet: earth');
    await expect(screen.getByTestId('select-changes')).toHaveText('select-changes: 1');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('a tap outside the open select dropdown closes it without choosing and presses nothing behind it', { platforms: ['android'] }, async ({ context, screen }) => {
    await screen.getByTestId('tab-select').tap();
    await screen.getByTestId('planet-dropdown').tap();
    await expect(screen.getByText('Neptune')).toBeVisible();
    const tapped = await attempt(screen.getByTestId('behind-pad').tap(REFUSAL));
    knownGap(context, {
      android: 'while the dropdown is open the tree lists only its popup window, so the pad beside it cannot be found',
    });
    expect(tapped).toBe('done');
    await expect(screen.getByText('Neptune')).toHaveCount(0);
    await expect(screen.getByTestId('dropdown-planet')).toHaveText('dropdown-planet: earth');
    await expect(screen.getByTestId('select-changes')).toHaveText('select-changes: 0');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('a tap at 30% of the slider track sets the level to 30', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-range').tap();
    const slider = screen.getByTestId('level-slider');
    const track = await boxOf(slider, 'level-slider');
    await slider.tap({ position: { x: track.width * 0.3, y: track.height / 2 } });
    await expect(screen.getByTestId('level')).toHaveText('level: 30');
  });

  test('a drag of the slider thumb from the middle to the left end sets the level to 0 in one slide', async ({ screen }) => {
    await screen.getByTestId('tab-range').tap();
    await expect(screen.getByTestId('level')).toHaveText('level: 50');
    const track = await boxOf(screen.getByTestId('level-slider'), 'level-slider');
    const y = track.y + track.height / 2;
    await screen.swipe({ from: { x: track.x + track.width / 2, y }, to: { x: track.x + 1, y } });
    await expect(screen.getByTestId('level')).toHaveText('level: 0');
    await expect(screen.getByTestId('slides')).toHaveText('slides: 1');
  });

  test('a tap on the last segment selects it with one change', async ({ context, screen }) => {
    await screen.getByTestId('tab-range').tap();
    await expect(screen.getByTestId('size')).toHaveText('size: mid');
    const high = context.platform === 'ios' ? screen.getByRole('tab', 'High') : screen.getByText('High');
    await high.tap();
    await expect(screen.getByTestId('size')).toHaveText('size: high');
    await expect(screen.getByTestId('size-changes')).toHaveText('size-changes: 1');
  });

  test('a tap on the switch turns it on with one toggle and reads as checked', async ({ screen }) => {
    await screen.getByTestId('tab-range').tap();
    const alerts = screen.getByTestId('alerts-switch');
    await expect(alerts).not.toBeChecked();
    await alerts.tap();
    await expect(screen.getByTestId('alerts')).toHaveText('alerts: on');
    await expect(screen.getByTestId('alert-toggles')).toHaveText('alert-toggles: 1');
    await expect(alerts).toBeChecked();
  });
});
