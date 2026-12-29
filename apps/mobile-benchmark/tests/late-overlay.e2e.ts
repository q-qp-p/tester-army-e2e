import { attempt, expect, flakyGap, knownGap, openScenario, outcome, QUICK, test } from './fixtures.ts';

const REFUSAL = { timeout: 5_000 };

const LATE_PROMPT = {
  iosSimulator:
    'the driver gives a system prompt two seconds to be pressed and confirmed, and one that shows 1.2 seconds after the tap leaves a slow host too little of them: the call fails after pressing the button, or with the runner watchdog; passed 7 of 14 tries on the CI simulator and 16 of 16 on the lab one',
};

test.describe('late overlay', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Late Overlay');
  });

  test('accepting an alert that shows 1200 ms after the tap allows tracking and touches nothing behind it', async ({ context, screen }) => {
    flakyGap(context, LATE_PROMPT);
    await screen.getByTestId('tab-alert').tap();
    await screen.getByTestId('request-tracking').tap();
    knownGap(context, {
      iosDevice: 'context.alert on a physical iPhone times out in the runner when the alert arrives after the call',
    });
    expect(await outcome(context.alert('accept'))).toBe('done');
    await expect(screen.getByTestId('tracking-decision')).toHaveText('tracking-decision: allowed');
    await expect(screen.getByTestId('leaked-touches')).toHaveText('leaked-touches: 0');
  });

  test('dismissing an alert that shows 1200 ms after the tap denies tracking and touches nothing behind it', async ({ context, screen }) => {
    flakyGap(context, LATE_PROMPT);
    await screen.getByTestId('tab-alert').tap();
    await screen.getByTestId('request-tracking').tap();
    knownGap(context, {
      iosDevice: 'context.alert on a physical iPhone times out in the runner when the alert arrives after the call',
    });
    expect(await outcome(context.alert('dismiss'))).toBe('done');
    await expect(screen.getByTestId('tracking-decision')).toHaveText('tracking-decision: denied');
    await expect(screen.getByTestId('leaked-touches')).toHaveText('leaked-touches: 0');
  });

  test('a tap on a button a late sheet is about to cover lands on the button or is refused, and the sheet takes no touch', async ({ context, screen }) => {
    flakyGap(context, {
      iosDevice: 'some runs send the tap after the sheet has slid over the button and still report it as done',
    });
    await screen.getByTestId('tab-sheet').tap();
    await screen.getByTestId('sign-in').tap();
    const tap = await attempt(screen.getByTestId('continue').tap(REFUSAL));
    await expect(screen.getByTestId('signed-in')).toHaveText('signed-in: yes');
    await screen.getByTestId('save-password-not-now').tap();
    await expect(screen.getByTestId('password-choice')).toHaveText('password-choice: not-now');
    await expect(screen.getByTestId('swallowed-taps')).toHaveText('swallowed-taps: 0');
    await expect(screen.getByTestId('continued')).toHaveText(tap === 'done' ? 'continued: yes' : 'continued: no');
  });

  test('a button under a late sheet takes a tap once the sheet is dismissed', async ({ screen }) => {
    await screen.getByTestId('tab-sheet').tap();
    await screen.getByTestId('sign-in').tap();
    const notNow = screen.getByTestId('save-password-not-now');
    await expect(notNow).toBeVisible();
    await notNow.tap();
    await screen.getByTestId('continue').tap();
    await expect(screen.getByTestId('continued')).toHaveText('continued: yes');
    await expect(screen.getByTestId('password-choice')).toHaveText('password-choice: not-now');
    await expect(screen.getByTestId('swallowed-taps')).toHaveText('swallowed-taps: 0');
  });

  test('a tap on a row lands on that row and never on the banner that covers it for a while', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-banner').tap();
    await screen.getByTestId('arm-banner').tap();
    await screen.getByTestId('late-row-3').tap();
    await expect(screen.getByTestId('row-pressed')).toHaveText('row-pressed: late-row-3');
    await expect(screen.getByTestId('banner-presses')).toHaveText('banner-presses: 0');
  });
});
