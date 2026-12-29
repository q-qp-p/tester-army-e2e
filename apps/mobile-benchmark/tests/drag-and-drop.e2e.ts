import type { Locator } from 'e2e';
import { QUICK, expect, openScenario, test } from './fixtures.ts';

type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>;

async function boxOf(locator: Locator, name: string): Promise<Box> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (box === null) throw new Error(`${name} has no box`);
  return box;
}

async function volumeOf(status: Locator): Promise<number> {
  const match = /^volume: (\d+)$/.exec((await status.textContent()) ?? '');
  return match === null ? Number.NaN : Number(match[1]);
}

test('dragTo drops the chip inside the drop zone and never outside it', QUICK, async ({ context, screen }) => {
  await openScenario(context, 'Drag And Drop');
  await screen.getByTestId('tab-drop').tap();
  await expect(screen.getByTestId('drop-status')).toHaveText('drop-status: waiting');
  await screen.getByTestId('drag-chip').dragTo(screen.getByTestId('drop-zone'));
  await expect(screen.getByTestId('drop-status')).toHaveText('drop-status: dropped');
  await expect(screen.getByTestId('missed-drops')).toHaveText('missed-drops: 0');
});

test('dragTo holds a reorder handle long enough to pick its row up and drops the row in the slot of the target handle', async ({ context, screen }) => {
  await openScenario(context, 'Drag And Drop');
  await screen.getByTestId('tab-reorder').tap();
  const order = screen.getByTestId('order');
  await expect(order).toHaveText('order: apple,banana,cherry,date,elder');
  await screen.getByTestId('handle-apple').dragTo(screen.getByTestId('handle-date'));
  await expect(order).toHaveText('order: banana,cherry,date,apple,elder');
  await expect(screen.getByTestId('early-drags')).toHaveText('early-drags: 0');
});

test('a tap at the right end of the slider track sets a volume of at least 95', async ({ context, screen }) => {
  await openScenario(context, 'Drag And Drop');
  await screen.getByTestId('tab-slider').tap();
  const status = screen.getByTestId('volume');
  await expect(status).toHaveText('volume: 30');
  const slider = screen.getByTestId('volume-slider');
  const track = await boxOf(slider, 'volume-slider');
  await slider.tap({ position: { x: track.width - 2, y: track.height / 2 } });
  await expect.poll(() => volumeOf(status)).toBeGreaterThanOrEqual(95);
});

test('a drag of the slider thumb to the left end of the track sets a volume of at most 5', async ({ context, screen }) => {
  await openScenario(context, 'Drag And Drop');
  await screen.getByTestId('tab-slider').tap();
  const status = screen.getByTestId('volume');
  await expect(status).toHaveText('volume: 30');
  const thumb = await boxOf(screen.getByTestId('volume-thumb'), 'volume-thumb');
  const track = await boxOf(screen.getByTestId('volume-slider'), 'volume-slider');
  const y = track.y + track.height / 2;
  await screen.swipe({ from: { x: thumb.x + thumb.width / 2, y }, to: { x: track.x + 1, y } });
  await expect.poll(() => volumeOf(status)).toBeLessThanOrEqual(5);
});

test('the volume buttons step the slider by 10', async ({ context, screen }) => {
  await openScenario(context, 'Drag And Drop');
  await screen.getByTestId('tab-slider').tap();
  const status = screen.getByTestId('volume');
  await expect(status).toHaveText('volume: 30');
  await screen.getByTestId('volume-up').tap();
  await expect(status).toHaveText('volume: 40');
  await screen.getByTestId('volume-down').tap();
  await expect(status).toHaveText('volume: 30');
  await screen.getByTestId('volume-down').tap();
  await expect(status).toHaveText('volume: 20');
});

test('a left swipe on a mail row reveals its delete button, and the tap on it removes that row only', async ({ context, screen }) => {
  await openScenario(context, 'Drag And Drop');
  await screen.getByTestId('tab-swipe-row').tap();
  await expect(screen.getByTestId('rows-left')).toHaveText('rows-left: 12');
  await expect(screen.getByTestId(/^delete-\d+$/)).toHaveCount(0);
  await screen.getByTestId('mail-row-2').swipe({ direction: 'right' });
  await screen.getByTestId('delete-2').tap();
  await expect(screen.getByTestId('rows-left')).toHaveText('rows-left: 11');
  await expect(screen.getByTestId('mail-row-2')).toHaveCount(0);
  await expect(screen.getByTestId('mail-row-1')).toBeVisible();
  await expect(screen.getByTestId('mail-row-3')).toBeVisible();
  await expect(screen.getByTestId('row-opened')).toHaveText('row-opened: none');
});

test('a vertical scroll over rows that swipe sideways reaches the last row without opening one, and the tap opens that row', async ({ context, screen }) => {
  await openScenario(context, 'Drag And Drop');
  await screen.getByTestId('tab-swipe-row').tap();
  const last = screen.getByTestId('mail-row-12');
  await screen.getByTestId('mail-list').scrollUntilVisible(last, { direction: 'down' });
  await expect(screen.getByTestId(/^delete-\d+$/)).toHaveCount(0);
  await last.tap();
  await expect(screen.getByTestId('row-opened')).toHaveText('row-opened: mail-row-12');
  await expect(screen.getByTestId('rows-left')).toHaveText('rows-left: 12');
});
