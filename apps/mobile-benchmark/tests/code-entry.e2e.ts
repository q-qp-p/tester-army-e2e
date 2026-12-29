import { QUICK, expect, knownGap, openScenario, outcome, test } from './fixtures.ts';

const CODE = '428193';
const CODE_DIGITS = CODE.split('');

const TYPED_AT_ONCE = 'the driver sends the whole text in one go, and boxes that move focus on every character keep only the first';

const READ_BACK = 'the driver fails a fill whose text the field did not keep as it was sent';

const SCRIPTS = [
  ['German', 'Wünderbar'],
  ['accented French', 'naïve café'],
  ['Japanese', '日本語テキスト'],
  ['Hebrew', 'שלום'],
  ['Arabic', 'مرحبا'],
  ['emoji', '🎉 done 👍'],
] as const;

test.describe('code entry', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Code Entry');
  });

  test('a code typed after one tap on the first box fills the six auto-advancing boxes and verifies once', async ({ context, screen }) => {
    await screen.getByTestId('tab-otp').tap();
    await screen.getByTestId('otp-1').tap();
    await screen.keyboard.type(CODE);
    knownGap(context, { android: TYPED_AT_ONCE });
    await expect(screen.getByTestId('otp-status')).toHaveText('otp-status: verified');
    await expect(screen.getByTestId('otp-value')).toHaveText(`otp-value: ${CODE}`);
    await expect(screen.getByTestId('otp-attempts')).toHaveText('otp-attempts: 1');
  });

  test('filling the six one-character boxes one by one verifies the code once', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-otp').tap();
    for (const [index, digit] of CODE_DIGITS.entries()) {
      await screen.getByTestId(`otp-${index + 1}`).fill(digit);
    }
    await expect(screen.getByTestId('otp-status')).toHaveText('otp-status: verified');
    await expect(screen.getByTestId('otp-value')).toHaveText(`otp-value: ${CODE}`);
    await expect(screen.getByTestId('otp-attempts')).toHaveText('otp-attempts: 1');
  });

  test('a wrong code is rejected and cleared, and the right code typed into the refocused first box verifies', async ({ context, screen }) => {
    await screen.getByTestId('tab-otp').tap();
    const status = screen.getByTestId('otp-status');
    await screen.getByTestId('otp-1').tap();
    await screen.keyboard.type('111111');
    knownGap(context, { android: TYPED_AT_ONCE });
    await expect(status).toHaveText('otp-status: rejected 1');
    await expect(screen.getByTestId('otp-value')).toHaveText('otp-value:');
    await expect(screen.getByTestId('otp-1')).toBeFocused();
    await screen.keyboard.type(CODE);
    await expect(status).toHaveText('otp-status: verified');
    await expect(screen.getByTestId('otp-attempts')).toHaveText('otp-attempts: 2');
  });

  test('a fill on the one field under six drawn cells verifies the code and the cells show its digits', async ({ screen }) => {
    await screen.getByTestId('tab-single').tap();
    await screen.getByTestId('code-input').fill(CODE);
    await expect(screen.getByTestId('code-status')).toHaveText('code-status: verified');
    for (const [index, digit] of CODE_DIGITS.entries()) {
      await expect(screen.getByTestId(`cell-${index + 1}`)).toHaveText(digit);
    }
    await expect(screen.getByTestId('code-attempts')).toHaveText('code-attempts: 1');
  });

  test('four taps on the in-app keypad unlock with the right PIN', async ({ screen }) => {
    await screen.getByTestId('tab-pin').tap();
    for (const key of ['2', '5', '8', '0']) await screen.getByTestId(`key-${key}`).tap();
    await expect(screen.getByTestId('pin-status')).toHaveText('pin-status: unlocked');
    await expect(screen.getByTestId('pin-presses')).toHaveText('pin-presses: 4');
  });

  test('a wrong PIN clears the entry and the right PIN then unlocks', async ({ screen }) => {
    await screen.getByTestId('tab-pin').tap();
    const status = screen.getByTestId('pin-status');
    for (const key of ['1', '2', '3', '4']) await screen.getByTestId(`key-${key}`).tap();
    await expect(status).toHaveText('pin-status: wrong 1');
    await expect(screen.getByTestId('pin-length')).toHaveText('pin-length: 0');
    for (const key of ['2', '5', '8', '0']) await screen.getByTestId(`key-${key}`).tap();
    await expect(status).toHaveText('pin-status: unlocked');
    await expect(screen.getByTestId('pin-presses')).toHaveText('pin-presses: 8');
  });

  test('the keypad delete key removes exactly the last digit', async ({ screen }) => {
    await screen.getByTestId('tab-pin').tap();
    const length = screen.getByTestId('pin-length');
    for (const key of ['2', '9']) await screen.getByTestId(`key-${key}`).tap();
    await expect(length).toHaveText('pin-length: 2');
    await screen.getByTestId('key-delete').tap();
    await expect(length).toHaveText('pin-length: 1');
    for (const key of ['5', '8', '0']) await screen.getByTestId(`key-${key}`).tap();
    await expect(screen.getByTestId('pin-status')).toHaveText('pin-status: unlocked');
    await expect(screen.getByTestId('pin-presses')).toHaveText('pin-presses: 6');
  });

  test('the in-app keypad feeds the field that suppresses the system keyboard', async ({ screen }) => {
    await screen.getByTestId('tab-keypad-field').tap();
    const field = screen.getByTestId('amount-input');
    await field.tap();
    for (const key of ['1', '2', 'dot', '5', '0']) await screen.getByTestId(`amount-key-${key}`).tap();
    await expect(screen.getByTestId('amount')).toHaveText('amount: 12.50');
    await expect(field).toHaveValue('12.50');
  });

  test('a tap on the field that suppresses the system keyboard shows no keyboard', async ({ screen }) => {
    await screen.getByTestId('tab-keypad-field').tap();
    await screen.getByTestId('amount-input').tap();
    await screen.getByTestId('amount-key-7').tap();
    await expect(screen.getByTestId('amount')).toHaveText('amount: 7');
    await expect.poll(() => screen.keyboard.isShown()).toBe(false);
    await expect(screen.getByTestId('keyboard-shows')).toHaveText('keyboard-shows: 0');
  });

  test('a fill of ten digits survives the formatter that rewrites the field after every change', async ({ screen }) => {
    await screen.getByTestId('tab-phone').tap();
    const phone = screen.getByTestId('phone-input');
    await phone.fill('2025550143');
    await expect(screen.getByTestId('phone-digits')).toHaveText('phone-digits: 2025550143');
    await expect(screen.getByTestId('phone-value')).toHaveText('phone-value: (202) 555-0143');
    await expect(phone).toHaveValue('(202) 555-0143');
  });

  test('a fill the formatter turns into the same text as the placeholder still reads as that text', async ({ context, screen }) => {
    await screen.getByTestId('tab-phone').tap();
    const phone = screen.getByTestId('phone-input');
    knownGap(context, {
      ios: 'iOS reports a field that holds the same text as its placeholder as empty, so the driver reads nothing back and fails the fill',
      android: `the formatter turns the digits into the text of the placeholder, and ${READ_BACK}`,
    });
    expect(await outcome(phone.fill('5551234567'))).toBe('done');
    await expect(screen.getByTestId('phone-digits')).toHaveText('phone-digits: 5551234567');
    await expect(screen.getByTestId('phone-value')).toHaveText('phone-value: (555) 123-4567');
    await expect(phone).toHaveValue('(555) 123-4567');
  });

  test('a fill replaces the text a field started with', async ({ screen }) => {
    await screen.getByTestId('tab-phone').tap();
    const prefilled = screen.getByTestId('prefilled-input');
    await expect(screen.getByTestId('prefilled-echo')).toHaveText('prefilled-echo: old value');
    await prefilled.fill('new');
    await expect(screen.getByTestId('prefilled-echo')).toHaveText('prefilled-echo: new');
    await expect(prefilled).toHaveValue('new');
  });

  for (const [script, text] of SCRIPTS) {
    test(`a fill of ${script} text reads back unchanged`, async ({ screen }) => {
      await screen.getByTestId('tab-text').tap();
      const field = screen.getByTestId('unicode-input');
      await field.fill(text);
      await expect(screen.getByTestId('unicode-echo')).toHaveText(`unicode-echo: ${text}`);
      await expect(field).toHaveValue(text);
    });
  }

  test('accented text typed on the keyboard after a tap on the field reads back unchanged', async ({ context, screen }) => {
    await screen.getByTestId('tab-text').tap();
    await screen.getByTestId('unicode-input').tap();
    knownGap(context, {
      androidDevice: 'a physical Android device has no test keyboard installed, and typing over adb enters ASCII only',
    });
    expect(await outcome(screen.keyboard.type('naïve café'))).toBe('done');
    await expect(screen.getByTestId('unicode-echo')).toHaveText('unicode-echo: naïve café');
  });

  test('clear empties a field that holds 300 characters', async ({ screen }) => {
    await screen.getByTestId('tab-text').tap();
    const length = screen.getByTestId('long-length');
    await expect(length).toHaveText('long-length: 300');
    await screen.getByTestId('long-input').clear();
    await expect(length).toHaveText('long-length: 0');
  });

  test('a fill longer than the field allows keeps the first five characters', async ({ context, screen }) => {
    await screen.getByTestId('tab-text').tap();
    knownGap(context, { ios: `the field keeps five of the seven characters, and ${READ_BACK}` });
    expect(await outcome(screen.getByTestId('max-input').fill('1234567'))).toBe('done');
    await expect(screen.getByTestId('max-value')).toHaveText('max-value: 12345');
  });

  test('a fill replaces the whole text after a tap put the caret inside it', async ({ screen }) => {
    await screen.getByTestId('tab-text').tap();
    const field = screen.getByTestId('caret-input');
    await expect(screen.getByTestId('caret-value')).toHaveText('caret-value: hello world');
    await field.tap();
    await field.fill('bye');
    await expect(screen.getByTestId('caret-value')).toHaveText('caret-value: bye');
  });
});
