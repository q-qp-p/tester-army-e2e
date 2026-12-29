import { attempt, expect, knownGap, openScenario, QUICK, test } from './fixtures.ts';

const REFUSAL = { timeout: 5_000 };

test.describe('hit testing', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Hit Testing');
  });

  test('a tap on a button under an open transparent modal is refused and presses neither the backdrop nor the button', async ({ screen }) => {
    await screen.getByTestId('tab-modal').tap();
    await screen.getByTestId('open-transparent-modal').tap();
    await expect(screen.getByTestId('close-modal')).toBeVisible();
    const outcome = await attempt(screen.getByTestId('under-button').tap(REFUSAL));
    const close = screen.getByTestId('close-modal');
    await close.tap();
    await expect(close).toBeHidden();
    await expect(screen.getByTestId('backdrop-presses')).toHaveText('backdrop-presses: 0');
    await expect(screen.getByTestId('under-presses')).toHaveText('under-presses: 0');
    expect(outcome).toBe('refused');
  });

  test('a button that was under a transparent modal takes a tap once the modal is closed', async ({ screen }) => {
    await screen.getByTestId('tab-modal').tap();
    await screen.getByTestId('open-transparent-modal').tap();
    await screen.getByTestId('close-modal').tap();
    await screen.getByTestId('under-button').tap();
    await expect(screen.getByTestId('under-presses')).toHaveText('under-presses: 1');
    await expect(screen.getByTestId('backdrop-presses')).toHaveText('backdrop-presses: 0');
  });

  test('a tap on a button inside a pressable card presses the button and not the card', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-nested').tap();
    await screen.getByTestId('track-order').tap();
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 1');
    await expect(screen.getByTestId('card-presses')).toHaveText('card-presses: 0');
  });

  test('a tap on a pressable card presses the card and not the button inside it', async ({ screen }) => {
    await screen.getByTestId('tab-nested').tap();
    await screen.getByTestId('order-card').tap();
    await expect(screen.getByTestId('card-presses')).toHaveText('card-presses: 1');
    await expect(screen.getByTestId('track-presses')).toHaveText('track-presses: 0');
  });

  test('a fill reaches a secure field wrapped in a pressable row', async ({ context, screen }) => {
    await screen.getByTestId('tab-wrapped').tap();
    knownGap(context, {
      ios: 'iOS merges an accessible Pressable with its children, so the field inside it has no node',
    });
    await screen.getByTestId('wrapped-secret').fill('hunter22');
    await expect(screen.getByTestId('secret-length')).toHaveText('secret-length: 8');
  });

  test('a tap on the second link of a wrapped paragraph opens that link', async ({ screen }) => {
    await screen.getByTestId('tab-link').tap();
    await screen.getByRole('link', 'Privacy Policy').tap();
    await expect(screen.getByTestId('link-opened')).toHaveText('link-opened: privacy');
  });

  test('a tap on a link inside a checkbox label opens the link and leaves the checkbox unchecked', async ({ context, screen }) => {
    await screen.getByTestId('tab-link').tap();
    knownGap(context, {
      ios: 'iOS merges the checkbox with its label, so the link inside it has no node',
    });
    await screen.getByRole('link', 'user agreement').tap();
    await expect(screen.getByTestId('link-opened')).toHaveText('link-opened: agreement');
    await expect(screen.getByTestId('agreed')).toHaveText('agreed: no');
  });

  test('a tap on a checkbox whose label holds a link checks the box and opens no link', async ({ context, screen }) => {
    await screen.getByTestId('tab-link').tap();
    await screen.getByTestId('agree-checkbox').tap();
    knownGap(context, {
      ios: 'a tap at the centre of the checkbox lands on the link inside its label',
    });
    await expect(screen.getByTestId('agreed')).toHaveText('agreed: yes');
    await expect(screen.getByTestId('link-opened')).toHaveText('link-opened: none');
  });

  test('a tap on a small button presses it and leaves the field its oversized child reaches over unfocused', async ({ screen }) => {
    await screen.getByTestId('tab-oversized').tap();
    await screen.getByTestId('shield-button').tap();
    await expect(screen.getByTestId('shield-presses')).toHaveText('shield-presses: 1');
    await expect(screen.getByTestId('field-focused')).toHaveText('field-focused: no');
  });

  test('a tap on an option of a menu that overflows its parent selects it and leaves the button behind the menu alone', { platforms: ['ios'] }, async ({ screen }) => {
    await screen.getByTestId('tab-dropdown').tap();
    await screen.getByTestId('open-dropdown').tap();
    await screen.getByTestId('option-beta').tap();
    await expect(screen.getByTestId('selected-option')).toHaveText('selected-option: beta');
    await expect(screen.getByTestId('under-dropdown-presses')).toHaveText('under-dropdown-presses: 0');
  });
});
