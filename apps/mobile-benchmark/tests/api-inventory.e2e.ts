import { existsSync } from 'node:fs';
import { QUICK, expect, openScenario, test } from './fixtures.ts';

async function refusal(run: () => Promise<unknown>): Promise<string | undefined> {
  return run().then(
    () => undefined,
    (error: unknown) => (error as { code?: string }).code,
  );
}

test.describe('api inventory', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Control Inventory');
  });

  test('click and dblclick act as tap and doubleTap do', async ({ screen }) => {
    await screen.getByTestId('tab-gestures').click();
    await screen.getByTestId('double-tap-target').dblclick();
    await expect(screen.getByTestId('gesture-status')).toHaveText('gesture: double tap');
  });

  test('doubleTapAt double taps the point it is given', async ({ screen }) => {
    await screen.getByTestId('tab-gestures').tap();
    const box = await screen.getByTestId('double-tap-target').boundingBox();
    if (box === null) throw new Error('the double tap target has no box');
    await screen.doubleTapAt({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await expect(screen.getByTestId('gesture-status')).toHaveText('gesture: double tap');
  });

  test('pressSequentially types into a cleared field key by key', QUICK, async ({ screen }) => {
    const name = screen.getByTestId('name-input');
    await name.clear();
    await name.pressSequentially('Ada');
    await expect(screen.getByTestId('name-echo')).toHaveText('name: Ada');
  });

  test('an agent-device selector and an or() fallback both resolve the same field', async ({ screen }) => {
    await expect(screen.locator('id=name-input')).toHaveValue('Ada Lovelace');
    await expect(screen.getByTestId('no-such-control').or(screen.getByTestId('name-input'))).toHaveValue('Ada Lovelace');
  });

  test('tree prints the screen from its root down to a named field', async ({ screen }) => {
    await expect(screen.getByTestId('name-input')).toBeVisible();
    const tree = await screen.tree();
    expect(tree.startsWith('#root screen')).toBe(true);
    expect(tree).toContain('Name field');
  });

  test('a recording the test starts and stops is a video file on disk', { video: 'off' }, async ({ screen }) => {
    await screen.startRecording({ name: 'inventory' });
    await screen.getByTestId('tab-gestures').tap();
    await expect(screen.getByTestId('double-tap-target')).toBeVisible();
    const [video] = await screen.stopRecording();
    if (!('path' in video)) throw new Error('the recording is a link, not a local file');
    expect(video.path.endsWith('.mp4')).toBe(true);
    expect(existsSync(video.path)).toBe(true);
  });

  test('actions and reads a device cannot do are refused, not ignored', async ({ app, screen }) => {
    const name = screen.getByTestId('name-input');
    await expect(name).toBeVisible();
    expect(await refusal(() => name.hover())).toBe('UNSUPPORTED_CAPABILITY');
    expect(await refusal(() => name.blur())).toBe('UNSUPPORTED_CAPABILITY');
    expect(await refusal(() => expect(name).toHaveClass('TextField', { timeout: 2_000 }))).toBe('UNSUPPORTED_CAPABILITY');
    expect(await refusal(() => app.logs.snapshot())).toBe('UNSUPPORTED_CAPABILITY');
    expect(await refusal(() => app.errors.snapshot())).toBe('UNSUPPORTED_CAPABILITY');
  });
});

test('scrollIntoView brings a row the list edge cuts off into the viewport', async ({ context, screen }) => {
  await openScenario(context, 'List Edges');
  await screen.getByTestId('tab-sliver').tap();
  const row = screen.getByTestId('sliver-row-6');
  await expect(screen.getByTestId('sliver-row-5')).toBeVisible();
  await row.scrollIntoView();
  await expect(screen.getByTestId('sliver-action-6')).toBeInViewport();
});
