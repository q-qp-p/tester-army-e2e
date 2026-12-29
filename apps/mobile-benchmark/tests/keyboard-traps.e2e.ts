import { KEYBOARD_STAYS_UP, QUICK, expect, knownGap, openScenario, softKeyboardShown, test } from './fixtures.ts';

const ENTER_KINDS = ['done', 'go', 'next', 'search', 'send', 'default'] as const;

const CHAIN_STEPS = [
  ['first-name', 'Ada', 'last-name'],
  ['last-name', 'Lovelace', 'email-field'],
  ['email-field', 'ada@example.com', 'search-term'],
] as const;

test.describe('keyboard traps', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Keyboard Traps');
  });

  test('dismissing the keyboard right after a push to an autofocused field keeps the pushed screen, and back then returns to its root', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-autofocus').tap();
    await screen.getByTestId('open-detail').tap();
    await screen.keyboard.dismiss();
    await expect(screen.getByText('trap-screen: detail')).toBeVisible();
    await expect(screen.getByText('trap-screen: root')).toBeHidden();
    await expect(screen.getByTestId('autofocus-field')).toBeVisible();
    await expect(screen.getByTestId('autofocus-value')).toHaveText('autofocus-value:');

    await screen.back();
    await expect(screen.getByText('trap-screen: root')).toBeVisible();
    await expect(screen.getByText('trap-screen: detail')).toBeHidden();
    await expect(screen.getByTestId('open-detail')).toBeVisible();
  });

  test('one tap on a button below a focused field in a default scroll view presses it exactly once', async ({ context, screen }) => {
    await screen.getByTestId('tab-first-tap').tap();
    await screen.getByTestId('note-field').fill('Buy milk');
    test.skip(!(await softKeyboardShown(screen)), 'this device shows no soft keyboard, so no tap is eaten');
    await screen.getByTestId('save-note').tap();
    knownGap(context, {
      ios: 'the scroll view spends the tap on dismissing the keyboard, and the tap is still reported as done',
      android: 'the scroll view spends the tap on dismissing the keyboard, and the tap is still reported as done',
    });
    await expect(screen.getByTestId('save-presses')).toHaveText('save-presses: 1');
    await expect(screen.getByTestId('saved-note')).toHaveText('saved-note: Buy milk');
  });

  test('a two-line story is submitted once after the keyboard over a multiline field with no Done control is dismissed', async ({ context, screen }) => {
    await screen.getByTestId('tab-multiline').tap();
    await screen.getByTestId('story-field').fill('Once upon a time\nThe end');
    await screen.keyboard.dismiss();
    knownGap(context, KEYBOARD_STAYS_UP);
    await screen.getByTestId('submit-story').tap();
    await expect(screen.getByTestId('story-lines')).toHaveText('story-lines: 2');
    await expect(screen.getByTestId('story-submits')).toHaveText('story-submits: 1');
  });

  test('Enter moves focus along a chain of fields and submits from the last one', async ({ screen }) => {
    await screen.getByTestId('tab-chain').tap();
    const focused = screen.getByTestId('focused-field');
    const status = screen.getByTestId('chain-status');
    for (const [id, value, next] of CHAIN_STEPS) {
      const field = screen.getByTestId(id);
      await field.fill(value);
      await expect(focused).toHaveText(`focused-field: ${id}`);
      await field.press('Enter');
      await expect(focused).toHaveText(`focused-field: ${next}`);
    }
    await expect(status).toHaveText('chain-status: idle');

    const search = screen.getByTestId('search-term');
    await search.fill('engines');
    await expect(focused).toHaveText('focused-field: search-term');
    await search.press('Enter');
    await expect(status).toHaveText('chain-status: submitted Ada Lovelace ada@example.com engines');
    await expect(focused).toHaveText('focused-field: none');
  });

  test('Enter submits each single-line field once, whatever its return key', async ({ screen }) => {
    await screen.getByTestId('tab-enter-kinds').tap();
    for (const [index, kind] of ENTER_KINDS.entries()) {
      await screen.getByTestId(`enter-${kind}`).press('Enter');
      await expect(screen.getByTestId('enter-pressed')).toHaveText(`enter-pressed: ${kind}`);
      await expect(screen.getByTestId('enter-submits')).toHaveText(`enter-submits: ${index + 1}`);
    }
    await expect(screen.getByTestId('newline-count')).toHaveText('newline-count: 0');
  });

  test('Enter in a multiline field adds a line and submits nothing', async ({ screen }) => {
    await screen.getByTestId('tab-enter-kinds').tap();
    const field = screen.getByTestId('enter-multiline');
    await field.fill('first');
    await field.press('Enter');
    await expect(screen.getByTestId('newline-count')).toHaveText('newline-count: 1');
    await expect(screen.getByTestId('enter-pressed')).toHaveText('enter-pressed: none');
    await expect(screen.getByTestId('enter-submits')).toHaveText('enter-submits: 0');
  });

  test('three messages go out through a composer whose send button rides just above the keyboard', async ({ screen }) => {
    await screen.getByTestId('tab-composer').tap();
    const input = screen.getByTestId('composer-input');
    for (const [index, text] of ['First message', 'Second message', 'Third and last'].entries()) {
      await input.fill(text);
      await screen.getByTestId('composer-send').tap();
      await expect(screen.getByTestId('message-count')).toHaveText(`message-count: ${index + 1}`);
      await expect(screen.getByTestId('last-message')).toHaveText(`last-message: ${text}`);
      await expect(input).toHaveValue('');
    }
    await expect(screen.getByTestId('empty-sends')).toHaveText('empty-sends: 0');
  });
});
