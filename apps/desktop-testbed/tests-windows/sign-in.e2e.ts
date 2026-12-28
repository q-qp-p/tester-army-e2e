import { test } from '@e2e-dev/desktop';
import { readFileSync } from 'node:fs';
import { decodeSync } from '@swc/anyfiles-image';
import { credentials, expect } from 'e2e';

test.describe('sign-in form on Windows', () => {
  test.beforeEach(async ({ app }) => {
    await app.open();
  });

  test('signs in with every control set', async ({ screen }) => {
    const ada = credentials.user('ada');
    await expect(screen.getByText('Not signed in')).toBeVisible();
    await screen.getByRole('textbox', 'Username').fill(ada.username);
    await screen.getByRole('textbox', 'Password').fill(ada.password);
    await screen.getByRole('checkbox', 'Remember me').check();
    await expect(screen.getByRole('checkbox', 'Remember me')).toBeChecked();
    await screen.getByRole('combobox', 'Plan').selectOption('Team');
    await expect(screen.getByRole('combobox', 'Plan')).toHaveValue('Team');
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByTestId('status')).toHaveText('Signed in as ada on Team, remembered (password: 7 characters)');
  });

  test('types a username with an uppercase letter and a password through key events', async ({ screen }) => {
    await screen.getByRole('textbox', 'Username').pressSequentially('Ada');
    await expect(screen.getByRole('textbox', 'Username')).toHaveValue('Ada');
    await screen.getByRole('textbox', 'Password').pressSequentially('testing');
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByTestId('status')).toHaveText('Signed in as Ada on Pro (password: 7 characters)');
  });

  test('puts the keyboard in the password field when it is tapped', async ({ screen }) => {
    await screen.getByRole('textbox', 'Username').tap();
    await screen.getByRole('textbox', 'Password').tap();
    await expect(screen.getByRole('textbox', 'Password')).toBeFocused();
    await screen.keyboard.press('x');
    await expect(screen.getByRole('textbox', 'Username')).toHaveValue('');
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByTestId('status')).toHaveText('Signed in as  on Pro (password: 1 characters)');
  });

  test('reads controls by test id and refuses an empty password', async ({ screen }) => {
    await screen.getByTestId('username').fill('grace');
    await expect(screen.getByTestId('username')).toHaveValue('grace');
    await screen.getByTestId('username').clear();
    await expect(screen.getByTestId('username')).toHaveValue('');
    await screen.getByTestId('sign-in').tap();
    await expect(screen.getByTestId('status')).toHaveText('Password is required');
  });

  test('refuses Control+A with the app in the background, and sends nothing', async ({ screen }) => {
    const username = screen.getByRole('textbox', 'Username');
    await username.fill('grace');
    const refused = await username.press('ControlOrMeta+a', { timeout: 1_000 }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(refused).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('physicalInput') });
    await username.pressSequentially('ada');
    await expect(username).toHaveValue('adagrace');
  });

  test('starts every test from a fresh launch', async ({ screen, context }) => {
    expect(context.platform).toBe('windows');
    await expect(screen.getByTestId('username')).toHaveValue('');
    await expect(screen.getByRole('checkbox', 'Remember me')).not.toBeChecked();
    await expect(screen.getByRole('combobox', 'Plan')).toHaveValue('Pro');
    const windows = await context.screens();
    expect(await Promise.all(windows.map((window) => window.title()))).toEqual(['Sign In']);
  });

  test('reads the form as disabled while a dialog is open over it, and taps it only once the dialog closes', async ({ screen, context }) => {
    const dialog = await context.waitForScreen(() => screen.getByRole('button', 'Confirm…').tap());
    const signIn = screen.getByRole('button', 'Sign in');
    await expect(signIn).toBeDisabled();
    const refused = await signIn.tap({ timeout: 1_000 }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(refused).toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('a dialog is open over it') });
    await screen.getByRole('checkbox', 'Remember me').uncheck({ timeout: 1_000 });
    const tap = signIn.tap().then(
      () => undefined,
      (cause: unknown) => cause,
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    await expect(screen.getByTestId('status')).toHaveText('Not signed in');
    await dialog.getByRole('button', 'OK').tap();
    expect(await tap).toBeUndefined();
    await expect(screen.getByTestId('status')).toHaveText('Password is required');
  });

  test('takes a screenshot of the window without painting over the password field', async ({ screen }) => {
    const password = screen.getByRole('textbox', 'Password');
    await screen.getByRole('textbox', 'Username').fill('ada');
    await password.fill(credentials.user('ada').password);
    const field = await password.boundingBox();
    const beside = await screen.getByRole('textbox', 'Username').boundingBox();
    expect(field).not.toBeNull();
    expect(beside).not.toBeNull();
    const file = await screen.screenshot('filled');
    const image = decode(new Uint8Array(readFileSync(file)));
    expect(blackShare(image, field!)).toBeLessThan(0.5);
    expect(blackShare(image, beside!)).toBeLessThan(0.5);
  });
});

interface Image {
  readonly width: number;
  readonly pixels: Uint8Array;
}

function decode(png: Uint8Array): Image {
  const { width, data } = decodeSync(png);
  return { width, pixels: data };
}

function blackShare(image: Image, box: { x: number; y: number; width: number; height: number }): number {
  let black = 0;
  let total = 0;
  for (let row = Math.ceil(box.y) + 1; row < Math.floor(box.y + box.height) - 1; row += 1) {
    for (let column = Math.ceil(box.x) + 1; column < Math.floor(box.x + box.width) - 1; column += 1) {
      const at = (row * image.width + column) * 4;
      total += 1;
      if (image.pixels[at] === 0 && image.pixels[at + 1] === 0 && image.pixels[at + 2] === 0 && image.pixels[at + 3] === 255) black += 1;
    }
  }
  return total === 0 ? 0 : black / total;
}
