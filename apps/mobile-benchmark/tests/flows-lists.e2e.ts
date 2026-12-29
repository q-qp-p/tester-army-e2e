import { QUICK, expect, openScenario, test } from './fixtures.ts';

test('infinite scroll reaches the target item', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Infinite Scroll List');
  const target = screen.getByTestId('item-137');
  await screen.scrollUntilVisible(target, { direction: 'down', timeout: 120_000 });
  await target.tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Found item 137');
});

test('product catalog adds exactly two of the right variant', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Product Catalog');
  await screen.getByTestId('product-trail-mix-500').tap();
  await screen.getByTestId('quantity-increase').tap();
  await expect(screen.getByTestId('quantity-value')).toHaveText('2');
  await screen.getByTestId('add-to-cart').tap();
  await screen.getByTestId('open-cart').tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Order ready: 2 × Trail Mix 500 g');
});

test('gestures: long-press, then swipe left', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Gestures');
  await screen.getByTestId('long-press-target').longPress({ duration: 1200 });
  await expect(screen.getByText('Step 2 of 3')).toBeVisible();
  await screen.getByTestId('swipe-target').swipe({ direction: 'right', distance: 0.65, duration: 150 });
  await expect(screen.getByText('Step 3 of 3')).toBeVisible();
});

test('gestures: double-tap completes the flow', { ...QUICK, platforms: ['android'] }, async ({ context, screen }) => {
  await openScenario(context, 'Gestures');
  await screen.getByTestId('long-press-target').longPress({ duration: 1200 });
  await screen.getByTestId('swipe-target').swipe({ direction: 'right', distance: 0.65, duration: 150 });
  await screen.getByTestId('double-tap-target').doubleTap();
  await expect(screen.getByTestId('success-message')).toHaveText('All gestures completed');
});

test('sticky chrome: accept below the fold, then continue', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Sticky Chrome Target');
  await screen.getByTestId('continue-button').tap();
  await expect(screen.getByText('Accept the terms at the bottom first')).toBeVisible();
  const accept = screen.getByTestId('accept-terms');
  await expect(accept).not.toBeInViewport();
  await screen.scrollUntilVisible(accept, { direction: 'down' });
  await expect(accept).toBeInViewport();
  const refused = await expect(accept).toBeInViewport({ ratio: 0.5 }).then(() => undefined, (error: unknown) => error);
  expect(refused).toHaveProperty('code', 'UNSUPPORTED_CAPABILITY');
  await accept.tap();
  await expect(screen.getByText('Terms accepted ✓')).toBeVisible();
  await screen.getByTestId('continue-button').tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Terms accepted');
});

test('async states: load, pull to refresh, claim through the toast', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Async States');
  await expect(screen.getByTestId('initial-loading')).toBeVisible();
  const content = screen.getByText('Pull down to refresh and reveal your reward');
  await expect(content).toBeVisible();
  const list = screen.getByTestId('reward-scroll');
  const claim = screen.getByTestId('claim-button');
  await expect
    .poll(async () => {
      if (await claim.isVisible()) return true;
      await list.swipe({ direction: 'up', distance: 0.65, duration: 150 });
      return false;
    }, { timeout: 20_000 })
    .toBe(true);
  const toast = screen.getByTestId('toast');
  const claimed = screen.getByTestId('success-message');
  await claim.tap();
  await expect
    .poll(async () => {
      if (await claimed.isVisible()) return true;
      if ((await claim.isVisible()) && !(await toast.isVisible())) await claim.tap({ timeout: 1_000 });
      return false;
    }, { timeout: 10_000 })
    .toBe(true);
  await expect(claimed).toHaveText('Reward claimed');
});

test('huge virtualized list reaches row 512', { ...QUICK, timeout: 300_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Huge Virtualized List');
  const rows = screen.getByTestId('huge-list').getByText(/^Row \d{4}$/);
  await expect(rows.first()).toHaveText('Row 0001');
  const onScreen = await rows.count();
  expect(onScreen).toBeGreaterThan(0);
  expect(onScreen).toBeLessThan(600);
  const target = screen.getByTestId('row-512');
  await screen.scrollUntilVisible(target, { direction: 'down', timeout: 240_000 });
  await target.tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Found Row 0512');
});

test('web view coupon form applies the code shown on the page', { ...QUICK, platforms: ['ios'] }, async ({ context, screen }) => {
  await openScenario(context, 'WebView Accessibility');
  await expect(screen.getByText('TA-BENCH-50', { exact: false }).first()).toBeVisible({ timeout: 20_000 });
  await screen.getByRole('textbox', 'Coupon code').fill('TA-BENCH-50');
  await screen.getByRole('switch', 'I accept the terms').tap();
  await screen.getByRole('button', 'Apply coupon').tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Coupon applied');
});
