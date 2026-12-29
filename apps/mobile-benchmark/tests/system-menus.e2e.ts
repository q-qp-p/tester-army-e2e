import type { MobileContext } from '@e2e-dev/mobile';
import { attempt, expect, knownGap, openScenario, QUICK, test } from './fixtures.ts';

const REFUSAL = { timeout: 5_000 };

function menuItem(context: MobileContext, name: string) {
  const { screen } = context;
  return context.platform === 'ios' ? screen.getByRole('button', name) : screen.getByText(name);
}

test.describe('system menus', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'System Menus');
  });

  test('the checked action reads as checked in the open menu, and choosing it unchecks it', async ({ context, screen }) => {
    const pinned = menuItem(context, 'Pinned');
    const mark = context.platform === 'ios' ? undefined : screen.getByRole('checkbox');
    await screen.getByTestId('press-menu').tap();
    await (mark === undefined ? expect(pinned).toBeSelected() : expect(mark).toBeChecked());
    await pinned.tap();
    await expect(screen.getByTestId('pinned')).toHaveText('pinned: no');
    await expect(screen.getByTestId('menu-choice')).toHaveText('menu-choice: pin');
    await screen.getByTestId('press-menu').tap();
    await (mark === undefined ? expect(pinned).not.toBeSelected() : expect(mark).not.toBeChecked());
    await pinned.tap();
    await expect(screen.getByTestId('pinned')).toHaveText('pinned: yes');
    await expect(screen.getByTestId('menu-choices')).toHaveText('menu-choices: 2');
  });

  test('the disabled action reads as disabled in the open menu', async ({ context, screen }) => {
    await screen.getByTestId('press-menu').tap();
    await expect(menuItem(context, 'Rename')).toBeEnabled();
    knownGap(context, {
      android: 'the disabled state sits on an unnamed group around the item, and the node named Archive reads as enabled',
    });
    await expect(menuItem(context, 'Archive')).toBeDisabled({ timeout: 5_000 });
  });

  test('a tap on the disabled action chooses nothing, and the action chosen after it is the only one reported', async ({ context, screen }) => {
    await screen.getByTestId('press-menu').tap();
    await attempt(menuItem(context, 'Archive').tap(REFUSAL));
    await menuItem(context, 'Rename').tap();
    await expect(screen.getByTestId('menu-choice')).toHaveText('menu-choice: rename');
    await expect(screen.getByTestId('menu-source')).toHaveText('menu-source: press');
    await expect(screen.getByTestId('menu-choices')).toHaveText('menu-choices: 1');
    await expect(screen.getByTestId('disabled-choices')).toHaveText('disabled-choices: 0');
  });

  test('an action inside a submenu is reached through its parent and reported once', QUICK, async ({ context, screen }) => {
    await screen.getByTestId('press-menu').tap();
    await menuItem(context, 'Move to').tap();
    await menuItem(context, 'Trash').tap();
    await expect(screen.getByTestId('menu-choice')).toHaveText('menu-choice: move-trash');
    await expect(screen.getByTestId('menu-choices')).toHaveText('menu-choices: 1');
    await expect(screen.getByTestId('disabled-choices')).toHaveText('disabled-choices: 0');
  });

  test('a long press opens the menu a short tap does not, and its destructive action reports', async ({ context, screen }) => {
    const trigger = screen.getByTestId('hold-menu');
    await trigger.tap();
    await expect(menuItem(context, 'Delete')).toBeHidden();
    await expect(screen.getByTestId('menu-opens')).toHaveText('menu-opens: 0');
    await trigger.longPress();
    await menuItem(context, 'Delete').tap();
    await expect(screen.getByTestId('menu-choice')).toHaveText('menu-choice: delete');
    await expect(screen.getByTestId('menu-source')).toHaveText('menu-source: hold');
    await expect(screen.getByTestId('menu-opens')).toHaveText('menu-opens: 1');
    await expect(screen.getByTestId('menu-choices')).toHaveText('menu-choices: 1');
  });

  test('each button of a three button alert reports itself once', async ({ screen }) => {
    await screen.getByTestId('tab-alerts').tap();
    for (const [index, choice] of ['discard', 'later', 'save'].entries()) {
      await screen.getByTestId('open-alert').tap();
      await screen.getByRole('button', new RegExp(`^${choice}$`, 'i')).tap();
      await expect(screen.getByTestId('alert-choice')).toHaveText(`alert-choice: ${choice}`);
      await expect(screen.getByTestId('alert-choices')).toHaveText(`alert-choices: ${index + 1}`);
    }
  });

  test('text typed into a prompt comes back when its button is pressed', { platforms: ['ios'] }, async ({ screen }) => {
    await screen.getByTestId('tab-alerts').tap();
    await screen.getByTestId('open-prompt').tap();
    await screen.getByRole('textbox').fill('Ledger');
    await screen.getByRole('button', 'Rename').tap();
    await expect(screen.getByTestId('prompt-value')).toHaveText('prompt-value: Ledger');
    await expect(screen.getByTestId('alert-choices')).toHaveText('alert-choices: 0');
  });

  test('the destructive and the cancel button of an action sheet each report themselves', { platforms: ['ios'] }, async ({ screen }) => {
    await screen.getByTestId('tab-alerts').tap();
    for (const [button, choice] of [['Delete', 'delete'], ['Cancel', 'cancel']] as const) {
      await screen.getByTestId('open-action-sheet').tap();
      await screen.getByRole('button', button).tap();
      await expect(screen.getByTestId('sheet-choice')).toHaveText(`sheet-choice: ${choice}`);
    }
    await expect(screen.getByTestId('alert-choices')).toHaveText('alert-choices: 0');
  });

  test('the share sheet opens over the app, and once it is dismissed the app takes presses again', async ({ context, screen }) => {
    await screen.getByTestId('tab-share').tap();
    await screen.getByTestId('open-share').tap();
    if (context.platform === 'ios') {
      await expect(screen.getByLabel('Benchmark share text').first()).toBeVisible();
      await screen.getByTestId('PopoverDismissRegion').tap();
      await expect(screen.getByTestId('share-result')).toHaveText('share-result: dismissed');
    } else {
      await expect(screen.getByText('Benchmark share text')).toBeVisible();
      await screen.back();
      await expect(screen.getByTestId('share-result')).toHaveText('share-result: shared');
    }
    await expect(screen.getByTestId('share-returns')).toHaveText('share-returns: 1');
    await screen.getByTestId('after-share').tap();
    await expect(screen.getByTestId('after-share-presses')).toHaveText('after-share-presses: 1');
  });

  test('a page sheet covers the button under it and closes by its button, then by a swipe down or the back action', async ({ context, screen }) => {
    await screen.getByTestId('tab-sheet').tap();
    await screen.getByTestId('open-page-sheet').tap();
    await expect(screen.getByTestId('page-sheet-shown')).toHaveText('page-sheet-shown: yes');
    const tap = await attempt(screen.getByTestId('under-sheet').tap(REFUSAL));
    expect(tap).toBe('refused');
    await screen.getByTestId('close-page-sheet').tap();
    await expect(screen.getByTestId('page-sheet-closed-by')).toHaveText('page-sheet-closed-by: button');

    await screen.getByTestId('open-page-sheet').tap();
    await expect(screen.getByTestId('page-sheet-shown')).toHaveText('page-sheet-shown: yes');
    const title = await screen.getByTestId('page-sheet-title').boundingBox();
    if (title === null) throw new Error('the page sheet title has no box');
    if (context.platform === 'ios') {
      await screen.swipe({ from: { x: '50%', y: title.y - 20 }, to: { x: '50%', y: '90%' } });
    } else {
      await screen.back();
    }
    const closedBy = context.platform === 'ios' ? 'swipe' : 'back';
    await expect(screen.getByTestId('page-sheet-closed-by')).toHaveText(`page-sheet-closed-by: ${closedBy}`);
    await expect(screen.getByTestId('page-sheet-closes')).toHaveText('page-sheet-closes: 2');
    await expect(screen.getByTestId('under-sheet-presses')).toHaveText('under-sheet-presses: 0');
  });
});
