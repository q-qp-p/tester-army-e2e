import { QUICK, expect, knownGap, openScenario, test } from './fixtures.ts';

test('a carousel inside a page scrolls sideways to a far card and the tap reaches that card', { timeout: 240_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Horizontal Scrollers');
  await screen.getByTestId('tab-carousel').tap();
  const card = screen.getByTestId('card-17');
  await screen.getByTestId('chip-carousel').scrollUntilVisible(card, { direction: 'right', timeout: 120_000 });
  await card.tap();
  await expect(screen.getByTestId('card-pressed')).toHaveText('card-pressed: card-17');
  await expect(screen.getByTestId('row-pressed')).toHaveText('row-pressed: none');
  await expect(screen.getByTestId('map-drags')).toHaveText('map-drags: 0');
});

test('the page scrolls to its last row and the tap reaches it although the block in the middle of the screen takes every drag', { timeout: 240_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Horizontal Scrollers');
  await screen.getByTestId('tab-carousel').tap();
  const row = screen.getByTestId('page-row-12');
  await screen.scrollUntilVisible(row, { direction: 'down', timeout: 120_000 });
  await row.tap();
  await expect(screen.getByTestId('row-pressed')).toHaveText('row-pressed: page-row-12');
  await expect(screen.getByTestId('card-pressed')).toHaveText('card-pressed: none');
  await expect(screen.getByTestId('map-drags')).toHaveText('map-drags: 0');
});

test('a carousel inside a pager scrolls to a far item without turning the page, then a swipe below it turns the page without moving the carousel', { timeout: 240_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Horizontal Scrollers');
  await screen.getByTestId('tab-nested').tap();
  const page = screen.getByTestId('page');
  const innerDrags = screen.getByTestId('inner-drags');
  await expect(page).toHaveText('page: 1');

  const item = screen.getByTestId('inner-10');
  await screen.getByTestId('inner-carousel').scrollUntilVisible(item, { direction: 'right', timeout: 120_000 });
  await item.tap();
  await expect(screen.getByTestId('inner-pressed')).toHaveText('inner-pressed: inner-10');
  await expect(page).toHaveText('page: 1');
  await expect(screen.getByTestId('pager-drags')).toHaveText('pager-drags: 0');

  const before = await innerDrags.textContent();
  if (before === null) throw new Error('inner-drags has no text');
  const box = await screen.getByTestId('outer-pager').boundingBox();
  if (box === null) throw new Error('the pager has no box');
  const y = box.y + box.height * 0.8;
  await screen.swipe({ from: { x: box.x + box.width * 0.85, y }, to: { x: box.x + box.width * 0.15, y } });
  await expect(page).toHaveText('page: 2');
  await expect(innerDrags).toHaveText(before);
});

test('a swipe on a pager turns the page although a carousel fills the middle of it', async ({ context, screen }) => {
  await openScenario(context, 'Horizontal Scrollers');
  await screen.getByTestId('tab-nested').tap();
  const page = screen.getByTestId('page');
  await expect(page).toHaveText('page: 1');
  await screen.getByTestId('outer-pager').swipe({ direction: 'right', distance: 0.65 });
  knownGap(context, {
    ios: 'a swipe on an element starts at its centre, which here is the carousel inside the pager',
    android: 'a swipe on an element starts at its centre, which here is the carousel inside the pager',
  });
  await expect(page).toHaveText('page: 2');
});

test('a tap on the third tab shows the third pane and the tap on its action reaches that pane', async ({ context, screen }) => {
  await openScenario(context, 'Horizontal Scrollers');
  await screen.getByTestId('tab-tabs').tap();
  await expect(screen.getByTestId('pager-tab-one')).toBeSelected();
  await screen.getByTestId('pager-tab-three').tap();
  await expect(screen.getByTestId('pager-tab-three')).toBeSelected();
  await expect(screen.getByTestId('pane-three')).toBeVisible();
  await screen.getByTestId('pane-action-three').tap();
  await expect(screen.getByTestId('pane-action')).toHaveText('pane-action: three');
});

test('a left swipe on the pager from the first pane selects the second tab and presses nothing', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Horizontal Scrollers');
  await screen.getByTestId('tab-tabs').tap();
  await expect(screen.getByTestId('pager-tab-one')).toBeSelected();
  await screen.getByTestId('tab-pager').swipe({ direction: 'right', distance: 0.65 });
  await expect(screen.getByTestId('pager-tab-two')).toBeSelected();
  await expect(screen.getByTestId('pager-tab-one')).not.toBeSelected();
  await expect(screen.getByTestId('pane-two')).toBeVisible();
  await expect(screen.getByTestId('pane-action')).toHaveText('pane-action: none');
});

test('an inverted chat list opens on its newest message, drawn below the one before it', async ({ context, screen }) => {
  await openScenario(context, 'Horizontal Scrollers');
  await screen.getByTestId('tab-inverted').tap();
  const newest = screen.getByTestId('message-60');
  await expect(newest).toBeVisible();
  await expect(screen.getByTestId('message-1')).toBeHidden();
  const newestBox = await newest.boundingBox();
  const previousBox = await screen.getByTestId('message-59').boundingBox();
  if (newestBox === null || previousBox === null) throw new Error('The two newest messages must have a box');
  expect(newestBox.y).toBeGreaterThan(previousBox.y);
  await expect(screen.getByTestId('message-pressed')).toHaveText('message-pressed: none');
});

test('an inverted chat list scrolls up to an old message and the tap reaches that message', { timeout: 300_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Horizontal Scrollers');
  await screen.getByTestId('tab-inverted').tap();
  await expect(screen.getByTestId('message-60')).toBeVisible();
  const old = screen.getByTestId('message-5');
  await screen.getByTestId('chat-list').scrollUntilVisible(old, { direction: 'up', timeout: 180_000 });
  await old.tap();
  await expect(screen.getByTestId('message-pressed')).toHaveText('message-pressed: message-5');
});
