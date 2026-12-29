import type { MobileScreen } from '@e2e-dev/mobile';
import { attempt, expect, knownGap, openScenario, QUICK, test } from './fixtures.ts';

const REFUSAL = { timeout: 5_000 };
const ANDROID_EDGE_PAST_THE_BACK_GESTURE = 40;

async function openDrawer(screen: MobileScreen): Promise<void> {
  await screen.getByLabel('Show navigation menu').tap();
  await expect(screen.getByTestId('panel-drawer-opens')).toHaveText('panel-drawer-opens: 1');
}

async function expectClosedOverUntouchedContent(screen: MobileScreen): Promise<void> {
  await expect(screen.getByTestId('drawer')).toHaveText('drawer: closed');
  await expect(screen.getByTestId('drawer-opens')).toHaveText('drawer-opens: 1');
  await expect(screen.getByTestId('content-presses')).toHaveText('content-presses: 0');
}

test.describe('drawer and tabs', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Drawer And Tabs');
  });

  test('the header button opens the drawer, and choosing an item closes it and shows that screen', QUICK, async ({ screen }) => {
    await openDrawer(screen);
    await screen.getByTestId('drawer-item-sections').tap();
    await expect(screen.getByTestId('focused-section')).toHaveText('focused-section: news');
    await expect(screen.getByTestId('drawer')).toHaveText('drawer: closed');
    await expect(screen.getByTestId('drawer-item-sections')).toBeHidden();
  });

  test('a swipe from the left edge opens the drawer over the screen', async ({ context, screen }) => {
    const start = context.platform === 'ios' ? 2 : ANDROID_EDGE_PAST_THE_BACK_GESTURE;
    await screen.swipe({ from: { x: start, y: '50%' }, to: { x: '70%', y: '50%' } });
    await expect(screen.getByTestId('panel-drawer-opens')).toHaveText('panel-drawer-opens: 1');
    await screen.getByTestId('drawer-item-inbox').tap();
    await expectClosedOverUntouchedContent(screen);
  });

  test('a press on the dimmed area beside the open drawer closes it and presses nothing under it', async ({ context, screen }) => {
    const reason = 'the tap goes to the centre of the dimmed area, which the drawer panel covers: it is reported as done and the drawer stays open';
    await openDrawer(screen);
    knownGap(context, { ios: reason, android: reason });
    await screen.getByLabel('Close drawer').tap();
    await expectClosedOverUntouchedContent(screen);
  });

  test('a press on the dimmed area right over a button closes the drawer and does not press the button', async ({ screen }) => {
    const button = await screen.getByTestId('content-button').boundingBox();
    if (button === null) throw new Error('the button under the drawer has no box');
    await openDrawer(screen);
    const dimmed = screen.getByLabel('Close drawer');
    const area = await dimmed.boundingBox();
    if (area === null) throw new Error('the dimmed area has no box');
    await dimmed.tap({
      position: { x: button.x + button.width - 12 - area.x, y: button.y + button.height / 2 - area.y },
    });
    await expectClosedOverUntouchedContent(screen);
  });

  test('a tap aimed at the button under the open drawer is refused and presses nothing', async ({ screen }) => {
    await openDrawer(screen);
    const tap = await attempt(screen.getByTestId('content-button').tap(REFUSAL));
    expect(tap).toBe('refused');
    await expect(screen.getByTestId('panel-content-presses')).toHaveText('panel-content-presses: 0');
    await screen.getByTestId('drawer-item-inbox').tap();
    await expectClosedOverUntouchedContent(screen);
  });

  test('a tab scrolled into view from off screen in the tab bar focuses its page when pressed', async ({ screen }) => {
    await screen.getByTestId('open-sections').tap();
    const food = screen.getByTestId('section-tab-food');
    await expect(screen.getByTestId('section-tab-news')).toBeSelected();
    await expect(food).toBeHidden();
    await screen.getByTestId('section-tab-bar').scrollUntilVisible(food, { direction: 'right' });
    await food.tap();
    await expect(screen.getByTestId('focused-section')).toHaveText('focused-section: food');
    await expect(screen.getByTestId('page-food')).toBeVisible();
    await expect(food).toBeSelected();
    await expect(screen.getByTestId('tab-presses')).toHaveText('tab-presses: 1');
  });

  test('a swipe across the page moves to the next tab without a tab press, and that page takes presses', async ({ screen }) => {
    await screen.getByTestId('open-sections').tap();
    await expect(screen.getByTestId('page-news')).toBeVisible();
    await screen.swipe({ direction: 'right', distance: 0.5 });
    await expect(screen.getByTestId('focused-section')).toHaveText('focused-section: sport');
    await expect(screen.getByTestId('section-tab-sport')).toBeSelected();
    await screen.getByTestId('press-sport').tap();
    await expect(screen.getByTestId('sport-presses')).toHaveText('sport-presses: 1');
    await expect(screen.getByTestId('tab-presses')).toHaveText('tab-presses: 0');
  });

  test('a press on a bottom tab shows its screen and marks that tab as the selected one', async ({ screen }) => {
    await screen.getByTestId('open-shop').tap();
    const feed = screen.getByRole('tab', 'Feed');
    const saved = screen.getByRole('tab', 'Saved');
    await expect(feed).toBeSelected();
    await saved.tap();
    await expect(screen.getByTestId('saved-screen')).toBeVisible();
    await expect(saved).toBeSelected();
    await expect(feed).not.toBeSelected();
  });

  test('the badge of a bottom tab reads 3 on that tab', async ({ context, screen }) => {
    await screen.getByTestId('open-shop').tap();
    await expect(screen.getByRole('tab', /^Feed/)).toBeSelected();
    const orders = async (): Promise<string> =>
      (await screen.tree()).split('\n').find((line) => line.includes('Orders')) ?? '';
    knownGap(context, {
      iosSimulator: 'on iOS 26 the tab bar item draws a 3, but its node has no value and no node holds the badge; iOS 27 puts the 3 in the value',
    });
    await expect.poll(orders, { timeout: 5_000 }).toMatch(/\b3\b/);
  });

  test('a second press on the selected bottom tab scrolls its list back to the top', async ({ screen }) => {
    await screen.getByTestId('open-shop').tap();
    await expect(screen.getByTestId('feed-at-top')).toHaveText('feed-at-top: yes');
    await screen.getByTestId('feed-list').swipe({ direction: 'down', distance: 1 });
    await expect(screen.getByTestId('feed-at-top')).toHaveText('feed-at-top: no');
    await screen.getByRole('tab', 'Feed').tap();
    await expect(screen.getByTestId('feed-at-top')).toHaveText('feed-at-top: yes');
    await expect(screen.getByTestId('feed-row-1')).toBeVisible();
    await expect(screen.getByTestId('feed-row-pressed')).toHaveText('feed-row-pressed: none');
  });
});
