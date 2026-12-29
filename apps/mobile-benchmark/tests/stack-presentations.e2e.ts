import type { MobileContext, MobileScreen } from '@e2e-dev/mobile';
import { attempt, expect, flakyGap, openScenario, QUICK, test } from './fixtures.ts';

const REFUSAL = { timeout: 5_000 };
const LEFT_BY = ['header', 'system', 'swipe'] as const;

function headerBack(context: MobileContext) {
  const { screen } = context;
  return context.platform === 'ios' ? screen.getByTestId('BackButton') : screen.getByRole('button', 'Navigate up');
}

async function keepDraft(context: MobileContext): Promise<void> {
  const { screen } = context;
  await screen.getByTestId('tab-guard').tap();
  await screen.getByTestId('open-guard').tap();
  await screen.getByTestId('note-input').fill('Draft');
  await expect(screen.getByTestId('note-length')).toHaveText('note-length: 5');
  if (context.platform === 'android') await screen.keyboard.dismiss();
  await headerBack(context).tap();
  await screen.getByRole('button', /^keep$/i).tap();
  await expect(screen.getByTestId('form-prompts')).toHaveText('form-prompts: 1');
  await expect(screen.getByTestId('note-input')).toHaveValue('Draft');
}

async function leftBy(screen: MobileScreen): Promise<Record<(typeof LEFT_BY)[number], number>> {
  const counts = { header: 0, system: 0, swipe: 0 };
  for (const way of LEFT_BY) {
    const text = (await screen.getByTestId(`left-by-${way}`).textContent()) ?? '';
    counts[way] = Number(text.replace(`left-by-${way}: `, ''));
  }
  return counts;
}

test.describe('stack presentations', () => {
  test.beforeEach(async ({ context }) => {
    await openScenario(context, 'Stack Presentations');
  });

  test('a tap on the button behind an open form sheet is refused and presses nothing', QUICK, async ({ screen }) => {
    await screen.getByTestId('open-sheet').tap();
    await expect(screen.getByTestId('sheet-detent')).toHaveText('sheet-detent: 0');
    const tap = await attempt(screen.getByTestId('behind-button').tap(REFUSAL));
    expect(tap).toBe('refused');
    await expect(screen.getByTestId('sheet-behind-presses')).toHaveText('sheet-behind-presses: 0');
    await screen.getByTestId('sheet-confirm').tap();
    await expect(screen.getByTestId('sheet-result')).toHaveText('sheet-result: confirmed');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('dragging a form sheet from its first detent to its second reveals the button below the fold, and the tap on it reports back', async ({ screen }) => {
    await screen.getByTestId('open-sheet').tap();
    await expect(screen.getByTestId('sheet-shown')).toHaveText('sheet-shown: yes');
    await expect(screen.getByTestId('sheet-detent')).toHaveText('sheet-detent: 0');
    const low = screen.getByTestId('sheet-low-action');
    await expect(low).toBeHidden();
    const title = await screen.getByTestId('sheet-title').boundingBox();
    if (title === null) throw new Error('the sheet title has no box');
    const { width, height } = await screen.viewport();
    const y = title.y + title.height / 2;
    await screen.swipe({ from: { x: width / 2, y }, to: { x: width / 2, y: y - height * 0.45 }, duration: 1_000 });
    await expect(screen.getByTestId('sheet-detent')).toHaveText('sheet-detent: 1');
    await low.tap();
    await expect(screen.getByTestId('sheet-result')).toHaveText('sheet-result: low-action');
    await expect(screen.getByTestId('behind-presses')).toHaveText('behind-presses: 0');
  });

  test('a modal and a full screen modal each close by their own button and report back once', async ({ screen }) => {
    await screen.getByTestId('tab-modals').tap();
    for (const [index, kind] of ['modal', 'full-screen-modal'].entries()) {
      await screen.getByTestId(`open-${kind}`).tap();
      await expect(screen.getByTestId('presented')).toHaveText(`presented: ${kind}`);
      await screen.getByTestId(`close-${kind}`).tap();
      await expect(screen.getByTestId('last-closed')).toHaveText(`last-closed: ${kind}`);
      await expect(screen.getByTestId('modal-closes')).toHaveText(`modal-closes: ${index + 1}`);
    }
    await expect(screen.getByTestId('under-presses')).toHaveText('under-presses: 0');
  });

  test('a tap on a button under an open transparent modal is refused and presses neither the button nor the backdrop', async ({ screen }) => {
    await screen.getByTestId('tab-modals').tap();
    await screen.getByTestId('open-transparent-modal').tap();
    await expect(screen.getByTestId('close-transparent-modal')).toBeVisible();
    const tap = await attempt(screen.getByTestId('under-button').tap(REFUSAL));
    await screen.getByTestId('close-transparent-modal').tap();
    await expect(screen.getByTestId('last-closed')).toHaveText('last-closed: transparent-modal');
    await expect(screen.getByTestId('modal-closes')).toHaveText('modal-closes: 1');
    await expect(screen.getByTestId('under-presses')).toHaveText('under-presses: 0');
    await screen.getByTestId('open-transparent-modal').tap();
    await expect(screen.getByTestId('modal-backdrop-presses')).toHaveText('modal-backdrop-presses: 0');
    expect(tap).toBe('refused');
  });

  test('typing in the header search bar filters 40 rows to the eight that match, and a tap on one presses that row', async ({ context, screen }) => {
    await screen.getByTestId('tab-search').tap();
    await screen.getByTestId('open-catalog').tap();
    await expect(screen.getByTestId('matches')).toHaveText('matches: 40');
    if (context.platform === 'android') await screen.getByLabel('Search').tap();
    await screen.getByRole('textbox', /Search catalog/).fill('fox');
    await expect(screen.getByTestId('matches')).toHaveText('matches: 8');
    await expect(screen.getByTestId('catalog-amber-bear')).toHaveCount(0);
    await screen.getByTestId('catalog-coral-fox').tap();
    await expect(screen.getByTestId('catalog-row-pressed')).toHaveText('catalog-row-pressed: Coral Fox');
  });

  test('each header button on the right does its own job once: one reverses the list, the other reports its action', async ({ context, screen }) => {
    await screen.getByTestId('tab-search').tap();
    await screen.getByTestId('open-catalog').tap();
    await expect(screen.getByTestId('order')).toHaveText('order: a-z');
    if (context.platform === 'ios') {
      await screen.getByRole('button', 'Sort').tap();
      await expect(screen.getByTestId('order')).toHaveText('order: z-a');
      await expect(screen.getByTestId('catalog-header-action')).toHaveText('catalog-header-action: none');
      await screen.getByRole('button', 'More').tap();
      await screen.getByRole('button', 'Mark all').tap();
      await expect(screen.getByTestId('catalog-header-action')).toHaveText('catalog-header-action: mark-all');
    } else {
      await screen.getByTestId('header-sort').tap();
      await expect(screen.getByTestId('order')).toHaveText('order: z-a');
      await expect(screen.getByTestId('catalog-header-action')).toHaveText('catalog-header-action: none');
      await screen.getByTestId('header-more').tap();
      await expect(screen.getByTestId('catalog-header-action')).toHaveText('catalog-header-action: more');
    }
    await expect(screen.getByTestId('order')).toHaveText('order: z-a');
    await expect(screen.getByTestId('catalog-teal-lynx')).toBeVisible();
  });

  test('the header back button of a form with unsaved text asks first, and Keep stays on the form with the text intact', async ({ context, screen }) => {
    await keepDraft(context);
    await expect(screen.getByTestId('note-length')).toHaveText('note-length: 5');
  });

  test('going back a second time from the form asks again, and Discard leaves it', async ({ context, screen }) => {
    flakyGap(context, {
      ios: 'screen.back() pressed the header back button right after the first prompt was answered and now and then no prompt followed within a second, which it reports as an unknown outcome; failed 2 of 9 runs on the simulator',
    });
    await keepDraft(context);
    await screen.back();
    await screen.getByRole('button', /^discard$/i).tap();
    await expect(screen.getByTestId('guard-result')).toHaveText('guard-result: discarded');
    await expect(screen.getByTestId('guard-prompts')).toHaveText('guard-prompts: 2');
  });

  test('the header back button leaves a pushed screen once, counted as the header', async ({ context, screen }) => {
    await screen.getByTestId('tab-back').tap();
    await screen.getByTestId('open-detail').tap();
    await expect(screen.getByTestId('detail-shown')).toBeVisible();
    await headerBack(context).tap();
    await expect.poll(() => leftBy(screen)).toEqual({ header: 1, system: 0, swipe: 0 });
    await expect(screen.getByTestId('open-detail')).toBeVisible();
  });

  test('the system back action leaves a pushed screen exactly once', async ({ context, screen }) => {
    await screen.getByTestId('tab-back').tap();
    await screen.getByTestId('open-detail').tap();
    await expect(screen.getByTestId('detail-shown')).toBeVisible();
    await screen.back();
    if (context.platform === 'android') {
      await expect.poll(() => leftBy(screen)).toEqual({ header: 0, system: 1, swipe: 0 });
    } else {
      await expect.poll(async () => Object.values(await leftBy(screen)).reduce((sum, count) => sum + count)).toBe(1);
    }
    await expect(screen.getByTestId('open-detail')).toBeVisible();
  });

  test('a swipe from the left edge leaves a pushed screen once, counted as the swipe', { platforms: ['ios'] }, async ({ screen }) => {
    await screen.getByTestId('tab-back').tap();
    await screen.getByTestId('open-detail').tap();
    await expect(screen.getByTestId('detail-shown')).toBeVisible();
    await screen.swipe({ from: { x: 2, y: '50%' }, to: { x: '85%', y: '50%' } });
    await expect.poll(() => leftBy(screen)).toEqual({ header: 0, system: 0, swipe: 1 });
    await expect(screen.getByTestId('open-detail')).toBeVisible();
  });
});
