import { QUICK, expect, flakyGap, openScenario, test } from './fixtures.ts';

test.describe('recycled lists', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Recycled Lists');
  });

  test('a like on a feed row checks that row only, and a second tap clears it', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-feed').tap();
    const like = screen.getByTestId('like-3');
    await like.tap();
    await expect(like).toBeChecked();
    await expect(screen.getByTestId('liked-count')).toHaveText('liked-count: 1');
    await expect(screen.getByTestId('last-liked')).toHaveText('last-liked: feed-row-3');
    await expect(screen.getByTestId('like-2')).not.toBeChecked();
    await expect(screen.getByTestId('like-4')).not.toBeChecked();
    await like.tap();
    await expect(like).not.toBeChecked();
    await expect(screen.getByTestId('liked-count')).toHaveText('liked-count: 0');
  });

  test('a like on row 40 of a recycled feed stays with that row: back at the top no row shows it, and the next like counts for its own row', { timeout: 300_000 }, async ({ screen }) => {
    await screen.getByTestId('tab-feed').tap();
    const list = screen.getByTestId('feed-list');
    const far = screen.getByTestId('like-40');
    await list.scrollUntilVisible(far, { direction: 'down', timeout: 120_000 });
    await far.tap();
    await expect(far).toBeChecked();
    await expect(screen.getByTestId('liked-count')).toHaveText('liked-count: 1');
    await expect(screen.getByTestId('last-liked')).toHaveText('last-liked: feed-row-40');

    await list.scrollTo('top', { timeout: 120_000 });
    await expect(screen.getByTestId('feed-row-1')).toBeVisible();
    await expect(far).toHaveCount(0);
    for (const row of [1, 2, 3, 4]) {
      await expect(screen.getByTestId(`like-${row}`)).not.toBeChecked();
    }
    await expect(screen.getByTestId('liked-count')).toHaveText('liked-count: 1');

    await screen.getByTestId('like-2').tap();
    await expect(screen.getByTestId('like-2')).toBeChecked();
    await expect(screen.getByTestId('liked-count')).toHaveText('liked-count: 2');
    await expect(screen.getByTestId('last-liked')).toHaveText('last-liked: feed-row-2');
  });

  test('a tap after a scroll down a list with sticky headers reaches the row and never a header', { timeout: 240_000 }, async ({ screen }) => {
    await screen.getByTestId('tab-sections').tap();
    const row = screen.getByTestId('section-row-E3');
    await screen.getByTestId('sections-list').scrollUntilVisible(row, { direction: 'down', timeout: 120_000 });
    await row.tap();
    await expect(screen.getByTestId('section-pressed')).toHaveText('section-pressed: section-row-E3');
    await expect(screen.getByTestId('section-header-presses')).toHaveText('section-header-presses: 0');
  });

  test('a tap on the first row of a section, reached by scrolling back up under its stuck header, presses the row and not the header', { timeout: 300_000 }, async ({ context, screen }) => {
    flakyGap(context, {
      iosSimulator: 'on a slow simulator scrollUntilVisible scrolled past the row it was looking for and waited at the end of the list until its 2 minutes ran out; passed 2 of 4 runs on the CI simulator and 2 of 2 on the lab ones',
    });
    await screen.getByTestId('tab-sections').tap();
    const list = screen.getByTestId('sections-list');
    await list.scrollUntilVisible(screen.getByTestId('section-row-D6'), { direction: 'down', timeout: 120_000 });
    const first = screen.getByTestId('section-row-C1');
    await list.scrollUntilVisible(first, { direction: 'up', timeout: 120_000 });
    await expect(screen.getByTestId('stuck-header')).toBeVisible();
    await first.tap();
    await expect(screen.getByTestId('section-pressed')).toHaveText('section-pressed: section-row-C1');
    await expect(screen.getByTestId('section-header-presses')).toHaveText('section-header-presses: 0');
  });

  test('a carousel inside a list row scrolls sideways to a far chip and the tap reaches it, with the list around it unmoved', { timeout: 240_000 }, async ({ screen }) => {
    await screen.getByTestId('tab-nested').tap();
    const chip = screen.getByTestId('chip-3-15');
    await screen.getByTestId('carousel-3').scrollUntilVisible(chip, { direction: 'right', timeout: 120_000 });
    await chip.tap();
    await expect(screen.getByTestId('chip-pressed')).toHaveText('chip-pressed: chip-3-15');
    await expect(screen.getByTestId('chip-presses')).toHaveText('chip-presses: 1');
    await expect(screen.getByTestId('vertical-offset')).toHaveText('vertical-offset: 0');
  });

  test('a list of carousels scrolls down to a far shelf and the tap on its first chip reaches that shelf', { timeout: 240_000 }, async ({ screen }) => {
    await screen.getByTestId('tab-nested').tap();
    const chip = screen.getByTestId('chip-14-1');
    await screen.getByTestId('shelf-list').scrollUntilVisible(chip, { direction: 'down', timeout: 120_000 });
    await chip.tap();
    await expect(screen.getByTestId('chip-pressed')).toHaveText('chip-pressed: chip-14-1');
    await expect(screen.getByTestId('chip-presses')).toHaveText('chip-presses: 1');
  });

  test('a tap on each cell of the first row of a three column grid presses that cell', async ({ screen }) => {
    await screen.getByTestId('tab-grid').tap();
    for (const [index, cell] of [1, 2, 3].entries()) {
      await screen.getByTestId(`grid-cell-${cell}`).tap();
      await expect(screen.getByTestId('cell-pressed')).toHaveText(`cell-pressed: grid-cell-${cell}`);
      await expect(screen.getByTestId('cell-presses')).toHaveText(`cell-presses: ${index + 1}`);
    }
  });

  test('a three column grid scrolls to cell 50 and the tap reaches that cell once', { timeout: 240_000 }, async ({ screen }) => {
    await screen.getByTestId('tab-grid').tap();
    const cell = screen.getByTestId('grid-cell-50');
    await screen.getByTestId('grid-list').scrollUntilVisible(cell, { direction: 'down', timeout: 120_000 });
    await cell.tap();
    await expect(screen.getByTestId('cell-pressed')).toHaveText('cell-pressed: grid-cell-50');
    await expect(screen.getByTestId('cell-presses')).toHaveText('cell-presses: 1');
  });
});
