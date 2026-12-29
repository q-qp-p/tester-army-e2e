import type { MobileScreen } from '@e2e-dev/mobile';
import { QUICK, expect, knownGap, openScenario, softKeyboardShown, test } from './fixtures.ts';

const NO_KEYBOARD = 'this device shows no soft keyboard';

async function softKeyboardUp(screen: MobileScreen, line: 'toolbar-keyboard' | 'sticky-keyboard'): Promise<boolean> {
  const shown = await softKeyboardShown(screen);
  await expect(screen.getByTestId(line)).toHaveText(`${line}: ${shown ? 'shown' : 'hidden'}`);
  return shown;
}

test.describe('keyboard controller', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Keyboard Controller');
  });

  test('ten fields in a keyboard aware scroll view are all filled and the form below them is submitted once', { timeout: 300_000 }, async ({ screen }) => {
    await screen.getByTestId('tab-form').tap();
    const form = screen.getByTestId('form-scroll');
    for (let field = 1; field <= 10; field += 1) {
      const input = screen.getByTestId(`form-field-${field}`);
      await form.scrollUntilVisible(input, { direction: 'down' });
      await input.fill(`entry ${field}`);
      await expect(input).toHaveValue(`entry ${field}`);
    }
    const submit = screen.getByTestId('form-submit');
    await form.scrollUntilVisible(submit, { direction: 'down' });
    await submit.tap();
    await expect(screen.getByTestId('filled')).toHaveText('filled: 10/10');
    await expect(screen.getByTestId('form-submits')).toHaveText('form-submits: 1');
  });

  test('Next on the keyboard toolbar moves focus one field on, and typing lands in that field', async ({ screen }) => {
    await screen.getByTestId('tab-toolbar').tap();
    await screen.getByTestId('toolbar-field-2').tap();
    await expect(screen.getByTestId('focused')).toHaveText('focused: field-2');
    test.skip(!(await softKeyboardUp(screen, 'toolbar-keyboard')), NO_KEYBOARD);
    await screen.getByTestId('keyboard.toolbar.next').tap();
    await expect(screen.getByTestId('focused')).toHaveText('focused: field-3');
    await expect(screen.getByTestId('focus-changes')).toHaveText('focus-changes: 2');
    await screen.keyboard.type('abc');
    await expect(screen.getByTestId('toolbar-field-3')).toHaveValue('abc');
    await expect(screen.getByTestId('toolbar-field-2')).toHaveValue('');
  });

  test('Previous on the keyboard toolbar moves focus one field back', async ({ screen }) => {
    await screen.getByTestId('tab-toolbar').tap();
    await screen.getByTestId('toolbar-field-3').tap();
    await expect(screen.getByTestId('focused')).toHaveText('focused: field-3');
    test.skip(!(await softKeyboardUp(screen, 'toolbar-keyboard')), NO_KEYBOARD);
    await screen.getByTestId('keyboard.toolbar.previous').tap();
    await expect(screen.getByTestId('focused')).toHaveText('focused: field-2');
    await expect(screen.getByTestId('focus-changes')).toHaveText('focus-changes: 2');
  });

  test('Done on the keyboard toolbar dismisses the keyboard and leaves no field focused', async ({ screen }) => {
    await screen.getByTestId('tab-toolbar').tap();
    await screen.getByTestId('toolbar-field-1').tap();
    await expect(screen.getByTestId('focused')).toHaveText('focused: field-1');
    test.skip(!(await softKeyboardUp(screen, 'toolbar-keyboard')), NO_KEYBOARD);
    await screen.getByTestId('keyboard.toolbar.done').tap();
    await expect(screen.getByTestId('toolbar-keyboard')).toHaveText('toolbar-keyboard: hidden');
    await expect(screen.getByTestId('focused')).toHaveText('focused: none');
    await expect.poll(() => screen.keyboard.isShown()).toBe(false);
    await expect(screen.getByTestId('focus-changes')).toHaveText('focus-changes: 1');
  });

  test('three messages go out through a composer that rides the keyboard, and the keyboard never closes between them', QUICK, async ({ context, screen }) => {
    await screen.getByTestId('tab-sticky').tap();
    const input = screen.getByTestId('sticky-input');
    for (const [index, text] of ['First message', 'Second message', 'Third and last'].entries()) {
      await input.fill(text);
      if (index === 0) test.skip(!(await softKeyboardUp(screen, 'sticky-keyboard')), NO_KEYBOARD);
      await screen.getByTestId('sticky-send').tap();
      await expect(screen.getByTestId('sticky-count')).toHaveText(`sticky-count: ${index + 1}`);
      await expect(screen.getByTestId('sticky-last')).toHaveText(`sticky-last: ${text}`);
      await expect(input).toHaveValue('');
      await expect(screen.getByTestId('sticky-keyboard')).toHaveText('sticky-keyboard: shown');
    }
    await expect(screen.getByTestId('sticky-empty-sends')).toHaveText('sticky-empty-sends: 0');
    knownGap(context, { iosDevice: 'every fill makes the software keyboard leave the screen once and come back, so the composer counts three hides' });
    await expect(screen.getByTestId('keyboard-hides')).toHaveText('keyboard-hides: 0');
  });

  test('a composer that rode the keyboard up comes back down with it, and its send button still takes one tap', async ({ screen }) => {
    await screen.getByTestId('tab-sticky').tap();
    await screen.getByTestId('sticky-input').fill('Sent from the bottom');
    test.skip(!(await softKeyboardUp(screen, 'sticky-keyboard')), NO_KEYBOARD);
    await screen.keyboard.dismiss();
    await expect(screen.getByTestId('sticky-keyboard')).toHaveText('sticky-keyboard: hidden');
    await screen.getByTestId('sticky-send').tap();
    await expect(screen.getByTestId('sticky-count')).toHaveText('sticky-count: 1');
    await expect(screen.getByTestId('sticky-last')).toHaveText('sticky-last: Sent from the bottom');
    await expect(screen.getByTestId('sticky-empty-sends')).toHaveText('sticky-empty-sends: 0');
  });
});
