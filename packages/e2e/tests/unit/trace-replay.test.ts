/** Zero-turn replay: typed dispatch, relocation backoff, divergence. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { replayTrace, verifyEndState, type ReplayHost } from '@e2e-dev/core/lib/agent/replay';
import { deltaMismatch } from '@e2e-dev/core/lib/cache/anchors';
import type { RecordedAction, TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { email, makeHost, screen, trace, upgrade, VIEWPORT, type TestHost } from '../helpers/replay-host.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setTimerTickMode('nextTimerAsync');
});
afterEach(() => {
  vi.useRealTimers();
});

const tapUpgrade: RecordedAction = {
  name: 'tap',
  summary: 'tap button "Upgrade"',
  target: { role: 'button', name: 'Upgrade' },
};

const typeEmail: RecordedAction = { name: 'type', summary: 'type "x"', target: { role: 'textbox', name: 'Email' }, value: 'x' };

describe('verifyEndState', () => {
  const saved: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'status', name: 'Marker', text: 'saved' };
  const savedAnchor = { role: 'status', name: 'Marker', text: 'saved' };
  const verifyAnchors = (host: ReplayHost, endAnchors: readonly TraceTargetDescriptor[], waitMs?: number) =>
    verifyEndState(host, (live) => deltaMismatch({ endAnchors }, live.nodes, new Map()) === undefined, waitMs === undefined ? {} : { waitMs });

  /** A host with `remainingMs` on the step clock whose screen shows the saved marker from `afterMs` on. */
  const savedAfter = (afterMs: number, remainingMs: number): TestHost => {
    const from = Date.now() + afterMs;
    const host = makeHost({ remainingMs });
    host.capture = async () => screen(Date.now() >= from ? [upgrade, saved] : [upgrade]);
    return host;
  };

  it('holds when every anchor is present, counting an ambiguous match as presence', async () => {
    const twin: SemanticNode = { ...saved, ref: { id: 'm2', revision: 'r1' } };
    const host = makeHost({ nodes: [upgrade, saved, twin] });
    await expect(verifyAnchors(host, [savedAnchor, { role: 'button', name: 'Upgrade' }])).resolves.toBe(true);
  });

  it('fails when any anchor is missing once the clock leaves no room to wait', async () => {
    const host = makeHost({ nodes: [upgrade, email], remainingMs: 50 });
    await expect(verifyAnchors(host, [{ role: 'button', name: 'Upgrade' }, savedAnchor])).resolves.toBe(false);
  });

  it('treats a surface that cannot be observed as a mismatch, never as a step failure', async () => {
    const host = makeHost({});
    host.capture = async () => {
      throw new Error('no surface to observe');
    };
    await expect(verifyAnchors(host, [savedAnchor])).resolves.toBe(false);
  });

  it('rethrows a runtime hard stop raised while looking', async () => {
    const host = makeHost({});
    host.capture = async () => {
      throw new AgentError('STEP_TIMEOUT', 'out of time');
    };
    await expect(verifyAnchors(host, [savedAnchor])).rejects.toMatchObject({ code: 'STEP_TIMEOUT' });
  });

  it('waits out a slow effect before giving up', async () => {
    let shown = false;
    const host = makeHost({});
    host.capture = async () => {
      host.observations += 1;
      // Present from the second look on: the effect landed after the last action.
      const list = host.observations >= 3 ? [upgrade, saved] : [upgrade];
      shown = host.observations >= 3;
      return screen(list);
    };
    await expect(verifyAnchors(host, [savedAnchor])).resolves.toBe(true);
    expect(shown).toBe(true);
  });

  it('waits past the settling backoff for an effect the recording waited longer for, while the step clock keeps its reserve', async () => {
    const startedMs = Date.now();
    await expect(verifyAnchors(savedAfter(20_000, 120_000), [savedAnchor], 30_000)).resolves.toBe(true);
    expect(Date.now() - startedMs).toBe(20_000);
    await expect(verifyAnchors(savedAfter(20_000, 25_000), [savedAnchor], 30_000)).resolves.toBe(false);
  });

  it('gives up the long end wait when it runs out, or at once when the surface turns to pixels', async () => {
    const startedMs = Date.now();
    await expect(verifyAnchors(savedAfter(Infinity, 120_000), [savedAnchor], 30_000)).resolves.toBe(false);
    expect(Date.now() - startedMs).toBe(30_000);
    const pixelsFrom = Date.now() + 16_000;
    const blind = makeHost({ remainingMs: 120_000 });
    blind.capture = async () => (Date.now() >= pixelsFrom ? { kind: 'pixels', viewport: VIEWPORT } : screen([upgrade]));
    await expect(verifyEndState(blind, () => Date.now() >= pixelsFrom, { waitMs: 30_000 })).resolves.toBe(false);
    expect(Date.now()).toBe(pixelsFrom);
  });
});

describe('replayTrace', () => {
  it('looks at the screen before a free action that follows another one only while the caller asks', async () => {
    const free = trace([
      { name: 'navigate', summary: 'navigate to "/newsletter"', url: '/newsletter' },
      { name: 'typeText', summary: 'type "a@b.c" into the focused field', value: 'a@b.c', replace: false },
      { name: 'pressKey', summary: 'press "Enter" on the focused field', key: 'Enter' },
    ]);
    const asking = makeHost({});
    let asked = 0;
    // The caller has seen its route after the first look, and asks no more.
    await replayTrace(asking, free, { looksBeforeFree: () => (asked += 1) === 1 });
    expect(asking.calls).toEqual(['navigate', 'typeText', 'pressKey']);
    expect(asking.looks).toHaveLength(1);
    expect(asked).toBe(2);
    const silent = makeHost({});
    await replayTrace(silent, free);
    expect(silent.looks).toEqual([]);
  });

  it('reads the start capture for the first look instead of observing the same screen again', async () => {
    const host = makeHost({});
    const outcome = await replayTrace(host, trace([tapUpgrade]), { initial: screen([upgrade, email]) });
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['tap']);
    expect(host.observations).toBe(0);
  });

  it("settles each look as far as the previous action's policy asks: held still after a tap, after the change after a fill", async () => {
    const host = makeHost({});
    const outcome = await replayTrace(
      host,
      trace([
        tapUpgrade,
        typeEmail,
        tapUpgrade,
        { name: 'typeText', summary: 'type "y"', value: 'y', replace: false },
        tapUpgrade,
        { name: 'typeSecret', summary: 'fill secret', target: { role: 'textbox', name: 'Email' }, secret: 'password' },
        tapUpgrade,
        { name: 'select', summary: 'select "Pro"', target: { role: 'textbox', name: 'Email' }, value: 'Pro' },
        tapUpgrade,
      ]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 9 });
    // The first look holds still; so does the look after each tap or select.
    // The look after a typed fill waits for its value only, and a typeText
    // takes no look of its own, so the tap after it is the one that reads
    // the first post-change capture. A secret fill is masked out of the tree,
    // so the look after it holds still: there is no change to wait for.
    expect(host.looks).toEqual([
      'held-still',
      'held-still',
      'after-change',
      'after-change',
      'held-still',
      'held-still',
      'held-still',
      'held-still',
    ]);
  });

  it('takes one look per repeat of a folded scroll on a list', async () => {
    const list: SemanticNode = { ref: { id: 'g1', revision: 'r1' }, role: 'group', name: 'Rows 1 to 12', rect: { x: 0, y: 0, width: 390, height: 300 } };
    const host = makeHost({ nodes: [list, email] });
    const outcome = await replayTrace(host, trace([{ name: 'scroll', summary: 'scroll down x3', direction: 'down', target: { role: 'group', name: 'Rows 1 to 12' }, times: 3, spans: 0.3 }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['scroll', 'scroll', 'scroll']);
    expect(host.observations).toBe(3);
    expect(host.looks).toEqual(['held-still', 'held-still', 'held-still']);
  });

  it('ends the prefix at a gap without executing it', async () => {
    const host = makeHost({});
    const outcome = await replayTrace(
      host,
      trace([tapUpgrade, { name: 'tool', summary: 'tool seed_cart' }, tapUpgrade]),
    );
    expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'gap' });
    expect(outcome.derived).toBeUndefined();
    expect(host.calls).toEqual(['tap']);
  });

  it('names the rule behind a run-time value gap, so the report can cite it', async () => {
    const outcome = await replayTrace(
      makeHost({}),
      trace([tapUpgrade, { name: 'tool', summary: 'tool type (run-time value)', derived: 'minted-token' }, typeEmail]),
    );
    expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'gap', derived: 'minted-token' });
  });

  it('hands off with action-failed when the look before the second action throws, leaving the first action done', async () => {
    const host = makeHost({});
    host.capture = async () => {
      throw new Error('the surface went away');
    };
    const outcome = await replayTrace(host, trace([tapUpgrade, typeEmail]), { initial: screen([upgrade, email]) });
    expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'action-failed' });
    expect(outcome.summaries).toEqual(['tap button "Upgrade"']);
    expect(host.calls).toEqual(['tap']);
    // The first look was the start capture; the failed one was the fill's.
    expect(host.looks).toEqual(['held-still']);
  });

  it('replays every node verb through its own grammar call, with the recorded state and files', async () => {
    const details: unknown[] = [];
    const host = makeHost({ onAction: (_name, detail) => void details.push(detail) });
    const target = { role: 'button', name: 'Upgrade' };
    const outcome = await replayTrace(
      host,
      trace([
        { name: 'hover', summary: 'hover', target },
        { name: 'doubleTap', summary: 'double', target },
        { name: 'longPress', summary: 'long', target },
        { name: 'secondaryTap', summary: 'secondary', target },
        { name: 'scrollTo', summary: 'scroll to', target },
        { name: 'check', summary: 'uncheck', target, checked: false },
        { name: 'upload', summary: 'upload', target, paths: ['fixtures/a.txt'] },
        { name: 'back', summary: 'back' },
        { name: 'resize', summary: 'resize', size: { width: 390, height: 844 } },
        { name: 'switchTab', summary: 'switch to tab 2', tab: 1 },
        { name: 'closeTab', summary: 'close tab 2', tab: 1 },
      ]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 11, total: 11 });
    expect(host.calls).toEqual(['hover', 'doubleTap', 'longPress', 'secondaryTap', 'scrollTo', 'check', 'upload', 'back', 'resize', 'switchTab', 'closeTab']);
    expect(details[8]).toEqual({ width: 390, height: 844 });
    // The trace counts tabs from 0, the grammar from 1.
    expect(details[9]).toBe(2);
    expect(details[10]).toBe(2);
    expect(details[5]).toEqual({ t: { id: 'n1' }, checked: false });
    expect(details[6]).toEqual({ t: { id: 'n1' }, paths: ['fixtures/a.txt'] });
  });

  it('re-finds both ends of a drag on one screen before dragging', async () => {
    const details: unknown[] = [];
    const host = makeHost({ onAction: (_name, detail) => void details.push(detail) });
    const outcome = await replayTrace(
      host,
      trace([{ name: 'drag', summary: 'drag', target: { role: 'button', name: 'Upgrade' }, destination: { role: 'textbox', name: 'Email' } }]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['drag']);
    expect(details[0]).toEqual({ source: { id: 'n1' }, destination: { id: 'n2' } });
  });

  it('hands a drag off when either end cannot be re-found, never dragging half of it', async () => {
    const host = makeHost({ nodes: [upgrade] });
    const outcome = await replayTrace(
      host,
      trace([{ name: 'drag', summary: 'drag', target: { role: 'button', name: 'Upgrade' }, destination: { role: 'textbox', name: 'Email' } }]),
    );
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.calls).toEqual([]);
  });

  it('replays a bare-point hover through hoverAt, on the recorded viewport only', async () => {
    const host = makeHost({});
    const hoverAt = { name: 'hoverAt' as const, summary: 'hover over the point (300, 60)', point: { x: 300, y: 60 }, viewport: VIEWPORT };
    expect(await replayTrace(host, trace([hoverAt]))).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['hoverAt']);
    const other = makeHost({ viewport: { width: 800, height: 600 } });
    expect(await replayTrace(other, trace([hoverAt]))).toMatchObject({ completed: false, stopReason: 'viewport-changed' });
    expect(other.calls).toEqual([]);
  });

  it('diverges with target-not-found when relocation never matches', async () => {
    const host = makeHost({ nodes: [email] });
    const outcome = await replayTrace(host, trace([tapUpgrade]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    // One look, then a retry after each backoff delay until the 15s relocation deadline.
    expect(host.observations).toBe(9);
  });

  it('keeps looking while a positioned target is ambiguous, since a form still rendering shows fewer twins', async () => {
    const unnamed = (id: string): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'textbox' });
    // Unnamed twins are told apart by their place only inside a named container.
    const row = (fields: SemanticNode[]): SemanticNode[] => [{ ref: { id: 'row', revision: 'r1' }, role: 'listitem', name: 'Shipping', children: fields }, ...fields];
    const host = makeHost({ nodes: row([unnamed('a')]) });
    let captures = 0;
    host.capture = async () => {
      captures += 1;
      // The first look shows one unnamed textbox where the recording counted two; the form finishes rendering after that.
      return screen(captures < 3 ? row([unnamed('a')]) : row([unnamed('a'), unnamed('b')]));
    };
    const outcome = await replayTrace(host, trace([{ name: 'type', summary: 'type "x" into textbox in "Shipping" (2 of 2)', target: { role: 'textbox', within: 'Shipping', position: { index: 1, of: 2 } }, value: 'x' }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['type']);
    // The retries between the backoff delays read the screen raw.
    expect(host.looks).toEqual(['held-still', 'raw', 'raw']);
  });

  it('still diverges at once on ambiguity for a target with no recorded position', async () => {
    const twin: SemanticNode = { ref: { id: 'n9', revision: 'r1' }, role: 'button', name: 'Upgrade' };
    const host = makeHost({ nodes: [upgrade, twin, email] });
    const outcome = await replayTrace(host, trace([tapUpgrade]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).toEqual([]);
    expect(host.observations).toBeLessThan(3);
  });

  it('relocates by semantic identity when a recorded test id churned', async () => {
    const churned: SemanticNode = {
      ref: { id: 'n5', revision: 'r1' },
      role: 'button',
      name: 'Activate plan',
      testId: 'toggle-zz9-r4-0',
    };
    const host = makeHost({ nodes: [churned, email] });
    const outcome = await replayTrace(
      host,
      trace([
        {
          name: 'tap',
          summary: 'tap button "Activate plan"',
          target: { role: 'button', name: 'Activate plan', testId: 'toggle-aa1-r0-0' },
        },
      ]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['tap']);
  });

  it('absorbs an action failure as divergence, never as a step failure', async () => {
    const host = makeHost({
      onAction: (name) => {
        if (name === 'tap') throw new AgentError('ACTION_FAILED', 'element detached');
      },
    });
    const outcome = await replayTrace(
      host,
      trace([{ name: 'navigate', summary: 'navigate', url: '/' }, tapUpgrade]),
    );
    expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'action-failed' });
  });

  it('surfaces an unknown commit state as action-uncertain with the action named', async () => {
    const host = makeHost({
      onAction: (name) => {
        if (name === 'tap') {
          const uncertain = new Error('input may have reached the app') as Error & { code: string };
          uncertain.code = 'ACTION_MAY_HAVE_COMMITTED';
          throw new Error('action failed', { cause: uncertain });
        }
      },
    });
    const outcome = await replayTrace(
      host,
      trace([{ name: 'navigate', summary: 'navigate', url: '/' }, tapUpgrade]),
    );
    expect(outcome).toMatchObject({
      completed: false,
      executed: 1,
      stopReason: 'action-uncertain',
      uncertainAction: 'tap button "Upgrade"',
    });
  });

  it('rethrows runtime hard stops untouched', async () => {
    const host = makeHost({
      onAction: () => {
        throw new AgentError('STEP_BUDGET_EXHAUSTED', 'out of actions');
      },
    });
    await expect(replayTrace(host, trace([tapUpgrade]))).rejects.toMatchObject({
      code: 'STEP_BUDGET_EXHAUSTED',
    });
  });
});

describe('replayTrace: the recorded control is gone and a twin is left', () => {
  const setUp = (id: string, rect?: SemanticNode['rect'], testId?: string): SemanticNode => ({
    ref: { id, revision: 'r1' },
    role: 'button',
    name: 'Set up',
    ...(rect === undefined ? {} : { rect }),
    ...(testId === undefined ? {} : { testId }),
  });
  const placed = { role: 'button', name: 'Set up', position: { index: 0, of: 2 } };
  const flagged = { role: 'button', name: 'Set up', testId: 'setup-primary', twinsWithoutTestId: true as const };

  it('hands off a point tap the twin now sits under, instead of tapping it', async () => {
    // The recording tapped (300, 60) inside the first button; the second one moved into its place.
    const pin: RecordedAction = { name: 'tapAt', summary: 'tap the point (300, 60)', point: { x: 300, y: 60 }, viewport: VIEWPORT };
    for (const [target, twin] of [[placed, setUp('b', { x: 200, y: 0, width: 200, height: 200 })], [flagged, setUp('b', { x: 200, y: 0, width: 200, height: 200 }, 'setup-secondary')]] as const) {
      const host = makeHost({ nodes: [twin] });
      const outcome = await replayTrace(host, trace([{ ...pin, within: { target, fx: 0.5, fy: 0.3 } }]));
      expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(host.calls).toEqual([]);
    }
  });

  it('hands off a scroll on a list that filled the screen when one of its twins is left, instead of scrolling the screen', async () => {
    const list: SemanticNode = { ref: { id: 'l2', revision: 'r1' }, role: 'list', name: 'Ledger', rect: { x: 0, y: 0, width: 1280, height: 500 } };
    const target = { role: 'list', name: 'Ledger', position: { index: 0, of: 2 } };
    const host = makeHost({ nodes: [list] });
    expect(await replayTrace(host, trace([{ name: 'scroll', summary: 'scroll down', direction: 'down', target, spans: 0.6 }]))).toMatchObject({
      completed: false,
      executed: 0,
      stopReason: 'target-ambiguous',
    });
    expect(host.calls).toEqual([]);
  });

  it('still taps a recorded point inside an unnamed control whose one look-alike is left under it, as main does', async () => {
    const pin: RecordedAction = { name: 'tapAt', summary: 'tap the point (300, 60)', point: { x: 300, y: 60 }, viewport: VIEWPORT };
    const icon: SemanticNode = { ref: { id: 'i2', revision: 'r1' }, role: 'button', rect: { x: 200, y: 0, width: 200, height: 200 } };
    const group: SemanticNode[] = [{ ref: { id: 'g', revision: 'r1' }, role: 'group', name: 'Tools', children: [icon] }, icon];
    const points: unknown[] = [];
    const host = makeHost({ nodes: group, onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    const target = { role: 'button', within: 'Tools', position: { index: 0, of: 2 } };
    const outcome = await replayTrace(host, trace([{ ...pin, within: { target, fx: 0.5, fy: 0.3 } }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 60 }]);
  });

  it('still scrolls the screen for a list that filled it when a second list with its name appears, as main does', async () => {
    const lists: SemanticNode[] = [
      { ref: { id: 'l1', revision: 'r1' }, role: 'list', name: 'Results', rect: { x: 0, y: 0, width: 1280, height: 600 } },
      { ref: { id: 'l2', revision: 'r1' }, role: 'list', name: 'Results', rect: { x: 0, y: 600, width: 1280, height: 100 } },
    ];
    const targets: unknown[] = [];
    const host = makeHost({ nodes: lists, onAction: (name, detail) => void (name === 'scroll' && targets.push(detail)) });
    const outcome = await replayTrace(host, trace([{ name: 'scroll', summary: 'scroll down', direction: 'down', target: { role: 'list', name: 'Results' }, spans: 0.8 }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(targets).toEqual([{ direction: 'down', t: undefined }]);
  });

  it('waits for the count when one of two recorded twins without test ids is left, as for two of three, and acts on the recorded place', async () => {
    for (const index of [0, 1]) {
      const taps: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'tap' && taps.push(detail)) });
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        // A form rendering in steps: the first button shows alone, its twin renders after it.
        return screen(captures < 2 ? [setUp('a')] : [setUp('a'), setUp('b')]);
      };
      const outcome = await replayTrace(host, trace([{ name: 'tap', summary: 'tap button "Set up"', target: { ...placed, position: { index, of: 2 } } }]));
      expect(outcome, `index ${index}`).toMatchObject({ completed: true, executed: 1 });
      expect(taps, `index ${index}`).toEqual([{ id: index === 0 ? 'a' : 'b' }]);
    }
  });

  it('hands off after the wait when one of two recorded twins stays alone, and picks by order when a twin renders ahead', async () => {
    const alone = makeHost({ nodes: [setUp('a')] });
    expect(await replayTrace(alone, trace([{ name: 'tap', summary: 'tap button "Set up"', target: placed }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(alone.calls).toEqual([]);
    expect(alone.observations).toBe(9);
    // The price of waiting: a twin that renders ahead of the recorded button takes its place, as for two of three.
    const taps: unknown[] = [];
    const ahead = makeHost({ onAction: (name, detail) => void (name === 'tap' && taps.push(detail)) });
    let captures = 0;
    ahead.capture = async () => {
      captures += 1;
      return screen(captures < 2 ? [setUp('a')] : [setUp('b'), setUp('a')]);
    };
    expect(await replayTrace(ahead, trace([{ name: 'tap', summary: 'tap button "Set up"', target: placed }]))).toMatchObject({ completed: true, executed: 1 });
    expect(taps).toEqual([{ id: 'b' }]);
  });

  it('looks again for a drag source recorded by test id while one twin of it is on screen', async () => {
    const drops: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
    let captures = 0;
    host.capture = async () => {
      captures += 1;
      const twin = setUp('b', undefined, 'setup-secondary');
      return screen(captures < 3 ? [twin, email] : [twin, setUp('a', undefined, 'setup-primary'), email]);
    };
    const outcome = await replayTrace(host, trace([{ name: 'drag', summary: 'drag', target: flagged, destination: { role: 'textbox', name: 'Email' } }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'a' }, destination: { id: 'n2' } }]);
  });

  it('refuses a coordinate drag when a replacement sits under the recorded source point', async () => {
    const twin = setUp('b', { x: 0, y: 0, width: 200, height: 200 }, 'setup-secondary');
    const destination = { ...email, rect: { x: 250, y: 0, width: 100, height: 200 } };
    const host = makeHost({});
    host.capture = async () => screen(host.looks.length === 1 ? [twin] : [twin, destination]);
    const drag: RecordedAction = {
      name: 'dragAt',
      summary: 'drag Set up to Email',
      from: { point: { x: 100, y: 100 }, within: { target: flagged, fx: 0.5, fy: 0.5 } },
      to: { point: { x: 300, y: 100 }, within: { target: { role: 'textbox', name: 'Email' }, fx: 0.5, fy: 0.5 } },
      viewport: VIEWPORT,
    };

    expect(await replayTrace(host, trace([drag]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).toEqual([]);
    // The refusal holds on the looks that show the destination, not only on the first.
    expect(host.looks.length).toBeGreaterThan(1);
  });

  it('keeps a drag end refused while it looks again for the test id: a second look-alike does not end the wait', async () => {
    for (const end of ['source', 'destination'] as const) {
      const drops: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        const twins = [setUp('b', undefined, 'setup-secondary'), ...(captures < 2 ? [] : [setUp('c', undefined, 'setup-tertiary')])];
        return screen([...twins, ...(captures < 3 ? [] : [setUp('a', undefined, 'setup-primary')]), email]);
      };
      const other = { role: 'textbox', name: 'Email' };
      const drag: RecordedAction = end === 'source'
        ? { name: 'drag', summary: 'drag', target: flagged, destination: other }
        : { name: 'drag', summary: 'drag', target: other, destination: flagged };
      const outcome = await replayTrace(host, trace([drag]));
      expect(outcome, end).toMatchObject({ completed: true, executed: 1 });
      expect(drops, end).toEqual([end === 'source' ? { source: { id: 'a' }, destination: { id: 'n2' } } : { source: { id: 'n2' }, destination: { id: 'a' } }]);
    }
  });

  it('waits for a drag source still loading, whatever the destination shows on that look', async () => {
    const done = (id: string): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'button', name: 'Done' });
    const handle: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'button', name: 'Handle' };
    const drops: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
    let captures = 0;
    host.capture = async () => {
      captures += 1;
      // A transition shows the old and the new "Done" together for one look, before the handle renders.
      return screen(captures < 2 ? [done('old'), done('new')] : [handle, done('new')]);
    };
    const drag: RecordedAction = { name: 'drag', summary: 'drag', target: { role: 'button', name: 'Handle' }, destination: { role: 'button', name: 'Done' } };
    expect(await replayTrace(host, trace([drag]))).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'h' }, destination: { id: 'new' } }]);
  });

  it('stops a drag with target-ambiguous while an end refused as a twin is still missing, and with target-not-found once it is back', async () => {
    const other = { role: 'textbox', name: 'Email' };
    for (const end of ['source', 'destination'] as const) {
      const drag: RecordedAction = end === 'source'
        ? { name: 'drag', summary: 'drag', target: flagged, destination: other }
        : { name: 'drag', summary: 'drag', target: other, destination: flagged };
      // The twin shows beside the other end, then neither end shows again.
      const empty = makeHost({});
      let captures = 0;
      empty.capture = async () => {
        captures += 1;
        return screen(captures < 2 ? [setUp('b', undefined, 'setup-secondary'), email] : []);
      };
      expect(await replayTrace(empty, trace([drag])), end).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(empty.calls, end).toEqual([]);
      // The recorded test id comes back, and only the other end is missing.
      const back = makeHost({});
      let looks = 0;
      back.capture = async () => {
        looks += 1;
        return screen(looks < 2 ? [setUp('b', undefined, 'setup-secondary'), email] : [setUp('a', undefined, 'setup-primary')]);
      };
      expect(await replayTrace(back, trace([drag])), end).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
      expect(back.calls, end).toEqual([]);
    }
  });

  it('keeps waiting for a drag source found by test id while two same-named controls without it replace it', async () => {
    // Recorded by test id with no twin, so only the look that found it tells the look-alikes apart from it.
    const source = { role: 'button', name: 'Set up', testId: 'setup-primary' };
    const drag: RecordedAction = { name: 'drag', summary: 'drag', target: source, destination: { role: 'textbox', name: 'Email' } };
    const lookAlikes = [setUp('b'), setUp('c')];
    // The test id leaves while the destination loads and never comes back: the same stop, at the end of the wait.
    const gone = makeHost({});
    gone.capture = async () => screen(gone.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : [...lookAlikes, email]);
    expect(await replayTrace(gone, trace([drag]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(gone.calls).toEqual([]);
    expect(gone.looks.length).toBeGreaterThan(3);
    // The test id comes back: the wait drags the recorded source.
    const drops: unknown[] = [];
    const back = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
    back.capture = async () =>
      screen(back.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : back.looks.length === 2 ? [...lookAlikes, email] : [...lookAlikes, setUp('a', undefined, 'setup-primary'), email]);
    expect(await replayTrace(back, trace([drag]))).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'a' }, destination: { id: 'n2' } }]);
  });

  it('holds a drop target to its test id once a look found it, never dropping on a look-alike without it', async () => {
    const destination = { role: 'button', name: 'Set up', testId: 'setup-primary' };
    const drag: RecordedAction = { name: 'drag', summary: 'drag', target: { role: 'textbox', name: 'Email' }, destination };
    const lookAlikes = [setUp('b'), setUp('c')];
    // The test id leaves after the first look and never comes back: no drop, and the stop comes at the end of the wait.
    const gone = makeHost({});
    gone.capture = async () => screen(gone.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : [...lookAlikes, email]);
    expect(await replayTrace(gone, trace([drag]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(gone.calls).toEqual([]);
    expect(gone.looks.length).toBeGreaterThan(3);
    // The test id comes back: the wait drops on the control that carries it.
    const drops: unknown[] = [];
    const back = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
    back.capture = async () =>
      screen(back.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : back.looks.length === 2 ? [...lookAlikes, email] : [...lookAlikes, setUp('a', undefined, 'setup-primary'), email]);
    expect(await replayTrace(back, trace([drag]))).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'n2' }, destination: { id: 'a' } }]);
  });

  it('holds a tap to the test id a look showed among too few controls, never tapping a look-alike without it', async () => {
    const target = { role: 'button', name: 'Set up', testId: 'setup-primary', position: { index: 0, of: 2 } };
    const tap: RecordedAction = { name: 'tap', summary: 'tap button "Set up"', target };
    // The first look lists one of the two recorded controls; the next lists two same-named controls without the test id.
    const host = makeHost({});
    host.capture = async () => screen(host.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : [setUp('b'), setUp('c')]);
    expect(await replayTrace(host, trace([tap]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).toEqual([]);
    expect(host.looks.length).toBeGreaterThan(2);
  });

  it('holds a drag source to the test id a look showed among too few controls, never dragging from a look-alike without it', async () => {
    const source = { role: 'button', name: 'Set up', testId: 'setup-primary', position: { index: 0, of: 2 } };
    const drag: RecordedAction = { name: 'drag', summary: 'drag', target: source, destination: { role: 'textbox', name: 'Email' } };
    // The first look lists one of the two recorded controls; the next lists two same-named controls without the test id.
    const host = makeHost({});
    host.capture = async () => screen(host.looks.length === 1 ? [setUp('a', undefined, 'setup-primary')] : [setUp('b'), setUp('c'), email]);
    expect(await replayTrace(host, trace([drag]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).toEqual([]);
    expect(host.looks.length).toBeGreaterThan(2);
  });

  describe('a nameless drag source recorded by test id and text', () => {
    // The strict tier of a nameless target ignores its text and the semantic tier compares it, so neither tier contains the other.
    const source = { role: 'button', testId: 'card', text: 'Ready' };
    const drag: RecordedAction = { name: 'drag', summary: 'drag', target: source, destination: { role: 'textbox', name: 'Email' } };
    const card = (id: string, text: string, testId?: string): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'button', text, ...(testId === undefined ? {} : { testId }) });

    it('stops on two controls with the test id after a look found one without it, as main does, and never drags a later look-alike', async () => {
      const host = makeHost({});
      host.capture = async () =>
        screen(host.looks.length === 1 ? [card('other', 'Ready')] : host.looks.length === 2 ? [card('a', 'Loading', 'card'), card('b', 'Loading', 'card')] : [card('other', 'Ready'), email]);
      expect(await replayTrace(host, trace([drag]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(host.calls).toEqual([]);
    });

    it('drags the control with the test id after a look found one without it, whatever its text now says', async () => {
      const drops: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
      host.capture = async () => screen(host.looks.length === 1 ? [card('other', 'Ready')] : [card('a', 'Loading', 'card'), email]);
      expect(await replayTrace(host, trace([drag]))).toMatchObject({ completed: true, executed: 1 });
      expect(drops).toEqual([{ source: { id: 'a' }, destination: { id: 'n2' } }]);
    });
  });

  it('still hands off at once when two twins of a target recorded by test id are on screen', async () => {
    const host = makeHost({ nodes: [setUp('b', undefined, 'setup-secondary'), setUp('c', undefined, 'setup-tertiary')] });
    const outcome = await replayTrace(host, trace([{ name: 'tap', summary: 'tap button "Set up"', target: flagged }]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).toEqual([]);
    expect(host.observations).toBeLessThan(3);
  });

  it('taps the recorded target when its test id returns after a twin and an empty look', async () => {
    const taps: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'tap' && taps.push(detail)) });
    let captures = 0;
    host.capture = async () => {
      captures += 1;
      if (captures === 1) return screen([setUp('b', undefined, 'setup-secondary')]);
      if (captures === 2) return screen([]);
      return screen([setUp('b', undefined, 'setup-secondary'), setUp('a', undefined, 'setup-primary')]);
    };
    const outcome = await replayTrace(host, trace([{ name: 'tap', summary: 'tap button "Set up"', target: flagged }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(taps).toEqual([{ id: 'a' }]);
  });

  it('waits for the count when one is left of two controls that shared the recorded test id, for a tap and a drag', async () => {
    // Recorded as the first of two "Set up" buttons sharing one test id: the test id never named it alone.
    const shared = { role: 'button', name: 'Set up', testId: 'setup', position: { index: 0, of: 2 }, twinsWithoutTestId: true as const };
    const sequence = (host: ReturnType<typeof makeHost>) => {
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        // One button shows alone first; the second renders after it with the same test id.
        return screen(captures < 2 ? [setUp('a', undefined, 'setup'), email] : [setUp('a', undefined, 'setup'), setUp('b', undefined, 'setup'), email]);
      };
    };
    const taps: unknown[] = [];
    const tapHost = makeHost({ onAction: (name, detail) => void (name === 'tap' && taps.push(detail)) });
    sequence(tapHost);
    expect(await replayTrace(tapHost, trace([{ name: 'tap', summary: 'tap button "Set up" (1 of 2)', target: shared }]))).toMatchObject({ completed: true, executed: 1 });
    expect(taps).toEqual([{ id: 'a' }]);
    const drops: unknown[] = [];
    const dragHost = makeHost({ onAction: (name, detail) => void (name === 'drag' && drops.push(detail)) });
    sequence(dragHost);
    expect(await replayTrace(dragHost, trace([{ name: 'drag', summary: 'drag', target: shared, destination: { role: 'textbox', name: 'Email' } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(drops).toEqual([{ source: { id: 'a' }, destination: { id: 'n2' } }]);
  });

  it('keeps a twin refused while it looks again for the test id: a second look-alike under the recorded point is not tapped', async () => {
    const pin: RecordedAction = { name: 'tapAt', summary: 'tap the point (300, 60)', point: { x: 300, y: 60 }, viewport: VIEWPORT };
    const host = makeHost({});
    let captures = 0;
    host.capture = async () => {
      captures += 1;
      // The recorded button is gone with its test id. One twin shows away from the point; a second then renders under it.
      const left = setUp('b', { x: 0, y: 0, width: 200, height: 200 }, 'setup-secondary');
      return screen(captures < 2 ? [left] : [left, setUp('c', { x: 200, y: 0, width: 200, height: 200 }, 'setup-tertiary')]);
    };
    const outcome = await replayTrace(host, trace([{ ...pin, within: { target: flagged, fx: 0.5, fy: 0.3 } }]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).toEqual([]);
  });

  it.each(['another list appears', 'the twin disappears'] as const)('keeps a twin refused while it looks again for the test id when %s', async (nextLook) => {
    const ledger = { role: 'list', name: 'Ledger', testId: 'ledger-main', twinsWithoutTestId: true as const };
    const list = (id: string, testId: string, y: number, height: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'list', name: 'Ledger', testId, rect: { x: 0, y, width: 1280, height } });
    const host = makeHost({});
    let captures = 0;
    host.capture = async () => {
      captures += 1;
      const twin = list('l2', 'ledger-side', 0, 600);
      if (captures === 1) return screen([twin]);
      return screen(nextLook === 'the twin disappears' ? [] : [twin, list('l3', 'ledger-mini', 600, 100)]);
    };
    const outcome = await replayTrace(host, trace([{ name: 'scroll', summary: 'scroll down', direction: 'down', target: ledger, spans: 0.8 }]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).toEqual([]);
  });
});
