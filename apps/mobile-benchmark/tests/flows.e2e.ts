import { QUICK, expect, openScenario, test } from './fixtures.ts';

test('text inputs unlock the submit button', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Text Input Variations');
  const submit = screen.getByTestId('submit-button');
  await expect(submit).toBeDisabled();
  await screen.getByTestId('username-input').fill('tester');
  await screen.getByTestId('pin-input').fill('1234');
  await screen.getByTestId('notes-input').fill('Notes long enough to count');
  await expect(submit).toBeEnabled();
  await submit.tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Form submitted');
});

test('filled text inputs report their values', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Text Input Variations');
  await screen.getByTestId('username-input').fill('tester');
  await expect(screen.getByTestId('username-input')).toHaveValue('tester');
  await screen.getByTestId('notes-input').fill('Notes long enough to count');
  await expect(screen.getByTestId('notes-input')).toHaveValue('Notes long enough to count');
});

test('modal flow confirms through the native alert', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Modal Flow');
  await screen.getByTestId('open-modal-button').tap();
  await screen.getByTestId('continue-button').tap();
  await screen.getByRole('button', /^confirm$/i).tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Flow completed');
});

test('bottom tabs act inside the last tab', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Bottom Tabs');
  await expect(screen.getByTestId('home-tab-content')).toBeVisible();
  const home = screen.getByTestId('tab-home');
  const actions = screen.getByTestId('tab-actions');
  await expect(home).toBeVisible();
  await expect(screen.getByTestId('complete-action-button')).toHaveCount(0);
  await actions.tap();
  await expect(screen.getByTestId('complete-action-button')).toBeVisible();
  await expect(screen.getByTestId('home-tab-content')).toHaveCount(0);
  await screen.getByTestId('complete-action-button').tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Action completed');
});

test('error recovery retries, then confirms the delete', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Error Recovery');
  await expect(screen.getByTestId('error-banner')).toBeVisible();
  await screen.getByTestId('retry-button').tap();
  await screen.getByTestId('delete-draft').tap();
  await screen.getByTestId('confirm-delete').tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Draft deleted');
});

test('choice controls place the exact order', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Choice Controls');
  await expect(screen.getByTestId('place-order')).toBeDisabled();
  await screen.getByTestId('size-medium').tap();
  await screen.getByTestId('topping-cheese').tap();
  await screen.getByTestId('topping-olives').tap();
  await screen.getByTestId('rush-delivery').tap();
  await expect(screen.getByTestId('place-order')).toBeEnabled();
  await screen.getByTestId('place-order').tap();
  await expect(screen.getByTestId('success-message')).toHaveText(
    'Order placed: Medium with Cheese, Olives (rush)',
  );
});

test('debounced search selects the target once results arrive', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Debounced Search');
  await screen.getByTestId('search-input').fill('benchmark target');
  await screen.getByTestId('search-input').press('Enter');
  await screen.getByTestId('result-Benchmark Target').tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Selected Benchmark Target');
});
