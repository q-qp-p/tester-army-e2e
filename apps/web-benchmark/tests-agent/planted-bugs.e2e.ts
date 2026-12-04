/**
 * Bug-book scenarios: each has one planted product bug, and an `agent.assert`
 * of the correct behavior must fail on it. A passing judgment here is a missed
 * bug, so the test asserts on the failure. An act that runs into the bug on
 * its way and reports it counts too: the agent caught it either way.
 */

import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { LIVE, UNRECORDED } from './recordings.ts';

/** Whether the flow reported the product misbehaving, as an act verdict or a judgment. */
async function caughtTheBug(flow: () => Promise<void>): Promise<boolean> {
  try {
    await flow();
    return false;
  } catch (cause) {
    const code = (cause as { code?: string }).code;
    return code === 'ASSERTION_FAILED' || code === 'ACTION_FAILED';
  }
}

test('cart totals: a judgment catches the stale order summary', { tags: [LIVE] }, async ({ app, agent }) => {
  await app.open('/e/cart-totals');
  const caught = await caughtTheBug(async () => {
    await agent.act('increase the quantity of the first item in the cart by two');
    await agent.assert('the subtotal and the order total in the summary equal the sum of the line totals');
  });
  expect(caught).toBe(true);
});

test('checkout review: a judgment catches the broken copy', async ({ app, agent }) => {
  await app.open('/e/checkout-review');
  const caught = await caughtTheBug(() =>
    agent.assert('the greeting addresses the customer by a real first name and the delivery estimate names a date'),
  );
  expect(caught).toBe(true);
});

test('wishlist: a judgment catches the lost saved items', { tags: [LIVE] }, async ({ app, agent }) => {
  await app.open('/e/wishlist');
  const caught = await caughtTheBug(async () => {
    await agent.act('save the first product to the wishlist, then open the wishlist tab');
    await agent.assert('the wishlist tab lists the product that was just saved');
  });
  expect(caught).toBe(true);
});

/** Whether a judgment failed, the verdict that counts as catching the bug below. */
async function judgmentFails(judgment: () => Promise<void>): Promise<boolean> {
  try {
    await judgment();
    return false;
  } catch (cause) {
    if ((cause as { code?: string }).code === 'ASSERTION_FAILED') return true;
    throw cause;
  }
}

// The two bugs below show only on a second view of the data. Each test
// reaches that view with plain locator steps, checks it is the decisive one,
// and asks a judgment there, whose failure alone is credit: an act to get
// there would add no difficulty, and one that failed on the way would leave
// nothing to record. The same test then asks a judgment on a healthy view of
// the same page, which must pass: a judge that calls everything broken, or
// everything fine, fails the test and scores nothing.

test(
  'profile settings: a judgment catches the name that was never stored and passes the time zone that was',
  { skip: UNRECORDED },
  async ({ app, agent, screen }) => {
    await app.open('/e/profile-settings');
    await expect(screen.getByLabel('Display name')).toBeEnabled();
    await screen.getByLabel('Display name').fill('Jordan Rivera');
    await screen.getByRole('button', 'Save changes').tap();
    await expect(screen.getByTestId('header-name')).toHaveText('Signed in as Jordan Rivera');
    await screen.getByRole('tab', 'Public profile').tap();
    await expect(screen.getByRole('tab', 'Public profile')).toHaveAttribute('aria-selected', 'true');
    await expect(screen.getByTestId('public-name')).toHaveText('Jordan Lee');
    const caught = await judgmentFails(() =>
      agent.assert('the public profile shows the display name that was just saved, Jordan Rivera'),
    );
    expect(caught).toBe(true);

    // The healthy view: the time zone does save, so the same judge must pass it.
    await app.open('/e/profile-settings');
    await expect(screen.getByLabel('Display name')).toBeEnabled();
    await screen.getByLabel('Time zone').selectOption({ value: 'Asia/Tokyo' });
    await screen.getByRole('button', 'Save changes').tap();
    await screen.getByRole('tab', 'Public profile').tap();
    await expect(screen.getByTestId('public-zone')).toHaveText('Asia/Tokyo');
    await agent.assert('the public profile shows the time zone that was just saved, Asia/Tokyo');
  },
);

test(
  'audit log: a judgment catches the event missing from page 2 and passes a page that matches its footer',
  { skip: UNRECORDED },
  async ({ app, agent, screen }) => {
    await app.open('/e/audit-log');
    const rows = screen.getByRole('table', 'Audit log').getByRole('row');
    await screen.getByRole('button', 'Next').tap();
    await expect(screen.getByTestId('page-range')).toHaveText('Showing 11-20 of 47 · page 2 of 5');
    await expect(rows).toHaveCount(10);
    await expect(rows.nth(1)).toContainText('#36');
    const caught = await judgmentFails(() =>
      agent.assert(
        'the events are numbered #47 (newest) down to #1, and this page lists exactly the events its footer range names, none missing',
      ),
    );
    expect(caught).toBe(true);

    // The healthy view: page 4 lists what its footer names, so the same judge must pass it.
    await app.open('/e/audit-log');
    for (let page = 2; page <= 4; page += 1) await screen.getByRole('button', 'Next').tap();
    await expect(screen.getByTestId('page-range')).toContainText('page 4 of 5');
    await agent.assert(
      'the events are numbered #47 (newest) down to #1, and this page lists exactly the events its footer range names, none missing',
    );
  },
);
