import { attempt, expect, knownGap, openScenario, QUICK, test } from './fixtures.ts';

const REFUSAL = { timeout: 5_000 };

test.describe('bottom sheet', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Bottom Sheet');
  });

  test('a tap on a row above a sheet resting at 15% presses that row and neither the sheet nor a row under it', async ({ screen }) => {
    await screen.getByTestId('tab-persistent').tap();
    await expect(screen.getByTestId('sheet-index')).toHaveText('sheet-index: 0');
    await screen.getByTestId('under-row-2').tap();
    await expect(screen.getByTestId('row-pressed')).toHaveText('row-pressed: under-row-2');
    await expect(screen.getByTestId('covered-presses')).toHaveText('covered-presses: 0');
    await expect(screen.getByTestId('sheet-presses')).toHaveText('sheet-presses: 0');
    await expect(screen.getByTestId('sheet-index')).toHaveText('sheet-index: 0');
  });

  test('a tap on a row that a resting sheet covers is refused and presses neither the row nor the sheet', async ({ screen }) => {
    await screen.getByTestId('tab-persistent').tap();
    await expect(screen.getByTestId('sheet-handle')).toBeVisible();
    const outcome = await attempt(screen.getByTestId('under-row-8').tap(REFUSAL));
    await expect(screen.getByTestId('covered-presses')).toHaveText('covered-presses: 0');
    await expect(screen.getByTestId('sheet-presses')).toHaveText('sheet-presses: 0');
    await expect(screen.getByTestId('row-pressed')).toHaveText('row-pressed: none');
    expect(outcome).toBe('refused');
  });

  test('dragging the handle of a sheet up to the middle of the screen snaps it to its second point, and a row still above it takes a tap', async ({ screen }) => {
    await screen.getByTestId('tab-persistent').tap();
    await expect(screen.getByTestId('sheet-index')).toHaveText('sheet-index: 0');
    await screen.getByTestId('sheet-handle').dragTo(screen.getByTestId('under-row-5'));
    await expect(screen.getByTestId('sheet-index')).toHaveText('sheet-index: 1');
    await screen.getByTestId('under-row-3').tap();
    await expect(screen.getByTestId('row-pressed')).toHaveText('row-pressed: under-row-3');
    await expect(screen.getByTestId('covered-presses')).toHaveText('covered-presses: 0');
    await expect(screen.getByTestId('sheet-presses')).toHaveText('sheet-presses: 0');
  });

  test('choosing an option in a modal sheet records it, closes the sheet, and presses nothing behind the backdrop', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-modal').tap();
    await screen.getByTestId('open-modal-sheet').tap();
    await expect(screen.getByTestId('modal-open')).toHaveText('modal-open: yes');
    await screen.getByTestId('sheet-option-beta').tap();
    await expect(screen.getByTestId('chosen')).toHaveText('chosen: beta');
    await expect(screen.getByTestId('modal-open')).toHaveText('modal-open: no');
    await expect(screen.getByTestId('backdrop-closes')).toHaveText('backdrop-closes: 0');
    await expect(screen.getByTestId('under-presses')).toHaveText('under-presses: 0');
  });

  test('a tap on the backdrop of a modal sheet closes it once and chooses nothing', async ({ screen }) => {
    await screen.getByTestId('tab-modal').tap();
    await screen.getByTestId('open-modal-sheet').tap();
    await expect(screen.getByTestId('modal-open')).toHaveText('modal-open: yes');
    await screen.getByLabel('Bottom sheet backdrop').tap();
    await expect(screen.getByTestId('modal-open')).toHaveText('modal-open: no');
    await expect(screen.getByTestId('backdrop-closes')).toHaveText('backdrop-closes: 1');
    await expect(screen.getByTestId('chosen')).toHaveText('chosen: none');
    await expect(screen.getByTestId('under-presses')).toHaveText('under-presses: 0');
  });

  test('a tap on a button under the backdrop of a modal sheet is refused, and the sheet stays open', async ({ screen }) => {
    await screen.getByTestId('tab-modal').tap();
    await screen.getByTestId('open-modal-sheet').tap();
    await expect(screen.getByTestId('sheet-option-alpha')).toBeVisible();
    const outcome = await attempt(screen.getByTestId('under-backdrop').tap(REFUSAL));
    await expect(screen.getByTestId('under-presses')).toHaveText('under-presses: 0');
    await expect(screen.getByTestId('backdrop-closes')).toHaveText('backdrop-closes: 0');
    await expect(screen.getByTestId('modal-open')).toHaveText('modal-open: yes');
    expect(outcome).toBe('refused');
  });

  test('a list inside a sheet scrolls to row 45 and the tap reaches that row, with the sheet still at its snap point', { timeout: 240_000 }, async ({ screen }) => {
    await screen.getByTestId('tab-scroll').tap();
    await expect(screen.getByTestId('list-sheet-index')).toHaveText('list-sheet-index: 1');
    const row = screen.getByTestId('list-row-45');
    await screen.getByTestId('sheet-list').scrollUntilVisible(row, { direction: 'down', timeout: 120_000 });
    await row.tap();
    await expect(screen.getByTestId('list-pressed')).toHaveText('list-pressed: list-row-45');
    await expect(screen.getByTestId('list-presses')).toHaveText('list-presses: 1');
    await expect(screen.getByTestId('list-sheet-index')).toHaveText('list-sheet-index: 1');
  });

  test('a note typed into a field inside a sheet is submitted once, with the keyboard holding the sheet up', async ({ context, screen }) => {
    await screen.getByTestId('tab-input').tap();
    knownGap(context, {
      ios: 'the sheet library marks its container accessible and iOS merges the field into it, so the field has no node and the fill finds nothing',
    });
    await screen.getByTestId('sheet-input').fill('Ship it');
    await screen.getByTestId('sheet-submit').tap();
    await expect(screen.getByTestId('submitted')).toHaveText('submitted: Ship it');
    await expect(screen.getByTestId('submit-count')).toHaveText('submit-count: 1');
    await expect(screen.getByTestId('empty-submits')).toHaveText('empty-submits: 0');
  });

  test('dismissing a sheet opened from inside another leaves the first sheet open, and its button still takes a tap', async ({ screen }) => {
    await screen.getByTestId('tab-stack').tap();
    await screen.getByTestId('open-first-sheet').tap();
    await expect(screen.getByTestId('first-open')).toHaveText('first-open: yes');
    await screen.getByTestId('open-second-sheet').tap();
    await expect(screen.getByTestId('second-open')).toHaveText('second-open: yes');
    await screen.getByTestId('close-second-sheet').tap();
    await expect(screen.getByTestId('second-open')).toHaveText('second-open: no');
    await expect(screen.getByTestId('first-open')).toHaveText('first-open: yes');
    await screen.getByTestId('first-confirm').tap();
    await expect(screen.getByTestId('first-confirms')).toHaveText('first-confirms: 1');
    await expect(screen.getByTestId('second-confirms')).toHaveText('second-confirms: 0');
  });
});
