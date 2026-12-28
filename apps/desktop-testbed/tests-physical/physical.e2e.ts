import { test as base, type DesktopScreen } from '@e2e-dev/desktop';
import { expect } from 'e2e';

const test = base.extend<{ controls: DesktopScreen }>({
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

test.describe('physical input', () => {
  test('double-clicks a control with the real pointer', async ({ controls }) => {
    await controls.getByRole('button', 'Double-click me').doubleTap();
    await expect(controls.getByTestId('controls-status')).toHaveText('Double-clicked');
  });

  test('refuses to double-click a disabled control', async ({ controls }) => {
    const refused = await controls
      .getByRole('button', 'Disabled')
      .doubleTap({ timeout: 1_000 })
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    expect(String(refused)).toMatch(/disabled/);
  });

  test('hovers a view with the real pointer', async ({ controls }) => {
    await controls.getByTestId('hover').hover();
    await expect(controls.getByTestId('hover-status')).toHaveText('Hovered');
  });

  test('presses a key into a field of a window another holds the keyboard from', async ({ screen, context }) => {
    const signIn = await context.waitForScreen({ title: 'Sign In' });
    await signIn.activate();
    await screen.getByTestId('username').press('x');
    await expect(screen.getByTestId('username')).toHaveValue('x');
  });

  test('taps a point in the window and types through the real keyboard', async ({ controls }) => {
    const note = controls.getByRole('textbox', 'Note');
    const box = await note.boundingBox();
    expect(box).not.toBeNull();
    await controls.tapAt({ x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 });
    await expect(note).toBeFocused();
    await note.pressSequentially('by hand');
    await note.press('Enter');
    await expect(controls.getByTestId('controls-status')).toHaveText('Submitted: by hand');
  });

  test('pauses a drag midway while keeping the mouse button down, inspects the preview, then releases to commit', async ({ controls }) => {
    const timeline = controls.getByTestId('timeline');
    const box = await timeline.boundingBox();
    expect(box).not.toBeNull();
    const y = box!.y + box!.height / 2;
    await controls.mouse.move(box!.x + box!.width * 0.25, y);
    await controls.mouse.down();
    await controls.mouse.move(box!.x + box!.width * 0.5, y);
    await expect(controls.getByTestId('timeline-preview')).toHaveText('Preview 50%');
    await expect(controls.getByTestId('timeline-committed')).toHaveText('Uncommitted');
    await controls.mouse.move(box!.x + box!.width * 0.75, y);
    await expect(controls.getByTestId('timeline-preview')).toHaveText('Preview 75%');
    await expect(controls.getByTestId('timeline-committed')).toHaveText('Uncommitted');
    await controls.mouse.up();
    await expect(controls.getByTestId('timeline-committed')).toHaveText('Committed 75%');
    await expect(controls.getByTestId('timeline-preview')).toHaveText('Idle');
  });
});
