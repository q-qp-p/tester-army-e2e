import { test } from '@e2e-dev/desktop';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { decodeSync } from '@swc/anyfiles-image';
import { credentials, expect } from 'e2e';
import { frontmost, TESTBED_APP } from './frontmost.ts';

test.describe('sign-in form', () => {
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

  test('selects an option of a pop-up whose menu a tap already opened', async ({ screen }) => {
    const plan = screen.getByRole('combobox', 'Plan');
    await plan.tap();
    await expect(screen.getByRole('menuitem', 'Team')).toBeVisible();
    await plan.selectOption('Team');
    await expect(plan).toHaveValue('Team');
    await expect(screen.getByRole('menuitem', 'Team')).toHaveCount(0);
  });

  test('closes a pop-up menu a tap opened when the select asks for the option it already shows', async ({ screen }) => {
    const plan = screen.getByRole('combobox', 'Plan');
    await plan.tap();
    await expect(screen.getByRole('menuitem', 'Pro')).toBeVisible();
    await plan.selectOption('Pro');
    await expect(plan).toHaveValue('Pro');
    await expect(screen.getByRole('menuitem', 'Pro')).toHaveCount(0);
  });

  test('refuses a disabled option of a pop-up as disabled, and closes its menu', async ({ screen }) => {
    const plan = screen.getByRole('combobox', 'Plan');
    const refused = await plan.selectOption('Legacy', { timeout: 1_000 }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(String(refused)).toMatch(/option "Legacy" is disabled/);
    await expect(plan).toHaveValue('Pro');
    await expect(screen.getByRole('menuitem', 'Legacy')).toHaveCount(0);
  });

  test('chooses the enabled one of two pop-up options of one title', async ({ screen }) => {
    const plan = screen.getByRole('combobox', 'Plan');
    await plan.selectOption('Enterprise');
    await expect(plan).toHaveValue('Enterprise');
  });

  test('types a username with an uppercase letter and a password through key events', async ({ screen }) => {
    await screen.getByRole('textbox', 'Username').pressSequentially('Ada');
    await expect(screen.getByRole('textbox', 'Username')).toHaveValue('Ada');
    await screen.getByRole('textbox', 'Password').pressSequentially('testing');
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByTestId('status')).toHaveText('Signed in as Ada on Pro (password: 7 characters)');
  });

  test('sends an enabled menu shortcut to the sign-in window', async ({ screen }) => {
    await screen.keyboard.press('Meta+j');
    await expect(screen.getByTestId('status')).toHaveText('Stamped');
  });

  test('selects, cuts, copies, and pastes text in the background, off the system clipboard', async ({ screen }) => {
    test.skip(frontmost() === TESTBED_APP, 'the app is in front');
    const front = frontmost();
    const clipboard = execFileSync('pbpaste', { encoding: 'utf8' });
    const username = screen.getByRole('textbox', 'Username');
    const password = screen.getByRole('textbox', 'Password');
    await username.fill('Ada');
    await expect(username.press('ControlOrMeta+v')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('nothing was copied') });
    await username.press('ControlOrMeta+a');
    await username.press('ControlOrMeta+x');
    await expect(username).toHaveValue('');
    await username.press('ControlOrMeta+v');
    await username.press('ControlOrMeta+v');
    await expect(username).toHaveValue('AdaAda');
    await username.press('ControlOrMeta+a');
    await username.press('ControlOrMeta+c');
    await username.press('ControlOrMeta+v');
    await expect(username).toHaveValue('AdaAda');
    await expect(password.press('ControlOrMeta+v')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('password field') });
    await password.fill('testing');
    await password.press('ControlOrMeta+a');
    await expect(password.press('ControlOrMeta+c')).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('password field') });
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByTestId('status')).toHaveText('Signed in as AdaAda on Pro (password: 7 characters)');
    expect(frontmost()).toBe(front);
    expect(execFileSync('pbpaste', { encoding: 'utf8' }) === clipboard).toBe(true);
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

  test('starts every test from a fresh launch', async ({ screen, context }) => {
    expect(context.platform).toBe('macos');
    await expect(screen.getByTestId('username')).toHaveValue('');
    await expect(screen.getByRole('checkbox', 'Remember me')).not.toBeChecked();
    await expect(screen.getByRole('combobox', 'Plan')).toHaveValue('Pro');
    const windows = await context.screens();
    expect(await Promise.all(windows.map((window) => window.title()))).toEqual(['Sign In']);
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
    const scale = image.width / 420;
    expect(blackShare(image, field!, scale)).toBeLessThan(0.5);
    expect(blackShare(image, beside!, scale)).toBeLessThan(0.5);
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

function blackShare(image: Image, box: { x: number; y: number; width: number; height: number }, scale: number): number {
  const left = Math.ceil(box.x * scale) + 1;
  const top = Math.ceil(box.y * scale) + 1;
  const right = Math.floor((box.x + box.width) * scale) - 1;
  const bottom = Math.floor((box.y + box.height) * scale) - 1;
  let black = 0;
  let total = 0;
  for (let row = top; row < bottom; row += 1) {
    for (let column = left; column < right; column += 1) {
      const at = (row * image.width + column) * 4;
      total += 1;
      if (image.pixels[at] === 0 && image.pixels[at + 1] === 0 && image.pixels[at + 2] === 0 && image.pixels[at + 3] === 255) black += 1;
    }
  }
  return total === 0 ? 0 : black / total;
}
