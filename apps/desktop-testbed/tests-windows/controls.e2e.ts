import { test as base } from '@e2e-dev/desktop';
import { expect, type WindowScreen } from 'e2e';
import { frontmost, TESTBED_APP } from './frontmost.ts';

const test = base.extend<{ controls: WindowScreen }>({
  controls: [
    async ({ app, context, screen }, use) => {
      await app.open();
      const controls = await context.waitForScreen(() => screen.getByRole('button', 'Controls…').tap());
      await controls.activate();
      await use(controls);
    },
    { auto: true },
  ],
});

test.describe('controls window on Windows', () => {
  test('reads the window the trigger opened as the active one, and switches back by title', async ({ screen, context }) => {
    const signIn = await context.waitForScreen({ title: /^Sign/ });
    const controls = await context.waitForScreen({ title: 'Controls' });
    expect(await context.screens()).toHaveLength(2);
    expect([await controls.isActive(), await signIn.isActive(), await controls.isClosed()]).toEqual([true, false, false]);
    await signIn.activate();
    expect([await controls.isActive(), await signIn.isActive()]).toEqual([false, true]);
    await expect(screen.getByRole('button', 'Sign in')).toBeVisible();
  });

  test('closes the active window, and reads the focused one again', async ({ screen, context }) => {
    const controls = await context.waitForScreen({ title: 'Controls' });
    await controls.close();
    expect(await controls.isClosed()).toBe(true);
    await expect(screen.getByRole('button', 'Sign in')).toBeVisible();
    expect(await context.screens()).toHaveLength(1);
  });

  test('types into the focused field through the desktop keyboard', async ({ controls }) => {
    const note = controls.getByRole('textbox', 'Note');
    await note.focus();
    await controls.keyboard.type('ada');
    await expect(note).toHaveValue('ada');
  });

  test('scrolls a list until an item shows, and selects it', async ({ controls }) => {
    const last = controls.getByText('Item 40');
    await expect(last).toBeHidden();
    await controls.scrollUntilVisible(last, { direction: 'down' });
    await expect(last).toBeVisible();
    await controls.getByRole('listbox', 'Items').selectOption('Item 40');
    await expect(controls.getByTestId('controls-status')).toHaveText('Selected Item 40');
  });

  test('scrolls a list half a view per swipe, so two swipes move it one view', async ({ controls }) => {
    const list = controls.getByRole('listbox', 'Items');
    const item = (index: number) => controls.getByText(`Item ${index}`, { exact: true });
    let shown = 0;
    while (await item(shown + 1).isVisible()) shown += 1;
    expect(shown).toBeGreaterThan(2);
    await list.swipe({ direction: 'down' });
    await list.swipe({ direction: 'down' });
    await expect(item(shown)).toBeHidden();
    await expect(item(shown + 1)).toBeVisible();
    await expect(item(2 * shown)).toBeVisible();
  });

  test('presses keys into a field of an app in the background, and types into it', async ({ controls }) => {
    expect(frontmost()).not.toBe(TESTBED_APP);
    const note = controls.getByRole('textbox', 'Note');
    await note.fill('hello');
    await note.press('Enter');
    await expect(controls.getByTestId('controls-status')).toHaveText('Submitted: hello');
    await note.clear();
    await note.pressSequentially('typed');
    await note.press('Enter');
    await expect(controls.getByTestId('controls-status')).toHaveText('Submitted: typed');
    expect(frontmost()).not.toBe(TESTBED_APP);
  });

  test('types text whose characters take two UTF-16 units each, whole', async ({ controls }) => {
    const note = controls.getByRole('textbox', 'Note');
    const text = '123456789012345😀 café 👍🏽';
    await note.pressSequentially(text);
    await expect(note).toHaveValue(text);
  });

  test('opens a context menu and chooses one of its items', async ({ controls }) => {
    await controls.getByRole('button', 'Options').secondaryTap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Context menu opened');
    await controls.getByRole('menuitem', 'Copy').tap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Chose Copy');
  });

  test('sets a slider and reads a disabled button', async ({ controls }) => {
    await controls.getByRole('slider', 'Volume').fill('40');
    await expect(controls.getByRole('slider', 'Volume')).toHaveValue('40');
    await expect(controls.getByTestId('controls-status')).toHaveText('Volume 40');
    await expect(controls.getByRole('button', 'Disabled')).toBeDisabled();
    const refused = await controls
      .getByRole('button', 'Disabled')
      .tap({ timeout: 1_000 })
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    expect(String(refused)).toMatch(/disabled/);
  });

  test('selects preset options on editable and read-only combo boxes and lists available options on miss', async ({ screen, controls }) => {
    const fontSize = controls.getByRole('combobox', 'Font size');
    await fontSize.selectOption('24');
    await expect(fontSize).toHaveValue('24');
    await expect(controls.getByTestId('controls-status')).toHaveText('Font size 24');

    const missingEditable = await fontSize.selectOption('15').then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(missingEditable).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/no option "15"/),
    });
    await expect(fontSize).toHaveValue('24');

    const missingPlan = await screen
      .getByRole('combobox', 'Plan')
      .selectOption('Platinum')
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    expect(missingPlan).toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/no option "Platinum" \(available: "Free", "Pro", "Team", "Enterprise"\)/),
    });
  });
});
