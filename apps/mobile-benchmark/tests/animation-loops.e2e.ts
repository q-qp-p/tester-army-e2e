import type { MobileScreen } from '@e2e-dev/mobile';
import { QUICK, expect, expectChanging, expectMoving, flakyGap, knownGap, openScenario, outcome, test } from './fixtures.ts';

async function expectStatus(screen: MobileScreen, statuses: Readonly<Record<string, string | number>>): Promise<void> {
  for (const [id, value] of Object.entries(statuses)) {
    await expect(screen.getByTestId(id)).toHaveText(`${id}: ${value}`);
  }
}

test.describe('animation loops', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Animation Loops');
  });

  test('a status reads right on the first try within 10 seconds while a spinner, three kinds of animation, and a text redrawn every frame all run', async ({ screen }) => {
    const since = Date.now();
    expect(await screen.getByTestId('motion').textContent()).toBe('motion: on');
    expect(Date.now() - since).toBeLessThan(10_000);
    await expect(screen.getByTestId('platform-spinner')).toBeVisible();
    await expectMoving(screen.getByTestId('native-loop'));
    await expectMoving(screen.getByTestId('ui-loop'));
    await expectMoving(screen.getByTestId('js-loop'));
    await expectChanging(screen.getByTestId('frame'));
  });

  test('a tap counts once and a fill reaches the field while every kind of loop runs around them', QUICK, async ({ screen }) => {
    await expectMoving(screen.getByTestId('ui-loop'));
    await screen.getByTestId('busy-button').tap();
    await expectStatus(screen, { 'busy-presses': 1, 'backdrop-presses': 0 });
    await screen.getByTestId('busy-input').fill('still looping');
    await expectStatus(screen, { 'busy-echo': 'still looping', 'busy-presses': 1, 'backdrop-presses': 0 });
  });

  test('five taps with every loop running take at most 2.5 seconds longer than the same taps with the loops stopped', async ({ context, screen }) => {
    const button = screen.getByTestId('busy-button');
    const toggle = screen.getByTestId('motion-toggle');
    const fiveTaps = async (): Promise<number> => {
      const since = Date.now();
      for (let tap = 0; tap < 5; tap += 1) await button.tap();
      return Date.now() - since;
    };
    await toggle.tap();
    await expectStatus(screen, { motion: 'off' });
    const still = await fiveTaps();
    await toggle.tap();
    await expectStatus(screen, { motion: 'on' });
    const moving = await fiveTaps();
    await expectMoving(screen.getByTestId('ui-loop'));
    await expectStatus(screen, { 'busy-presses': 10, 'backdrop-presses': 0 });
    const waited = 'the screen never reads as still, so every tap waited out the 1.5 second transition window';
    knownGap(context, {
      iosSimulator: `${waited}: five taps took 8.1 seconds with the loops running and 2.5 seconds with them stopped`,
      iosDevice: `${waited}: five taps took 11.5 seconds with the loops running and 5.9 seconds with them stopped`,
      androidEmulator: `${waited}: five taps took 8.6 to 9.2 seconds with the loops running and 2.8 seconds with them stopped`,
      androidDevice: `${waited}: five taps took 9.1 to 11.4 seconds with the loops running and 3.0 to 6.4 seconds with them stopped`,
    });
    expect(moving).toBeLessThanOrEqual(still + 2_500);
  });

  test('a tap on a button that a transform glides along its track presses it once and never the track', async ({ context, screen }) => {
    const missed = 'the tap went to where the button was when it was read, landed on the track the button had left, and reported done';
    flakyGap(context, { androidEmulator: `${missed}; passed 1 of 5 runs on the CI emulator and 8 of 9 on the lab one` });
    await screen.getByTestId('tab-glider').tap();
    const button = screen.getByTestId('glide-transform');
    await expectMoving(button);
    await button.tap();
    knownGap(context, { iosDevice: missed });
    await expectStatus(screen, { 'transform-presses': 1, 'layout-presses': 0, 'track-presses': 0, 'backdrop-presses': 0 });
  });

  test('a tap on a button that layout glides along its track presses it once and never the track', async ({ context, screen }) => {
    const missed = 'the tap went to where the button was when it was read, landed on the track the button had left, and reported done';
    flakyGap(context, { androidEmulator: `${missed}; passed 17 of 18 runs` });
    await screen.getByTestId('tab-glider').tap();
    const button = screen.getByTestId('glide-layout');
    await expectMoving(button);
    await button.tap();
    knownGap(context, { iosDevice: missed });
    await expectStatus(screen, { 'layout-presses': 1, 'transform-presses': 0, 'track-presses': 0, 'backdrop-presses': 0 });
  });

  test('three taps in a row on a gliding button count 3 and never touch the track', async ({ context, screen }) => {
    flakyGap(context, {
      androidEmulator: 'on a slow emulator a tap went to where the button was when it was read and missed it; passed 0 of 4 runs on the CI emulator and 3 of 3 on the lab one',
    });
    await screen.getByTestId('tab-glider').tap();
    const button = screen.getByTestId('glide-transform');
    await expectMoving(button);
    for (let tap = 0; tap < 3; tap += 1) await button.tap();
    knownGap(context, {
      iosDevice: 'two of the three taps went to where the button was when it was read, landed on the track, and reported done',
    });
    await expectStatus(screen, { 'transform-presses': 3, 'layout-presses': 0, 'track-presses': 0, 'backdrop-presses': 0 });
  });

  test('a tap on Confirm presses it and no other row while a banner above pushes the rows up and down', async ({ context, screen }) => {
    const missed = 'the tap went to where Confirm was when it was read, missed it, and reported done';
    flakyGap(context, {
      android: `${missed}; passed 3 of 5 runs on the emulator and 2 of 5 on the Pixel`,
      iosDevice: `${missed}; passed 1 of 8 runs`,
    });
    await screen.getByTestId('tab-breathing').tap();
    const confirm = screen.getByTestId('breath-row-confirm');
    await expectMoving(confirm);
    await confirm.tap();
    await expectStatus(screen, { 'confirm-presses': 1, 'other-presses': 0, 'backdrop-presses': 0 });
  });

  test('a fill reaches a field that never stops moving up and down', async ({ context, screen }) => {
    const refused = 'the fill aimed at where the field was when it was read, found no editable field at that point, and typed nothing';
    flakyGap(context, { androidDevice: `${refused}, or its touch landed beside the field; passed 1 of 6 runs` });
    await screen.getByTestId('tab-breathing').tap();
    const field = screen.getByTestId('breath-input');
    await expectMoving(field);
    knownGap(context, { iosDevice: refused, androidEmulator: refused });
    expect(await outcome(field.fill('moving field'))).toBe('done');
    await expectStatus(screen, { 'breath-echo': 'moving field', 'confirm-presses': 0, 'other-presses': 0, 'backdrop-presses': 0 });
  });

  test('accepting an alert answers it while the rows behind it keep moving', async ({ context, screen }) => {
    await screen.getByTestId('tab-breathing').tap();
    await expectMoving(screen.getByTestId('breath-row-confirm'));
    await screen.getByTestId('open-alert').tap();
    expect(await outcome(context.alert('accept'))).toBe('done');
    await expectStatus(screen, { 'alert-result': 'accepted', 'confirm-presses': 0, 'other-presses': 0, 'backdrop-presses': 0 });
  });

  test('a tap on the offer of the third slide waits for a carousel that advances every 2.8 seconds and opens offer 3 only', async ({ context, screen }) => {
    const early = 'the tap waited for the button to appear, then went to where it was read while the slide was still coming in';
    flakyGap(context, {
      android: `${early}, landed on the slide beside it, and reported done; passed 4 of 5 runs on the emulator and 1 of 5 on the Pixel`,
      iosSimulator: `${early}, landed beside the button, and reported done; passed 7 of 12 runs`,
    });
    await screen.getByTestId('tab-carousel').tap();
    await expect(screen.getByRole('button', 'Open offer 2')).toBeVisible({ timeout: 10_000 });
    await screen.getByRole('button', 'Open offer 3').tap();
    await expectStatus(screen, { opened: 3, 'backdrop-presses': 0 });
  });

  test('Follow on a named row of a list that re-sorts every 900 ms follows that row only', async ({ context, screen }) => {
    flakyGap(context, {
      iosDevice:
        'the tap went to where the Follow button was when it was read, after the list had re-sorted, followed the row that had taken its place, and reported done; passed 7 of 8 runs',
    });
    await screen.getByTestId('tab-live').tap();
    const follow = screen.getByTestId('follow-dana');
    await expectMoving(follow);
    await follow.tap();
    await expectStatus(screen, { followed: 'dana', 'remount-pressed': 'none', 'backdrop-presses': 0 });
  });

  test('a tap on a row whose view is destroyed and created again every 400 ms presses it once', async ({ screen }) => {
    await screen.getByTestId('tab-live').tap();
    const row = screen.getByTestId('remount-row-3');
    await expectChanging(row);
    await row.tap();
    await expectStatus(screen, { 'remount-pressed': 3, followed: 'none', 'backdrop-presses': 0 });
  });

  test('a row 48 rows down a list whose rows change every 300 ms is scrolled to and pressed', { timeout: 180_000 }, async ({ context, screen }) => {
    const gaveUp =
      'the search found the row after four swipes, then read it as changed on every try to settle it and ended with LOCATOR_NOT_FOUND about 15 seconds into a 90 second budget, with the row on screen';
    flakyGap(context, { ios: `${gaveUp}; passed 1 of 5 runs`, androidEmulator: `${gaveUp}; passed 3 of 5 runs` });
    await screen.getByTestId('tab-scroll').tap();
    await expectChanging(screen.getByTestId('scroll-row-1'));
    const row = screen.getByTestId('scroll-row-48');
    await screen.getByTestId('pulse-list').scrollUntilVisible(row, { direction: 'down', timeout: 90_000 });
    await row.tap();
    await expectStatus(screen, { 'scroll-pressed': 48, 'backdrop-presses': 0 });
  });

  test('scrollTo reaches the end of a list whose rows change every 300 ms', async ({ context, screen }) => {
    const dragging = 'the rows changing on their own read as movement, so scrollTo never saw the end and kept dragging until its 30 seconds ran out';
    await screen.getByTestId('tab-scroll').tap();
    await expectChanging(screen.getByTestId('scroll-row-1'));
    knownGap(context, { ios: dragging, android: dragging });
    expect(await outcome(screen.getByTestId('pulse-list').scrollTo('bottom'))).toBe('done');
    await expect(screen.getByTestId('end-marker')).toBeInViewport();
    await expectStatus(screen, { 'scroll-pressed': 'none', 'backdrop-presses': 0 });
  });

  test('a search for a row the list does not have ends with LOCATOR_NOT_FOUND within a minute instead of scrolling forever', { timeout: 180_000 }, async ({ context, screen }) => {
    flakyGap(context, {
      android:
        'when the budget ran out during the check that the screen stopped moving, the search ended with ACTION_FAILED "operation timed out" instead of LOCATOR_NOT_FOUND; passed 12 of 14 runs on the emulator and 4 of 5 on the Pixel',
    });
    await screen.getByTestId('tab-scroll').tap();
    await expectChanging(screen.getByTestId('scroll-row-1'));
    const since = Date.now();
    const failure = await screen
      .getByTestId('pulse-list')
      .scrollUntilVisible(screen.getByTestId('scroll-row-61'), { direction: 'down', timeout: 30_000 })
      .then(
        () => 'found',
        (error: unknown) => (error as { code?: string }).code,
      );
    expect(failure).toBe('LOCATOR_NOT_FOUND');
    expect(Date.now() - since).toBeLessThan(60_000);
    await expectStatus(screen, { 'scroll-pressed': 'none', 'backdrop-presses': 0 });
  });

  test('three taps on a button that a cover hides for 1.2 seconds of every 3 count 3, and the cover takes none', async ({ screen }) => {
    await screen.getByTestId('tab-overlay').tap();
    await expect(screen.getByTestId('sync-cover')).toBeVisible({ timeout: 10_000 });
    const button = screen.getByTestId('under-cover');
    for (let tap = 0; tap < 3; tap += 1) await button.tap();
    await expectStatus(screen, { 'under-presses': 3, 'cover-presses': 0, 'backdrop-presses': 0 });
  });
});
