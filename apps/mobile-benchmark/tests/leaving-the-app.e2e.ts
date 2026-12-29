import type { MobileContext } from '@e2e-dev/mobile';
import { BUILDS, QUICK, SYSTEM_PROMPT_GAP, expect, flakyGap, knownGap, openScenario, outcome, test, unsupported } from './fixtures.ts';

const BENCHMARK = 'dev.e2e.benchmark';
const AWAY = { timeout: 15_000 };
const DEVICE_CLIPBOARD = ['ios'];
const BROWSER_BAR = { iosDevice: 'the tap on the button that closes the system browser sheet is refused as covered by the address field beside it' };
const NO_CLIPBOARD = { iosDevice: 'the host reads and writes the clipboard of a simulator, not of a physical iPhone' };

async function inFront(context: MobileContext): Promise<string | undefined> {
  return (await context.foregroundApp()).bundleId;
}

async function leaveThrough(context: MobileContext, link: 'settings' | 'url'): Promise<void> {
  const { screen } = context;
  await screen.getByTestId('tab-links').tap();
  expect(await outcome(screen.getByTestId(`open-${link}`).tap())).toBe('done');
  if (context.platform === 'ios') {
    await expect(screen.getByTestId('backgrounds')).toHaveText('backgrounds: 1', AWAY);
  } else {
    await expect.poll(() => inFront(context), AWAY).not.toBe(BENCHMARK);
  }
}

async function tripThrough(context: MobileContext, link: 'settings' | 'url', away: () => Promise<void> = async () => {}): Promise<void> {
  let reopened = 'not reopened';
  try {
    await leaveThrough(context, link);
    await away();
  } finally {
    reopened = await outcome(context.app.open());
  }
  expect(reopened).toBe('done');
  await expectOneTrip(context, link);
}

async function backOutOfTheBrowser(context: MobileContext): Promise<void> {
  await expect.poll(() => inFront(context), AWAY).not.toBe(BENCHMARK);
  for (let presses = 0; presses < 3; presses += 1) {
    await context.screen.back();
    const returned = await expect
      .poll(() => inFront(context), { timeout: 4_000 })
      .toBe(BENCHMARK)
      .then(() => true, () => false);
    if (returned) return;
  }
}

async function expectOneTrip(context: MobileContext, link: 'settings' | 'url'): Promise<void> {
  const { screen } = context;
  await expect(screen.getByTestId('foregrounds')).toHaveText('foregrounds: 1');
  await expect(screen.getByTestId('backgrounds')).toHaveText('backgrounds: 1');
  await expect(screen.getByTestId('link-opened')).toHaveText(`link-opened: ${link}`);
}

async function forgetNotificationAnswer(context: MobileContext): Promise<void> {
  if (context.platform === 'android') return context.setPermission('notifications', 'reset');
  await context.app.uninstall();
  await context.app.install(BUILDS.ios);
}

async function allowNotifications(context: MobileContext): Promise<void> {
  const { screen } = context;
  await screen.getByTestId('tab-notify').tap();
  await screen.getByTestId('ask-permission').tap();
  expect(await outcome(context.alert('accept'))).toBe('done');
  await expect(screen.getByTestId('permission')).toHaveText('permission: granted');
}

test.describe('leaving the app', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Leaving The App');
  });

  test('cancelling a sign in session reports it once and gives the app back', async ({ context, screen }) => {
    await screen.getByTestId('open-auth').tap();
    if (context.platform === 'ios') {
      await screen.getByRole('button', 'Continue').tap();
      knownGap(context, BROWSER_BAR);
      expect(await outcome(screen.getByRole('button', 'Cancel').tap(AWAY))).toBe('done');
    } else {
      await backOutOfTheBrowser(context);
    }
    const result = context.platform === 'ios' ? 'cancel' : 'dismiss';
    await expect(screen.getByTestId('auth-result')).toHaveText(`auth-result: ${result}`);
    await expect(screen.getByTestId('auth-returns')).toHaveText('auth-returns: 1');
    await screen.getByTestId('back-in-app').tap();
    await expect(screen.getByTestId('back-presses')).toHaveText('back-presses: 1');
  });

  test('an in-app browser closed by its Done button, or left by the back action on Android, reports once and gives the app back', async ({ context, screen }) => {
    await screen.getByTestId('open-browser').tap();
    if (context.platform === 'ios') {
      knownGap(context, BROWSER_BAR);
      expect(await outcome(screen.getByRole('button', 'Done').tap(AWAY))).toBe('done');
      await expect(screen.getByTestId('browser-result')).toHaveText('browser-result: cancel');
    } else {
      await backOutOfTheBrowser(context);
      await expect(screen.getByTestId('browser-result')).toHaveText('browser-result: opened');
    }
    await expect(screen.getByTestId('browser-returns')).toHaveText('browser-returns: 1');
    await screen.getByTestId('back-in-app').tap();
    await expect(screen.getByTestId('back-presses')).toHaveText('back-presses: 1');
    await expect(screen.getByTestId('auth-returns')).toHaveText('auth-returns: 0');
  });

  test('a link to the settings app sends the app to the background once, and reopening it brings it back once', async ({ context }) => {
    const reported = 'the tap that opens Settings is reported as failed because it left the app and put com.android.settings in front';
    flakyGap(context, {
      androidEmulator: `${reported}; passed 1 of 6 tries on the CI emulator and 0 of 8 on the lab one`,
    });
    knownGap(context, { androidDevice: reported });
    await tripThrough(context, 'settings');
  });

  test('a link to a web page sends the app to the background once, and reopening it brings it back once', async ({ context }) => {
    await tripThrough(context, 'url');
  });

  test('while the browser a link opened is in front, the foreground app is no longer the benchmark', async ({ context }) => {
    await tripThrough(context, 'url', async () => {
      knownGap(context, {
        ios: 'foregroundApp() answers from the session, so it names the benchmark while the browser is in front',
      });
      await expect.poll(() => inFront(context), AWAY).not.toBe(BENCHMARK);
    });
  });

  test('a value the app copies comes back when the app reads the clipboard, and is on the clipboard of a device that can show it', QUICK, async ({ context, screen }) => {
    await screen.getByTestId('tab-clipboard').tap();
    await screen.getByTestId('copy-value').tap();
    await expect(screen.getByTestId('copied')).toHaveText('copied: lab-clip-4821');
    await screen.getByTestId('paste-value').tap();
    await expect(screen.getByTestId('pasted')).toHaveText('pasted: lab-clip-4821');
    await expect(screen.getByTestId('paste-reads')).toHaveText('paste-reads: 1');
    if (!DEVICE_CLIPBOARD.includes(context.platform)) return;
    unsupported(context, NO_CLIPBOARD);
    expect(await context.clipboard()).toBe('lab-clip-4821');
  });

  test('a value put on the clipboard from outside reaches the app once the system allows the paste', { platforms: DEVICE_CLIPBOARD }, async ({ context, screen }) => {
    unsupported(context, NO_CLIPBOARD);
    await context.setClipboard('outside-73');
    await screen.getByTestId('tab-clipboard').tap();
    await screen.getByTestId('paste-value').tap();
    knownGap(context, {
      ios: 'context.alert("accept") recognizes no button of the paste prompt, whose buttons read Allow Paste and Don’t Allow Paste',
    });
    expect(await outcome(context.alert('accept'))).toBe('done');
    await expect(screen.getByTestId('pasted')).toHaveText('pasted: outside-73');
    await expect(screen.getByTestId('paste-reads')).toHaveText('paste-reads: 1');
  });

  test('a press on Allow Paste in the paste prompt lets the app read a value from outside', { platforms: DEVICE_CLIPBOARD }, async ({ context, screen }) => {
    unsupported(context, NO_CLIPBOARD);
    await context.setClipboard('outside-74');
    await screen.getByTestId('tab-clipboard').tap();
    await screen.getByTestId('paste-value').tap();
    await screen.getByRole('button', 'Allow Paste').tap();
    await expect(screen.getByTestId('pasted')).toHaveText('pasted: outside-74');
    await expect(screen.getByTestId('paste-reads')).toHaveText('paste-reads: 1');
  });
});

test.describe('leaving the app for a notification', () => {
  test.beforeEach(async ({ context, platform }) => {
    test.skip(platform === 'ios' && BUILDS.ios === undefined, 'no build to reinstall the app from, which is how iOS forgets the answer');
    flakyGap(context, SYSTEM_PROMPT_GAP);
    await forgetNotificationAnswer(context);
    await openScenario(context, 'Leaving The App');
  });

  test('allowing the system prompt grants notifications, and one scheduled two seconds ahead is received once', async ({ context, screen }) => {
    await allowNotifications(context);
    await screen.getByTestId('schedule-order-7').tap();
    await expect(screen.getByTestId('received')).toHaveText('received: 1', AWAY);
    await expect(screen.getByTestId('last-received')).toHaveText('last-received: order-7');
    await expect(screen.getByTestId('scheduled')).toHaveText('scheduled: 1');
    await expect(screen.getByTestId('opens')).toHaveText('opens: 0');
  });

  test('a press on the banner of a received notification opens that notification once', async ({ context, screen }) => {
    await allowNotifications(context);
    await screen.getByTestId('schedule-order-9').tap();
    await expect(screen.getByTestId('received')).toHaveText('received: 1', AWAY);
    knownGap(context, {
      ios: 'the system draws the banner over the app and the tree lists only the app, so the banner is not found',
      androidEmulator: 'the banner is on screen for five seconds and the tree lists only the app, so the banner is not found',
    });
    await screen.getByText('Lab order-9 is ready').tap();
    await expect(screen.getByTestId('opened')).toHaveText('opened: order-9');
    await expect(screen.getByTestId('opens')).toHaveText('opens: 1');
  });
});
