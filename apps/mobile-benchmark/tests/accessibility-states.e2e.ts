import { QUICK, attempt, expect, knownGap, openScenario, test } from './fixtures.ts';

test.describe('accessibility states', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Accessibility States');
  });

  test('toBeExpanded follows the accordion header that was tapped last', async ({ context, screen }) => {
    await screen.getByTestId('tab-disclosure').tap();
    const first = screen.getByTestId('faq-1');
    const second = screen.getByTestId('faq-2');
    await expect(first).not.toBeExpanded();
    await first.tap();
    knownGap(context, {
      ios: 'the capture carries no expanded state for a React Native control',
      android: 'the capture carries no expanded state for a React Native control',
    });
    await expect(first).toBeExpanded();
    await expect(second).not.toBeExpanded();
    await second.tap();
    await expect(second).toBeExpanded();
    await expect(first).not.toBeExpanded();
    await second.tap();
    await expect(second).not.toBeExpanded();
    await expect(screen.getByTestId('toggle-count')).toHaveText('toggle-count: 3');
  });

  test('an accordion panel is hidden until its header expands it and again once it collapses', async ({ screen }) => {
    await screen.getByTestId('tab-disclosure').tap();
    const header = screen.getByTestId('faq-1');
    const panel = screen.getByTestId('faq-panel-1');
    await expect(panel).toBeHidden();
    await header.tap();
    await expect(panel).toBeVisible();
    await expect(panel).toHaveText('Refunds reach your card in five days.');
    await expect(screen.getByTestId('faq-panel-2')).toBeHidden();
    await header.tap();
    await expect(panel).toBeHidden();
    await expect(screen.getByTestId('open-panel')).toHaveText('open-panel: none');
  });

  test('toBeSelected follows the chosen segment of a segmented control', async ({ screen }) => {
    await screen.getByTestId('tab-selection').tap();
    const day = screen.getByTestId('segment-day');
    const week = screen.getByTestId('segment-week');
    await expect(day).toBeSelected();
    await expect(week).not.toBeSelected();
    await week.tap();
    await expect(week).toBeSelected();
    await expect(day).not.toBeSelected();
    await expect(screen.getByTestId('range')).toHaveText('range: week');
  });

  test('toBeSelected follows each row of a multi-select list', async ({ screen }) => {
    await screen.getByTestId('tab-selection').tap();
    const second = screen.getByTestId('pick-row-2');
    const fourth = screen.getByTestId('pick-row-4');
    await expect(second).not.toBeSelected();
    await second.tap();
    await fourth.tap();
    await expect(second).toBeSelected();
    await expect(fourth).toBeSelected();
    await expect(screen.getByTestId('pick-row-1')).not.toBeSelected();
    await expect(screen.getByTestId('selected-count')).toHaveText('selected-count: 2');
    await second.tap();
    await expect(second).not.toBeSelected();
    await expect(fourth).toBeSelected();
    await expect(screen.getByTestId('selected-rows')).toHaveText('selected-rows: 4');
  });

  test('a tap on the fourth star sets the rating and the adjustable control reports it as its value', async ({ context, screen }) => {
    await screen.getByTestId('tab-adjustable').tap();
    const rating = screen.getByTestId('rating-value');
    await expect(rating).toHaveText('rating-value: 1');
    await screen.getByTestId('star-4').tap();
    await expect(rating).toHaveText('rating-value: 4');
    await expect(screen.getByTestId('star-presses')).toHaveText('star-presses: 1');
    knownGap(context, {
      android: 'Android reports no value for a control that sets accessibilityValue text',
    });
    await expect(screen.getByTestId('rating-control')).toHaveValue('4 of 5');
  });

  test('a disabled button reads as disabled and a tap on it presses nothing, refused or not', async ({ context, screen }) => {
    await screen.getByTestId('tab-states').tap();
    const button = screen.getByTestId('disabled-button');
    await expect(button).toBeDisabled();
    await attempt(button.tap({ timeout: 3_000 }));
    await screen.getByTestId('mixed-checkbox').tap();
    await expect(screen.getByTestId('mixed-state')).toHaveText('mixed-state: checked');
    knownGap(context, {
      ios: 'tap does not hold back on a disabled control, so the touch reaches the view behind it',
      android: 'tap does not hold back on a disabled control, so the touch reaches the view behind it',
    });
    await expect(screen.getByTestId('disabled-presses')).toHaveText('disabled-presses: 0');
  });

  test('a tri-state checkbox reads checked only in its checked state', async ({ screen }) => {
    await screen.getByTestId('tab-states').tap();
    const checkbox = screen.getByTestId('mixed-checkbox');
    const state = screen.getByTestId('mixed-state');
    await expect(state).toHaveText('mixed-state: mixed');
    await expect(checkbox).not.toBeChecked();
    await checkbox.tap();
    await expect(state).toHaveText('mixed-state: checked');
    await expect(checkbox).toBeChecked();
    await checkbox.tap();
    await expect(state).toHaveText('mixed-state: unchecked');
    await expect(checkbox).not.toBeChecked();
    await checkbox.tap();
    await expect(state).toHaveText('mixed-state: mixed');
    await expect(checkbox).not.toBeChecked();
  });

  test('a busy region keeps its accessible name', async ({ screen }) => {
    await screen.getByTestId('tab-states').tap();
    await expect(screen.getByTestId('busy-region')).toHaveAccessibleName(/^Syncing orders/);
  });

  test('a button is found and tapped by its accessibility label, not its visible text', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-names').tap();
    await screen.getByRole('button', 'Add to basket').tap();
    await expect(screen.getByTestId('basket-count')).toHaveText('basket-count: 1');
    await expect(screen.getByTestId('row-opened')).toHaveText('row-opened: no');
  });

  test('a touchable row keeps the texts and test ids of its children readable', async ({ screen }) => {
    await screen.getByTestId('tab-names').tap();
    await expect(screen.getByText('Due Friday')).toBeVisible();
    await expect(screen.getByTestId('merged-title')).toHaveText('Invoice 88');
    await expect(screen.getByTestId('merged-subtitle')).toHaveText('Due Friday');
    await expect(screen.getByTestId('row-opened')).toHaveText('row-opened: no');
  });

  test('role queries find an image, a heading, and a link by name', async ({ context, screen }) => {
    await screen.getByTestId('tab-names').tap();
    await expect(screen.getByRole('image', 'Benchmark logo')).toBeVisible();
    knownGap(context, {
      ios: 'the iOS capture carries no header trait, so a heading reads as plain text',
    });
    await expect(screen.getByRole('heading', 'Invoices')).toBeVisible();
    await expect(screen.getByRole('link', 'Billing help')).toBeVisible();
    await expect(screen.getByTestId('link-presses')).toHaveText('link-presses: 0');
  });

  test('toBeEmpty tells a field that shows only a placeholder from a field with a value', async ({ screen }) => {
    await screen.getByTestId('tab-names').tap();
    await expect(screen.getByTestId('empty-field')).toBeEmpty();
    await expect(screen.getByTestId('readonly-field')).not.toBeEmpty();
    await expect(screen.getByTestId('editable-field')).not.toBeEmpty();
  });

  test('toBeEditable tells an editable field from a read-only one', async ({ context, screen }) => {
    await screen.getByTestId('tab-names').tap();
    knownGap(context, {
      ios: 'an editable iOS text field does not pass toBeEditable',
    });
    await expect(screen.getByTestId('editable-field')).toBeEditable();
    await expect(screen.getByTestId('empty-field')).toBeEditable();
    await expect(screen.getByTestId('readonly-field')).not.toBeEditable();
    await expect(screen.getByTestId('readonly-field')).toHaveValue('locked');
  });

  test('toHaveRole reads a labelled button as a button and a text link as a link', async ({ context, screen }) => {
    await screen.getByTestId('tab-names').tap();
    await expect(screen.getByTestId('labelled-button')).toHaveRole('button');
    knownGap(context, {
      ios: 'the iOS capture carries no link trait, so a text link reads as plain text',
    });
    await expect(screen.getByTestId('link-out')).toHaveRole('link');
  });

  test('an in-app toast shows after a save and is gone once its time is up', async ({ screen }) => {
    await screen.getByTestId('tab-live').tap();
    const toast = screen.getByTestId('toast-message');
    await expect(toast).toBeHidden();
    await screen.getByTestId('save-draft').tap();
    await expect(toast).toBeVisible();
    await expect(screen.getByTestId('live-status')).toHaveText('live-status: saved 1');
    await expect(toast).toBeHidden();
  });

  test('a native Android toast is found by its text', { platforms: ['android'] }, async ({ context, screen }) => {
    await screen.getByTestId('tab-live').tap();
    await screen.getByTestId('native-toast').tap();
    knownGap(context, {
      android: 'an Android toast lives in its own window and never enters the capture',
    });
    await expect(screen.getByText('Saved to drafts')).toBeVisible();
    await expect(screen.getByTestId('native-toasts')).toHaveText('native-toasts: 1');
  });
});
