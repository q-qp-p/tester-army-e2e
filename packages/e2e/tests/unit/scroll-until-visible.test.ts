import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineError, resolveExpression, type NodeRef, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { sleep } from '@e2e-dev/core/lib/internal/time';
import type { Locator, Screen } from '@e2e-dev/core/lib/types';
import { invalid } from '../helpers/invalid.ts';
import { screenOver } from '../helpers/screen-over.ts';

const TARGET: SemanticNode = { ref: { id: 'target', revision: '' }, role: 'button', name: 'Accept', text: 'Accept' };
const HIDDEN_TARGET: SemanticNode = { ...TARGET, states: { hidden: true } };
const feed = (...children: readonly SemanticNode[]): SemanticNode => ({
  ref: { id: 'feed', revision: '' },
  role: 'list',
  name: 'Feed',
  ...(children.length === 0 ? {} : { children }),
});
const ROOT: NodeRef = { id: 'root', revision: '' };
const VIEWPORT = { width: 390, height: 844 } as const;
const SWIPE_MS = 16;
type ScrollOptions = Parameters<Screen['scrollUntilVisible']>[1];

interface Swipe {
  readonly ref: string;
  readonly direction: string;
  readonly distance: number;
  readonly durationMs: number;
  readonly continuation?: true;
}

const STEP = { distance: 0.65, durationMs: 800 } as const;

interface ScrollScript {
  readonly screens: readonly (readonly SemanticNode[])[];
  readonly swipeable?: boolean;
  readonly hang?: boolean | number;
  readonly refuse?: 'unsent' | 'part' | 'always' | 'committed';
  readonly bringsIntoView?: boolean;
  readonly intoViewFails?: 'timeout' | 'budget' | 'stale' | 'gone' | 'cancelled' | 'cut' | 'committed' | 'moving' | 'hidden' | 'hang' | 'hiddenHang' | 'aborted';
  readonly readTimesOutAfterIntoView?: boolean;
  readonly abort?: AbortController;
  readonly attemptMs?: number;
  readonly swipeMs?: number;
  readonly actionTimeout?: number;
}

async function scrollScreen(script: ScrollScript) {
  const swipes: Swipe[] = [];
  const broughtIntoView: string[] = [];
  const located: string[] = [];
  let staleOnce = script.intoViewFails === 'stale';
  let gone = false;
  let hidden = false;
  let intoViewFailed = false;
  const current = (): readonly SemanticNode[] =>
    (script.screens[Math.min(swipes.length, script.screens.length - 1)] ?? [])
      .filter((node) => !gone || node.ref.id !== TARGET.ref.id)
      .map((node) => (hidden && node.ref.id === TARGET.ref.id ? HIDDEN_TARGET : node));
  const tooShort = (code: 'OPERATION_TIMEOUT' | 'ACTION_MAY_HAVE_COMMITTED', text: string) =>
    new EngineError(code, text, { retryable: false, cause: new EngineError('OPERATION_TIMEOUT', 'the drags take longer than the time left', { retryable: false }) });
  const { screen, steps } = await screenOver({
    observe: () => ({ root: { ref: ROOT, role: 'root', children: current() }, viewport: VIEWPORT }),
    locate: (expression) => {
      if (script.readTimesOutAfterIntoView === true && intoViewFailed) throw new EngineError('OPERATION_TIMEOUT', 'the read did not answer', { retryable: false });
      const found = resolveExpression(expression, current());
      located.push(...found.map((node) => node.ref.id));
      return found;
    },
    ...(script.swipeable === false
      ? {}
      : {
          actions: script.bringsIntoView === true ? ['swipe', 'scrollIntoView'] : ['swipe'],
          perform: async (ref, action, operation) => {
            if (action.kind === 'scrollIntoView') {
              intoViewFailed = script.intoViewFails !== undefined;
              if (script.intoViewFails === 'timeout') throw new EngineError('OPERATION_TIMEOUT', 'the drag takes 800 ms, but only 300 ms are left', { retryable: false });
              if (script.intoViewFails === 'budget') throw tooShort('ACTION_MAY_HAVE_COMMITTED', 'the first drag went out, and the next one no longer fits');
              if (script.intoViewFails === 'cancelled') throw new EngineError('CANCELLED', 'scrollIntoView cancelled', { retryable: false });
              if (script.intoViewFails === 'cut') {
                await sleep(operation.timeoutMs);
                throw tooShort('ACTION_MAY_HAVE_COMMITTED', 'the drag never answered; its input may have been dispatched');
              }
              if (script.intoViewFails === 'committed') throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the window closed while the input was sent', { retryable: false });
              if (script.intoViewFails === 'moving') throw new EngineError('NOT_ACTIONABLE', 'the element cannot be scrolled into view: it is still moving', { retryable: false });
              if (script.intoViewFails === 'hidden') {
                hidden = true;
                throw new EngineError('NOT_ACTIONABLE', 'the element cannot be scrolled into view: it is still moving', { retryable: false });
              }
              if (script.intoViewFails === 'aborted') {
                script.abort?.abort();
                throw new EngineError('OPERATION_TIMEOUT', 'the scroll was cut short', { retryable: false });
              }
              if (script.intoViewFails === 'hang' || script.intoViewFails === 'hiddenHang') {
                hidden = script.intoViewFails === 'hiddenHang';
                await sleep(operation.timeoutMs);
                throw new EngineError('OPERATION_TIMEOUT', 'the element was still moving when the time ran out', { retryable: false });
              }
              if (script.intoViewFails === 'gone') {
                gone = true;
                throw new EngineError('NODE_STALE', 'the node left the screen', { retryable: true });
              }
              if (staleOnce) {
                staleOnce = false;
                throw new EngineError('NODE_STALE', 'the node changed since it was read', { retryable: true });
              }
              broughtIntoView.push(ref.id);
              return;
            }
            if (action.kind !== 'swipe') throw new Error(`unexpected ${action.kind}`);
            if (script.refuse === 'always') throw new EngineError('NOT_ACTIONABLE', 'the window has nothing that scrolls', { retryable: false });
            if (script.refuse === 'committed') throw new EngineError('ACTION_MAY_HAVE_COMMITTED', 'the window closed while the input was sent', { retryable: false });
            if (script.hang !== undefined && script.hang !== false) {
              const budget = script.hang === true ? operation.timeoutMs : script.hang;
              await sleep(budget);
              throw new EngineError('OPERATION_TIMEOUT', `swipe exceeded ${budget} ms`, { retryable: false });
            }
            if (script.refuse !== undefined && Math.ceil(action.distance / STEP.distance) * action.durationMs >= operation.timeoutMs) {
              throw script.refuse === 'unsent'
                ? tooShort('OPERATION_TIMEOUT', 'nothing was sent')
                : tooShort('ACTION_MAY_HAVE_COMMITTED', 'the swipe sent part of its input');
            }
            await sleep(script.swipeMs ?? SWIPE_MS);
            swipes.push({ ref: ref.id, direction: action.direction, distance: action.distance, durationMs: action.durationMs, ...(action.continuation ? { continuation: true } : {}) });
          },
        }),
    timeoutMs: script.actionTimeout ?? 1_000,
    ...(script.attemptMs === undefined ? {} : { attemptMs: script.attemptMs }),
    ...(script.abort === undefined ? {} : { signal: script.abort.signal }),
  });
  return { screen, steps, swipes, broughtIntoView, located };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setTimerTickMode('nextTimerAsync');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('screen.scrollUntilVisible', () => {
  it('on a locator, swipes that node instead of the viewport, so a scroll container pages', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[feed()], [feed()], [feed(TARGET)]] });
    await screen.getByRole('list', { name: 'Feed' }).scrollUntilVisible(screen.getByText('Accept'));
    expect(swipes).toEqual([
      { ref: 'feed', direction: 'down', ...STEP },
      { ref: 'feed', direction: 'down', ...STEP, continuation: true },
    ]);
  });

  it('takes a direction, a distance, and a duration for each step, on the screen and on a locator', async () => {
    const viewport = await scrollScreen({ screens: [[], [TARGET]] });
    await viewport.screen.scrollUntilVisible(viewport.screen.getByText('Accept'), { direction: 'up', distance: 0.4, duration: 150 });
    expect(viewport.swipes).toEqual([{ ref: 'root', direction: 'up', distance: 0.4, durationMs: 150 }]);
    const { screen, swipes } = await scrollScreen({ screens: [[feed()], [feed(TARGET)]] });
    await screen.getByRole('list', { name: 'Feed' }).scrollUntilVisible(screen.getByText('Accept'), { direction: 'right', duration: 1500 });
    expect(swipes).toEqual([{ ref: 'feed', direction: 'right', distance: 0.65, durationMs: 1500 }]);
  });

  it.each([
    ['a distance of 0', { distance: 0 }],
    ['a distance above 1', { distance: 1.5 }],
    ['a duration below 16 ms', { duration: 10 }],
    ['a duration that is not a whole number', { duration: 400.5 }],
    ['a direction that is not up, down, left, or right', { direction: 'dowm' }],
    ['a direction of null', { direction: null }],
    ['a distance of null', { distance: null }],
    ['the removed momentum option', { momentum: 'slow' }],
  ])('refuses %s before any swipe', async (_label, options) => {
    const { screen, swipes } = await scrollScreen({ screens: [[], [TARGET]] });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'), invalid<ScrollOptions>(options))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(swipes).toEqual([]);
  });

  it('returns at once when the target is already visible, with no swipe', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[TARGET]] });
    await screen.scrollUntilVisible(screen.getByText('Accept'));
    expect(swipes).toEqual([]);
  });

  it('brings a target visible on the first read into view without swiping, acting on the node it just read', async () => {
    const { screen, swipes, broughtIntoView, located } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true });
    await screen.scrollUntilVisible(screen.getByText('Accept'));
    expect(swipes).toEqual([]);
    expect(broughtIntoView).toEqual(['target']);
    expect(located).toEqual(['target']);
  });

  it('brings the target into view after a step', async () => {
    const { screen, swipes, broughtIntoView } = await scrollScreen({ screens: [[], [TARGET]], bringsIntoView: true });
    await screen.scrollUntilVisible(screen.getByText('Accept'));
    expect(swipes).toEqual([{ ref: 'root', direction: 'down', ...STEP }]);
    expect(broughtIntoView).toEqual(['target']);
  });

  it('locates the target again when the node it read went stale', async () => {
    const { screen, broughtIntoView, located } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'stale' });
    await screen.scrollUntilVisible(screen.getByText('Accept'));
    expect(broughtIntoView).toEqual(['target']);
    expect(located).toEqual(['target', 'target']);
  });

  it('passes once the target is visible, when bringing it into view no longer fits the time left', async () => {
    const first = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'timeout' });
    await first.screen.scrollUntilVisible(first.screen.getByText('Accept'));
    const { screen, swipes } = await scrollScreen({ screens: [[], [TARGET]], bringsIntoView: true, intoViewFails: 'timeout' });
    await screen.scrollUntilVisible(screen.getByText('Accept'));
    expect(swipes).toEqual([{ ref: 'root', direction: 'down', ...STEP }]);
  });

  it('passes once the target is visible, when a later drag bringing it into view no longer fits the time left', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[], [TARGET]], bringsIntoView: true, intoViewFails: 'budget' });
    await screen.scrollUntilVisible(screen.getByText('Accept'));
    expect(swipes).toEqual([{ ref: 'root', direction: 'down', ...STEP }]);
  });

  it('passes once the target still reads as visible, when the deadline cuts off a drag bringing it into view that may have committed', async () => {
    const { screen, swipes, located } = await scrollScreen({ screens: [[], [TARGET]], bringsIntoView: true, intoViewFails: 'cut' });
    await screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 300 });
    expect(swipes).toEqual([{ ref: 'root', direction: 'down', ...STEP }]);
    expect(located).toEqual(['target', 'target']);
  });

  it('passes once the target is visible, when the engine refuses to bring it into view because it keeps moving', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[], [TARGET]], bringsIntoView: true, intoViewFails: 'moving' });
    await screen.scrollUntilVisible(screen.getByText('Accept'));
    expect(swipes).toEqual([{ ref: 'root', direction: 'down', ...STEP }]);
  });

  it('gives up bringing a visible target that never stops moving into view after 10 seconds, and passes', async () => {
    const { screen } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'hang', attemptMs: 60_000 });
    const started = Date.now();
    await screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 30_000 });
    expect(Date.now() - started).toBe(10_000);
  });

  it('gives up bringing a visible target that never stops moving into view when a shorter timeout ends, and passes once it still reads as visible', async () => {
    const { screen, located } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'hang', attemptMs: 60_000 });
    const started = Date.now();
    await screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 3_000 });
    expect(Date.now() - started).toBe(3_000);
    expect(located).toEqual(['target', 'target']);
  });

  it('fails with the read timeout when the read after a failed scroll into view times out before the search timeout', async () => {
    const { screen } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'moving', readTimesOutAfterIntoView: true });
    const failure = await screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 5_000 }).catch((cause: unknown) => cause);
    expect(failure).not.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(failure).toMatchObject({ cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) });
  });

  it('fails as LOCATOR_NOT_FOUND when the read after a scroll into view that used up the timeout times out', async () => {
    const { screen } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'hang', readTimesOutAfterIntoView: true, attemptMs: 60_000 });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 3_000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
  });

  it('fails as LOCATOR_NOT_FOUND on a target hidden while bringing it into view uses up the timeout', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'hiddenHang', attemptMs: 60_000 });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 3_000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(swipes).toEqual([]);
  });

  it('keeps searching for a target hidden after it was read visible, when bringing it into view fails', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'hidden' });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 250 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(swipes.length).toBeGreaterThanOrEqual(1);
  });

  it('fails as CANCELLED when the test is cancelled while the visible target is brought into view', async () => {
    const { screen } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'aborted', abort: new AbortController() });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'))).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('keeps bringing the target into view that may have committed for another reason as the failure it is', async () => {
    const { screen } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'committed' });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 15_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      cause: expect.objectContaining({ code: 'ACTION_MAY_HAVE_COMMITTED' }),
    });
  });

  it('passes on a target that a step past the deadline showed, without bringing it into view', async () => {
    const { screen, swipes, broughtIntoView } = await scrollScreen({ screens: [[], [TARGET]], bringsIntoView: true, intoViewFails: 'gone', swipeMs: 150 });
    await screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 100 });
    expect(swipes).toEqual([{ ref: 'root', direction: 'down', ...STEP }]);
    expect(broughtIntoView).toEqual([]);
  });

  it('fails as LOCATOR_NOT_FOUND when the visible target leaves the screen before it is brought into view', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'gone' });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 250 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
    expect(swipes.length).toBeGreaterThanOrEqual(1);
  });

  it('fails as CANCELLED when bringing the visible target into view is cancelled', async () => {
    const { screen } = await scrollScreen({ screens: [[TARGET]], bringsIntoView: true, intoViewFails: 'cancelled' });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'))).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('marks only repeat swipes within the same viewport search', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[], [], [TARGET], [feed()]] });
    await screen.scrollUntilVisible(screen.getByText('Accept'));
    await screen.scrollUntilVisible(screen.getByRole('list'));
    expect(swipes).toEqual([
      { ref: 'root', direction: 'down', ...STEP },
      { ref: 'root', direction: 'down', ...STEP, continuation: true },
      { ref: 'root', direction: 'down', ...STEP },
    ]);
  });

  it('keeps scrolling past a target the engine reports hidden', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[HIDDEN_TARGET], [HIDDEN_TARGET], [TARGET]] });
    await screen.scrollUntilVisible(screen.getByText('Accept'));
    expect(swipes).toHaveLength(2);
  });

  it('fails as LOCATOR_NOT_FOUND naming the locator once the deadline passes, and records the failed step', async () => {
    const { screen, steps, swipes } = await scrollScreen({ screens: [[]] });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 250 })).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: 'target did not become visible while scrolling: getByText("Accept")',
      details: { locator: 'getByText("Accept")', name: 'Accept', waitedMs: expect.any(Number) },
    });
    expect(swipes.length).toBeGreaterThanOrEqual(1);
    expect(steps.all()).toEqual([
      expect.objectContaining({
        kind: 'screen',
        api: 'screen.scrollUntilVisible',
        label: 'getByText("Accept")',
        status: 'failed',
        error: expect.objectContaining({ code: 'LOCATOR_NOT_FOUND' }),
      }),
    ]);
  });

  it('bounds a viewport swipe by its own deadline: a hung swipe is LOCATOR_NOT_FOUND within the scroll timeout, not the action timeout', async () => {
    const { screen, steps } = await scrollScreen({ screens: [[]], hang: true, actionTimeout: 5_000 });
    const started = Date.now();
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 250 })).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: 'target did not become visible while scrolling: getByText("Accept")',
      cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }),
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(steps.all()).toEqual([expect.objectContaining({ api: 'screen.scrollUntilVisible', status: 'failed' })]);
  });

  it('bounds a locator swipe by the same deadline', async () => {
    const { screen, steps } = await scrollScreen({ screens: [[feed()]], hang: true, actionTimeout: 5_000 });
    const started = Date.now();
    await expect(
      screen.getByRole('list', { name: 'Feed' }).scrollUntilVisible(screen.getByText('Accept'), { timeout: 250 }),
    ).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      message: 'target did not become visible while scrolling: getByText("Accept")',
      cause: expect.objectContaining({ code: 'ACTION_FAILED', cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }) }),
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(steps.all()).toEqual([
      expect.objectContaining({ status: 'failed', error: expect.objectContaining({ code: 'LOCATOR_NOT_FOUND' }) }),
    ]);
  });

  it('owns the outcome whichever timer fires first: a swipe timing out on the budget the deadline left it is LOCATOR_NOT_FOUND', async () => {
    const { screen } = await scrollScreen({ screens: [[]], hang: 110, actionTimeout: 5_000 });
    await expect(screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 200 })).rejects.toMatchObject({
      code: 'LOCATOR_NOT_FOUND',
      cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }),
    });
  });

  it('still swipes with less than a poll interval of the budget left', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[], [TARGET]] });
    await screen.scrollUntilVisible(screen.getByText('Accept'), { timeout: 50 });
    expect(swipes).toEqual([{ ref: 'root', direction: 'down', ...STEP }]);
  });

  it.each(['unsent', 'part'] as const)(
    'fails with LOCATOR_NOT_FOUND on screen and locator when a two-drag step no longer fits before the deadline (%s)',
    async (refuse) => {
      const { screen, swipes } = await scrollScreen({ screens: [[feed()]], refuse });
      const target = screen.getByText('Accept');
      await expect(screen.scrollUntilVisible(target, { distance: 1, timeout: 1_000 })).rejects.toMatchObject({ code: 'LOCATOR_NOT_FOUND' });
      await expect(screen.getByRole('list', { name: 'Feed' }).scrollUntilVisible(target, { distance: 1, timeout: 1_000 })).rejects.toMatchObject({
        code: 'LOCATOR_NOT_FOUND',
      });
      expect(swipes).toEqual([]);
    },
  );

  it('keeps a swipe that may have committed for another reason as the failure it is, with a long step', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[feed()]], refuse: 'committed' });
    const target = screen.getByText('Accept');
    for (const scope of [screen, screen.getByRole('list', { name: 'Feed' })]) {
      await expect(scope.scrollUntilVisible(target, { distance: 1, duration: 10_000, timeout: 15_000 })).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        cause: expect.objectContaining({ code: 'ACTION_MAY_HAVE_COMMITTED' }),
      });
    }
    expect(swipes).toEqual([]);
  });

  it('preserves non-timeout swipe errors even near the deadline', async () => {
    const { screen } = await scrollScreen({ screens: [[feed()]], refuse: 'always' });
    const target = screen.getByText('Accept');
    for (const scope of [screen, screen.getByRole('list', { name: 'Feed' })]) {
      await expect(scope.scrollUntilVisible(target, { timeout: 500 })).rejects.toMatchObject({
        code: 'ACTION_FAILED',
        cause: expect.objectContaining({ code: 'NOT_ACTIONABLE' }),
      });
    }
  });

  it('keeps an engine timeout far from the deadline as the action failure it is', async () => {
    const { screen, steps } = await scrollScreen({ screens: [[feed()]], hang: 20, actionTimeout: 5_000 });
    await expect(
      screen.getByRole('list', { name: 'Feed' }).scrollUntilVisible(screen.getByText('Accept'), { timeout: 30_000 }),
    ).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: 'operation timed out: getByRole("list", name: "Feed")',
      cause: expect.objectContaining({ code: 'OPERATION_TIMEOUT' }),
    });
    expect(steps.all()).toEqual([
      expect.objectContaining({ status: 'failed', error: expect.objectContaining({ code: 'ACTION_FAILED' }) }),
    ]);
  });

  it('rejects a target that is not an e2e locator before recording a step', async () => {
    const { screen, steps, swipes } = await scrollScreen({ screens: [[TARGET]] });
    await expect(screen.scrollUntilVisible(invalid<Locator>({}))).rejects.toMatchObject({
      code: 'INVALID_LOCATOR',
      message: 'scrollUntilVisible requires an e2e locator',
    });
    expect(steps.all()).toEqual([]);
    expect(swipes).toEqual([]);
  });

  it('on a locator, labels the step with the target, whose description carries the scope once', async () => {
    const { screen, steps } = await scrollScreen({ screens: [[feed()], [feed(TARGET)]] });
    const container = screen.getByRole('list', { name: 'Feed' });
    await container.scrollUntilVisible(container.getByText('Accept'));
    expect(steps.all()).toEqual([
      expect.objectContaining({
        api: 'screen.scrollUntilVisible',
        label: 'getByRole("list", name: "Feed") >> getByText("Accept")',
        status: 'passed',
      }),
    ]);
  });

  it('needs the swipe action only once it has to scroll: a visible target passes on an engine without one', async () => {
    const visible = await scrollScreen({ screens: [[TARGET]], swipeable: false });
    await visible.screen.scrollUntilVisible(visible.screen.getByText('Accept'));
    const absent = await scrollScreen({ screens: [[]], swipeable: false });
    await expect(absent.screen.scrollUntilVisible(absent.screen.getByText('Accept'))).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
  });
});

describe('screen.swipe and locator.swipe', () => {
  it('send half the box over 400 ms by default, or the distance and duration given', async () => {
    const { screen, swipes } = await scrollScreen({ screens: [[feed()]] });
    await screen.swipe({ direction: 'up' });
    await screen.swipe({ direction: 'down', distance: 1, duration: 1500 });
    await screen.getByRole('list', { name: 'Feed' }).swipe({ direction: 'left', distance: 0.25, duration: 150 });
    expect(swipes).toEqual([
      { ref: 'root', direction: 'up', distance: 0.5, durationMs: 400 },
      { ref: 'root', direction: 'down', distance: 1, durationMs: 1500 },
      { ref: 'feed', direction: 'left', distance: 0.25, durationMs: 150 },
    ]);
  });

  it.each([
    ['a distance of 0', { distance: 0 }],
    ['a distance above 1', { distance: 1.01 }],
    ['a duration above 10000 ms', { duration: 10_001 }],
    ['a distance of null', { distance: null }],
    ['the removed momentum option', { momentum: 'fast' }],
  ])('refuse %s before any swipe', async (_label, options) => {
    const { screen, swipes } = await scrollScreen({ screens: [[feed()]] });
    await expect(screen.swipe(invalid<Parameters<Screen['swipe']>[0]>({ direction: 'down', ...options }))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const list = screen.getByRole('list', { name: 'Feed' });
    await expect(Promise.resolve().then(() => list.swipe(invalid<Parameters<Locator['swipe']>[0]>({ direction: 'down', ...options })))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(swipes).toEqual([]);
  });
});

describe("a locator made by another target's screen", () => {
  const FOREIGN = "the one given belongs to another screen, another target, or another engine session";
  const targets = async () => ({
    web: await scrollScreen({ screens: [[TARGET]] }),
    mobile: await scrollScreen({ screens: [[TARGET]] }),
  });

  it('is refused by scrollUntilVisible before any step on either target', async () => {
    const { web, mobile } = await targets();
    await expect(web.screen.scrollUntilVisible(mobile.screen.getByText('Accept'))).rejects.toMatchObject({
      code: 'INVALID_LOCATOR',
      message: `scrollUntilVisible requires a locator made by this screen; ${FOREIGN}`,
    });
    expect(web.steps.all()).toEqual([]);
    expect(web.swipes).toEqual([]);
    expect(mobile.swipes).toEqual([]);
  });

  it('is refused by dragTo', async () => {
    const { web, mobile } = await targets();
    expect(() => web.screen.getByText('Accept').dragTo(mobile.screen.getByText('Accept'))).toThrowError(
      expect.objectContaining({
        code: 'INVALID_LOCATOR',
        message: `dragTo requires a locator made by this screen; ${FOREIGN}`,
      }),
    );
    expect(web.steps.all()).toEqual([]);
  });

  it('is refused by filter({ has })', async () => {
    const { web, mobile } = await targets();
    expect(() => web.screen.getByRole('list').filter({ has: mobile.screen.getByText('Accept') })).toThrowError(
      expect.objectContaining({
        code: 'INVALID_LOCATOR',
        message: `filter({ has }) requires a locator made by this screen; ${FOREIGN}`,
      }),
    );
  });
});
