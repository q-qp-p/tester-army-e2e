import type { MobileScreen } from '@e2e-dev/mobile';
import { QUICK, expect, knownGap, openScenario, test } from './fixtures.ts';

const BUTTONS = [
  ['rect-button', 'rect'],
  ['borderless-button', 'borderless'],
  ['gesture-pressable', 'pressable'],
  ['gesture-opacity', 'opacity'],
] as const;

const COUNTERS = ['rect', 'borderless', 'pressable', 'opacity', 'far'] as const;

async function expectPresses(screen: MobileScreen, pressed: Partial<Record<(typeof COUNTERS)[number], number>>): Promise<void> {
  for (const name of COUNTERS) {
    await expect(screen.getByTestId(`${name}-presses`)).toHaveText(`${name}-presses: ${pressed[name] ?? 0}`);
  }
}

test.describe('gesture handler', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Gesture Handler');
  });

  test('a tap on each gesture button inside a gesture scroll view raises that button\'s counter and no other', QUICK, async ({ screen }) => {
    await screen.getByTestId('tab-buttons').tap();
    const pressed: Partial<Record<(typeof COUNTERS)[number], number>> = {};
    for (const [id, name] of BUTTONS) {
      await screen.getByTestId(id).tap();
      pressed[name] = 1;
      await expectPresses(screen, pressed);
    }
  });

  test('a tap reaches a native gesture button scrolled into view at the end of a gesture scroll view', async ({ screen }) => {
    await screen.getByTestId('tab-buttons').tap();
    const far = screen.getByTestId('far-button');
    await screen.getByTestId('buttons-scroll').scrollUntilVisible(far, { direction: 'down' });
    await far.tap();
    await expectPresses(screen, { far: 1 });
  });

  test('dragTo drops a card that moves on the UI thread into one zone, then from there into the other, and it never springs back', async ({ screen }) => {
    await screen.getByTestId('tab-pan').tap();
    const card = screen.getByTestId('pan-card');
    await expect(screen.getByTestId('dropped')).toHaveText('dropped: none');
    await card.dragTo(screen.getByTestId('drop-left'));
    await expect(screen.getByTestId('dropped')).toHaveText('dropped: left');
    await expect(screen.getByTestId('drops')).toHaveText('drops: 1');
    await card.dragTo(screen.getByTestId('drop-right'));
    await expect(screen.getByTestId('dropped')).toHaveText('dropped: right');
    await expect(screen.getByTestId('drops')).toHaveText('drops: 2');
    await expect(screen.getByTestId('returns')).toHaveText('returns: 0');
  });

  test('a card dropped outside both zones springs back once and lands in neither', async ({ screen }) => {
    await screen.getByTestId('tab-pan').tap();
    await screen.getByTestId('pan-card').dragTo(screen.getByTestId('no-drop-strip'));
    await expect(screen.getByTestId('returns')).toHaveText('returns: 1');
    await expect(screen.getByTestId('dropped')).toHaveText('dropped: none');
    await expect(screen.getByTestId('drops')).toHaveText('drops: 0');
  });

  test('a left swipe on a row reveals Archive and Delete, and the tap on Archive records it for that row without pressing the row', async ({ screen }) => {
    await screen.getByTestId('tab-swipe-row').tap();
    await expect(screen.getByTestId('archive-2')).toBeHidden();
    await expect(screen.getByTestId('delete-2')).toBeHidden();
    await screen.getByTestId('swipe-row-2').swipe({ direction: 'right' });
    await expect(screen.getByTestId('open-row')).toHaveText('open-row: swipe-row-2');
    await expect(screen.getByTestId('delete-2')).toBeVisible();
    await screen.getByTestId('archive-2').tap();
    await expect(screen.getByTestId('row-action')).toHaveText('row-action: archive-2');
    await expect(screen.getByTestId('action-count')).toHaveText('action-count: 1');
    await expect(screen.getByTestId('open-row')).toHaveText('open-row: none');
    await expect(screen.getByTestId('row-presses')).toHaveText('row-presses: 0');
  });

  test('the tap on Delete of a swiped row records that row only, with the rows around it closed and unpressed', async ({ screen }) => {
    await screen.getByTestId('tab-swipe-row').tap();
    await screen.getByTestId('swipe-row-4').swipe({ direction: 'right' });
    await expect(screen.getByTestId('open-row')).toHaveText('open-row: swipe-row-4');
    await expect(screen.getByTestId('delete-3')).toBeHidden();
    await expect(screen.getByTestId('delete-5')).toBeHidden();
    await screen.getByTestId('delete-4').tap();
    await expect(screen.getByTestId('row-action')).toHaveText('row-action: delete-4');
    await expect(screen.getByTestId('action-count')).toHaveText('action-count: 1');
    await expect(screen.getByTestId('row-presses')).toHaveText('row-presses: 0');
  });

  test('a tap on a closed swipe row presses that row once and opens no actions', async ({ screen }) => {
    await screen.getByTestId('tab-swipe-row').tap();
    await screen.getByTestId('swipe-row-3').tap();
    await expect(screen.getByTestId('row-presses')).toHaveText('row-presses: 1');
    await expect(screen.getByTestId('last-row')).toHaveText('last-row: swipe-row-3');
    await expect(screen.getByTestId('open-row')).toHaveText('open-row: none');
    await expect(screen.getByTestId('action-count')).toHaveText('action-count: 0');
  });

  test('a 300 ms hold fails a long press gesture that needs 800 ms, and the default long press activates it once', async ({ screen }) => {
    await screen.getByTestId('tab-long-press').tap();
    const tile = screen.getByTestId('hold-tile');
    await tile.longPress({ duration: 300 });
    await expect(screen.getByTestId('short-holds')).toHaveText('short-holds: 1');
    await expect(screen.getByTestId('long-presses')).toHaveText('long-presses: 0');
    await tile.longPress();
    await expect(screen.getByTestId('long-presses')).toHaveText('long-presses: 1');
    await expect(screen.getByTestId('short-holds')).toHaveText('short-holds: 1');
    await expect(screen.getByTestId('single-taps')).toHaveText('single-taps: 0');
    await expect(screen.getByTestId('double-taps')).toHaveText('double-taps: 0');
  });

  test('a double tap counts once as a double tap and a later single tap once as a single tap', async ({ context, screen }) => {
    await screen.getByTestId('tab-long-press').tap();
    const tile = screen.getByTestId('tap-tile');
    await tile.doubleTap();
    knownGap(context, { iosDevice: 'the two taps of doubleTap arrive too far apart, so the tile counts two single taps and no double tap' });
    await expect(screen.getByTestId('double-taps')).toHaveText('double-taps: 1');
    await expect(screen.getByTestId('single-taps')).toHaveText('single-taps: 0');
    await tile.tap();
    await expect(screen.getByTestId('single-taps')).toHaveText('single-taps: 1');
    await expect(screen.getByTestId('double-taps')).toHaveText('double-taps: 1');
    await expect(screen.getByTestId('long-presses')).toHaveText('long-presses: 0');
    await expect(screen.getByTestId('short-holds')).toHaveText('short-holds: 0');
  });

  test('a tap on an item that slides in over 600 ms presses that item and not the one it pushes down', async ({ screen }) => {
    await screen.getByTestId('tab-layout').tap();
    await expect(screen.getByTestId('item-presses')).toHaveText('item-presses: a=0 b=0 c=0 d=0');
    await screen.getByTestId('add-item').tap();
    await screen.getByTestId('layout-item-e').tap();
    await expect(screen.getByTestId('item-presses')).toHaveText('item-presses: e=1 a=0 b=0 c=0 d=0');
  });

  test('a tap on the neighbour of a removed item, while the gap closes over 600 ms, presses that neighbour and no other item', async ({ screen }) => {
    await screen.getByTestId('tab-layout').tap();
    await expect(screen.getByTestId('item-presses')).toHaveText('item-presses: a=0 b=0 c=0 d=0');
    await screen.getByTestId('remove-b').tap();
    await screen.getByTestId('layout-item-c').tap();
    await expect(screen.getByTestId('item-presses')).toHaveText('item-presses: a=0 c=1 d=0');
  });
});
