/** Zero-turn replay of actions recorded at a bare point: taps, hovers, scrolls, and drags. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { replayTrace } from '@e2e-dev/core/lib/agent/replay';
import type { RecordedAction, TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { email, makeHost, screen, trace, VIEWPORT } from '../helpers/replay-host.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setTimerTickMode('nextTimerAsync');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('replayTrace: bare-point taps', () => {
  const pin: RecordedAction = {
    name: 'tapAt',
    summary: 'tap the point (300, 60)',
    point: { x: 300, y: 60 },
    viewport: VIEWPORT,
  };

  it('replays the recorded point as given when the viewport is the recorded size', async () => {
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    const outcome = await replayTrace(host, trace([pin]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 60 }]);
  });

  it('hands off with viewport-changed when the viewport is another size, without tapping', async () => {
    const host = makeHost({ viewport: { width: 390, height: 844 } });
    const outcome = await replayTrace(host, trace([pin]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'viewport-changed' });
    expect(host.calls).toEqual([]);
  });

  it('follows the node the point was placed in: the same place inside its live box', async () => {
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 100, y: 200, width: 400, height: 200 } };
    const points: unknown[] = [];
    const host = makeHost({ nodes: [map, email], onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    const outcome = await replayTrace(
      host,
      trace([{ ...pin, within: { target: { role: 'img', name: 'Map' }, fx: 0.75, fy: 0.3 } }]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    // The recording had the map at (0, 0) with the pin at (300, 60); the live map moved to (100, 200).
    expect(points).toEqual([{ x: 400, y: 260 }]);
  });

  it('hands off when the node the point was placed in is gone or has no box, never tapping the bare point', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const host = makeHost({ nodes: [email] });
    const outcome = await replayTrace(host, trace([{ ...pin, within }]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.calls).toEqual([]);
    const boxless: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map' };
    const flat = makeHost({ nodes: [boxless] });
    expect(await replayTrace(flat, trace([{ ...pin, within }]))).toMatchObject({ completed: false, stopReason: 'target-not-found' });
    expect(flat.calls).toEqual([]);
  });

  it('waits for the node the point was placed in while it is listed but hidden, as the hit test that recorded the point skipped hidden nodes', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const shown: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200, height: 200 } };
    const covered: SemanticNode = { ...shown, rect: { x: 600, y: 0, width: 200, height: 200 }, states: { hidden: true } };
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    host.capture = async () => screen(host.looks.length < 3 ? [covered] : [shown]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    // Never the middle of the hidden box at (700, 100).
    expect(points).toEqual([{ x: 300, y: 100 }]);

    const stuck = makeHost({ nodes: [covered] });
    expect(await replayTrace(stuck, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(stuck.calls).toEqual([]);
    expect(stuck.looks.length).toBeGreaterThan(2);
  });

  it('waits for a node that lies outside the viewport, where the point verb would act on the viewport edge instead', async () => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const map = (x: number): SemanticNode => ({ ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y: 0, width: 200, height: 200 } });
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    // Past the right edge of the 1280-wide viewport at first, then scrolled into view.
    host.capture = async () => screen([map(host.looks.length < 3 ? 1300 : 200)]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }]);

    const away = makeHost({ nodes: [map(1300)] });
    expect(await replayTrace(away, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(away.calls).toEqual([]);

    // A node that straddles the edge still holds the point the verb keeps inside the viewport.
    const straddling = makeHost({ nodes: [map(1150)], onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    expect(await replayTrace(straddling, trace([{ ...pin, within: { ...within, fx: 0.9 } }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }, { x: 1330, y: 100 }]);
  });

  it.each(['tapAt', 'hoverAt'] as const)('%s waits when rounding the recorded position would send input outside the control', async (verb) => {
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.99, fy: 0.5 };
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map' };
    const points: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === verb && points.push(detail)) });
    host.capture = async () => screen([{ ...map, rect: { x: 200, y: 0, width: host.looks.length === 1 ? 20 : 100, height: 100 } }]);
    expect(await replayTrace(host, trace([{ ...pin, name: verb, within }]))).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 299, y: 50 }]);
  });

  it.each([
    { edge: 'left', x: -300, y: 0 },
    { edge: 'top', x: 0, y: -300 },
    { edge: 'bottom', x: 0, y: 800 },
  ])('sends no input past the $edge edge of the viewport', async ({ x, y }) => {
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y, width: 200, height: 100 } };
    const host = makeHost({ nodes: [map] });
    const action = { ...pin, within: { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 } };
    expect(await replayTrace(host, trace([action]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.calls).not.toContain('tapAt');
  });

  it('checks the dispatched pixel against the current viewport after a resize', async () => {
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 500, y: 0, width: 100, height: 100 } };
    const host = makeHost({ nodes: [map], viewport: { width: 390, height: 844 } });
    const action = { ...pin, within: { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 } };
    expect(await replayTrace(host, trace([action]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.calls).not.toContain('tapAt');
  });

  it('replays a recorded fraction rounded to one when the dispatched pixel still lies inside the control', async () => {
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200.015625, height: 100 } };
    const host = makeHost({ nodes: [map] });
    const action = { ...pin, point: { x: 400, y: 50 }, within: { target: { role: 'img', name: 'Map' }, fx: 1, fy: 0.5 } };
    expect(await replayTrace(host, trace([action]))).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toContain('tapAt');
  });

  it('waits for a positioned target to be identifiable again after it was found hidden', async () => {
    const map = (id: string, x: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y: 0, width: 200, height: 120 } });
    const original = map('original', 200);
    const twin = map('twin', 500);
    const host = makeHost({});
    host.capture = async () => screen(host.looks.length === 1
      ? [{ ...original, states: { hidden: true } }, twin]
      : [map('new', 200), map('original', 800), twin]);
    const action = { ...pin, within: { target: { role: 'img', name: 'Map', position: { index: 0, of: 2 } }, fx: 0.5, fy: 0.5 } };
    expect(await replayTrace(host, trace([action]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).not.toContain('tapAt');
    // It kept looking past the look that turned ambiguous.
    expect(host.looks.length).toBeGreaterThan(2);
  });

  it('refuses a newly visible twin when the unique target it was waiting for still has no box', async () => {
    const map: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map' };
    const twin: SemanticNode = { ...map, ref: { id: 'other', revision: 'r1' }, rect: { x: 200, y: 0, width: 200, height: 120 } };
    const host = makeHost({});
    host.capture = async () => screen(host.looks.length === 1 ? [map] : [map, twin]);
    const action = { ...pin, within: { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 } };
    expect(await replayTrace(host, trace([action]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).not.toContain('tapAt');
  });

  describe('a target recorded by test id beside a twin without one, found hidden', () => {
    const main: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', testId: 'map-main', rect: { x: 200, y: 0, width: 200, height: 120 } };
    const gone: SemanticNode = { ...main, states: { hidden: true } };
    const twin: SemanticNode = { ref: { id: 'twin', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 500, y: 0, width: 200, height: 120 } };
    const second: SemanticNode = { ...twin, ref: { id: 'second', revision: 'r1' }, rect: { x: 800, y: 0, width: 200, height: 120 } };
    const within = { target: { role: 'img', name: 'Map', testId: 'map-main', twinsWithoutTestId: true as const }, fx: 0.5, fy: 0.5 };

    it.each([
      { verb: 'tapAt', label: 'after it leaves for a look', looks: [[gone, twin], [twin], [main, twin]] },
      { verb: 'hoverAt', label: 'after it leaves for a look', looks: [[gone, twin], [twin], [main, twin]] },
      { verb: 'tapAt', label: 'when a second twin shows before it is back', looks: [[gone, twin], [twin], [twin, second], [main, twin, second]] },
    ] as const)('$verb keeps looking for it $label', async ({ verb, looks }) => {
      const points: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === verb && points.push(detail)) });
      host.capture = async () => screen(looks[Math.min(host.looks.length, looks.length) - 1]!);
      expect(await replayTrace(host, trace([{ ...pin, name: verb, within }]))).toMatchObject({ completed: true, executed: 1 });
      expect(points).toEqual([{ x: 300, y: 60 }]);
      expect(host.looks).toHaveLength(looks.length);
    });
  });

  describe('a target found by test id without a place, beside a same-named control without one', () => {
    // No twins were recorded: the same-named control did not exist when the step was recorded.
    const main: SemanticNode = { ref: { id: 'm', revision: 'r1' }, role: 'img', name: 'Map', testId: 'map-main', rect: { x: 200, y: 0, width: 200, height: 120 } };
    const { rect: _rect, ...boxless } = main;
    const gone: SemanticNode = { ...main, states: { hidden: true } };
    const away: SemanticNode = { ...main, rect: { x: 200, y: 900, width: 200, height: 120 } };
    const other: SemanticNode = { ref: { id: 'o', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 800, y: 0, width: 200, height: 120 } };
    const within = { target: { role: 'img', name: 'Map', testId: 'map-main' }, fx: 0.5, fy: 0.5 };
    const play = async (verb: 'tapAt' | 'hoverAt', looks: readonly (readonly SemanticNode[])[]) => {
      const points: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === verb && points.push(detail)) });
      host.capture = async () => screen(looks[Math.min(host.looks.length, looks.length) - 1]!);
      return { outcome: await replayTrace(host, trace([{ ...pin, name: verb, within }])), points, host };
    };

    it.each([
      { verb: 'tapAt', label: 'with no box', first: boxless },
      { verb: 'hoverAt', label: 'with no box', first: boxless },
      { verb: 'tapAt', label: 'hidden with its box', first: gone },
      { verb: 'tapAt', label: 'out of view', first: away },
    ] as const)('$verb never acts on the other control once the test id leaves (found $label)', async ({ verb, first }) => {
      const { outcome, points, host } = await play(verb, [[first, other], [other]]);
      expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(points).toEqual([]);
      // It keeps looking for the test id until the wait runs out.
      expect(host.looks.length).toBeGreaterThan(3);
    });

    it('acts on it when the test id comes back with a box', async () => {
      const { outcome, points } = await play('tapAt', [[boxless, other], [other], [main, other]]);
      expect(outcome).toMatchObject({ completed: true, executed: 1 });
      expect(points).toEqual([{ x: 300, y: 60 }]);
    });

    it('never acts on the other control once a later look shows the test id, after a look found only that control', async () => {
      const { rect: _box, ...unboxed } = other;
      const { outcome, points, host } = await play('tapAt', [[unboxed], [unboxed, boxless], [other]]);
      expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
      expect(points).toEqual([]);
      expect(host.looks.length).toBeGreaterThan(3);
    });

    it('keeps looking for the test id while two same-named controls without it are left', async () => {
      const second: SemanticNode = { ...other, ref: { id: 's', revision: 'r1' }, rect: { x: 500, y: 0, width: 200, height: 120 } };
      const { outcome, points, host } = await play('tapAt', [[boxless, other, second], [other, second], [main, other, second]]);
      expect(outcome).toMatchObject({ completed: true, executed: 1 });
      expect(points).toEqual([{ x: 300, y: 60 }]);
      expect(host.looks).toHaveLength(3);
    });

    it('still taps a same-named control no look showed the test id beside, once it has a box', async () => {
      const { rect: _box, ...unboxed } = other;
      const { outcome, points } = await play('tapAt', [[unboxed], [other]]);
      expect(outcome).toMatchObject({ completed: true, executed: 1 });
      expect(points).toEqual([{ x: 900, y: 60 }]);
    });
  });

  it('never places the point from an earlier look once the node turns up hidden', async () => {
    // Recorded as the first of two maps. Three show at first, the point inside the first; then two are left and the first is hidden.
    const within = { target: { role: 'img', name: 'Map', position: { index: 0, of: 2 } }, fx: 0.5, fy: 0.5 };
    const map = (id: string, x: number): SemanticNode => ({ ref: { id, revision: 'r1' }, role: 'img', name: 'Map', rect: { x, y: 0, width: 200, height: 200 } });
    const host = makeHost({});
    host.capture = async () => screen(host.looks.length === 1 ? [map('a', 200), map('b', 500), map('c', 800)] : [{ ...map('a', 200), states: { hidden: true } }, map('b', 500)]);
    expect(await replayTrace(host, trace([{ ...pin, within }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.calls).toEqual([]);
  });

  it('lets the recorded point pick among look-alikes when it lies inside exactly one of them', async () => {
    const left: SemanticNode = { ref: { id: 'a', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 0, y: 0, width: 200, height: 200 } };
    const right: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200, height: 200 } };
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const points: unknown[] = [];
    const host = makeHost({ nodes: [left, right], onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    const outcome = await replayTrace(host, trace([{ ...pin, within }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    // (300, 60) lies in the right-hand map; the tap lands at its recorded place inside that box.
    expect(points).toEqual([{ x: 300, y: 100 }]);
  });

  it('hands off on that look, without waiting, when the look-alike the point picks is too narrow for the dispatched pixel', async () => {
    // 170 + 0.99 * 20 = 189.8, which the dispatcher rounds to 190, outside a box that ends at 190.
    const narrow: SemanticNode = { ref: { id: 'a', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 170, y: 0, width: 20, height: 100 } };
    const wide: SemanticNode = { ...narrow, rect: { x: 170, y: 0, width: 100, height: 100 } };
    const other: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 400, y: 0, width: 200, height: 100 } };
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.99, fy: 0.5 };
    const host = makeHost({});
    // The control widens on the next look, where a tap would fit; a control the descriptor identifies would wait for it.
    host.capture = async () => screen(host.looks.length > 1 ? [wide, other] : [narrow, other]);
    const outcome = await replayTrace(host, trace([{ ...pin, point: { x: 185, y: 50 }, within }]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.looks).toHaveLength(1);
    expect(host.calls).not.toContain('tapAt');
  });

  it('ignores a hidden look-alike that keeps its box, as the hit test that recorded the point did', async () => {
    const shown: SemanticNode = { ref: { id: 'a', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200, height: 200 } };
    const hidden: SemanticNode = { ...shown, ref: { id: 'h', revision: 'r1' }, states: { hidden: true } };
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const points: unknown[] = [];
    const host = makeHost({ nodes: [shown, hidden], onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    const outcome = await replayTrace(host, trace([{ ...pin, within }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 100 }]);
  });

  it('taps the recorded point when several nested look-alikes hold it, as a host view and the view inside it do', async () => {
    const host: SemanticNode = { ref: { id: 'h', revision: 'r1' }, role: 'group', name: 'Form', rect: { x: 0, y: 0, width: 400, height: 200 } };
    const inner: SemanticNode = { ref: { id: 'i', revision: 'r1' }, role: 'group', name: 'Form', rect: { x: 10, y: 10, width: 380, height: 180 } };
    const within = { target: { role: 'group', name: 'Form' }, fx: 0.75, fy: 0.3 };
    const points: unknown[] = [];
    const nested = makeHost({ nodes: [host, inner], onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) });
    const outcome = await replayTrace(nested, trace([{ ...pin, within }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 60 }]);
    // An anonymous container among its kind, the merged tree of a screen built for pixels, is the same case.
    const groups: SemanticNode[] = [
      { ref: { id: 'a', revision: 'r1' }, role: 'group', rect: { x: 0, y: 0, width: 400, height: 400 } },
      { ref: { id: 'b', revision: 'r1' }, role: 'group', rect: { x: 0, y: 0, width: 400, height: 100 } },
      { ref: { id: 'c', revision: 'r1' }, role: 'group', rect: { x: 0, y: 300, width: 400, height: 100 } },
    ];
    const anonymous = await replayTrace(makeHost({ nodes: groups, onAction: (name, detail) => void (name === 'tapAt' && points.push(detail)) }), trace([{ ...pin, within: { target: { role: 'group' }, fx: 0.75, fy: 0.6 } }]));
    expect(anonymous).toMatchObject({ completed: true, executed: 1 });
    expect(points).toEqual([{ x: 300, y: 60 }, { x: 300, y: 60 }]);
  });

  it('hands off when the look-alikes holding the point merely overlap instead of nesting, since the one on top may have changed', async () => {
    const lower: SemanticNode = { ref: { id: 'a', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 0, y: 0, width: 320, height: 200 } };
    const upper: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 280, y: 0, width: 200, height: 200 } };
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const host = makeHost({ nodes: [lower, upper] });
    const outcome = await replayTrace(host, trace([{ ...pin, within }]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).not.toContain('tapAt');
  });

  it('hands off when the pixel placed in the look-alike the point picks also lies in a sibling that overlaps it', async () => {
    // (300, 60) lies only in the left map; its middle, x 260, lies in the right one too.
    const left: SemanticNode = { ref: { id: 'a', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 120, y: 0, width: 280, height: 200 } };
    const right: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 240, y: 0, width: 200, height: 50 } };
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.1 };
    const host = makeHost({ nodes: [left, right] });
    const outcome = await replayTrace(host, trace([{ ...pin, within }]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).not.toContain('tapAt');
  });

  it('hands off when the placed pixel lies in a smaller look-alike inside the picked one, which may be a sibling drawn on top', async () => {
    // (300, 60) lies only in the large map; its middle, (260, 100), lies in the small one inside it too.
    const large: SemanticNode = { ref: { id: 'a', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 120, y: 0, width: 280, height: 200 } };
    const small: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 80, width: 80, height: 40 } };
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const host = makeHost({ nodes: [large, small] });
    const outcome = await replayTrace(host, trace([{ ...pin, within }]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    expect(host.calls).not.toContain('tapAt');
  });

  it('hands off among look-alikes when the point settles nothing or the viewport changed', async () => {
    const left: SemanticNode = { ref: { id: 'a', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 0, y: 0, width: 200, height: 200 } };
    const right: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Map', rect: { x: 200, y: 0, width: 200, height: 200 } };
    const within = { target: { role: 'img', name: 'Map' }, fx: 0.5, fy: 0.5 };
    const off = await replayTrace(makeHost({ nodes: [left, right] }), trace([{ ...pin, point: { x: 600, y: 60 }, within }]));
    expect(off).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
    const resized = await replayTrace(makeHost({ nodes: [left, right], viewport: { width: 390, height: 844 } }), trace([{ ...pin, within }]));
    expect(resized).toMatchObject({ completed: false, executed: 0, stopReason: 'target-ambiguous' });
  });

  it('pages to a text on the viewport, on the re-found list, on the viewport for a lost list that filled the screen, and hands off for a lost small one', async () => {
    const calls: unknown[] = [];
    const list: SemanticNode = { ref: { id: 'l', revision: 'r1' }, role: 'list', name: 'Ledger', rect: { x: 0, y: 0, width: 1280, height: 200 } };
    const host = makeHost({ nodes: [list], onAction: (name, detail) => void (name === 'scrollUntil' && calls.push(detail)) });
    const viewport = await replayTrace(host, trace([{ name: 'scrollUntil', summary: 'scroll down until "Row 333" shows', text: 'Row 333', direction: 'down' }]));
    expect(viewport).toMatchObject({ completed: true, executed: 1 });
    const onList = await replayTrace(host, trace([{ name: 'scrollUntil', summary: 's', text: 'Row 333', direction: 'down', target: { role: 'list', name: 'Ledger' }, spans: 0.3 }]));
    expect(onList).toMatchObject({ completed: true, executed: 1 });
    expect(calls).toEqual([
      { text: 'Row 333', direction: 'down', list: undefined },
      { text: 'Row 333', direction: 'down', list: { id: 'l' } },
    ]);
    const lostFull = await replayTrace(makeHost({ nodes: [] }), trace([{ name: 'scrollUntil', summary: 's', text: 'Row 333', direction: 'down', target: { role: 'list', name: 'Ledger' }, spans: 0.9 }]));
    expect(lostFull).toMatchObject({ completed: true, executed: 1 });
    const lostSmall = await replayTrace(makeHost({ nodes: [] }), trace([{ name: 'scrollUntil', summary: 's', text: 'Row 333', direction: 'down', target: { role: 'list', name: 'Ledger' }, spans: 0.3 }]));
    expect(lostSmall).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
  });

  it('repeats a folded viewport scroll as many times as recorded, with a settled look between repeats', async () => {
    const host = makeHost({});
    const outcome = await replayTrace(host, trace([{ name: 'scroll', summary: 'scroll down x4', direction: 'down', times: 4 }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(host.calls).toEqual(['scroll', 'scroll', 'scroll', 'scroll']);
    // Nothing to relocate, so the first repeat takes no look; each later one holds still first.
    expect(host.looks).toEqual(['held-still', 'held-still', 'held-still']);
  });

  it('scrolls the viewport when a list that filled the screen cannot be re-found', async () => {
    const targets: unknown[] = [];
    const host = makeHost({ nodes: [email], onAction: (name, detail) => void (name === 'scroll' && targets.push(detail)) });
    const list = { role: 'group', name: 'Rows 1 to 12' };
    const outcome = await replayTrace(host, trace([{ name: 'scroll', summary: 'scroll down x2', direction: 'down', target: list, times: 2, spans: 0.92 }]));
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(targets).toEqual([{ direction: 'down', t: undefined }, { direction: 'down', t: undefined }]);
  });

  it('waits for a lost list that filled the screen once per folded scroll, not once per repeat', async () => {
    const targets: unknown[] = [];
    const host = makeHost({ nodes: [email], onAction: (name, detail) => void (name === 'scroll' && targets.push(detail)) });
    const startedMs = Date.now();
    const outcome = await replayTrace(
      host,
      trace([{ name: 'scroll', summary: 'scroll down x4', direction: 'down', target: { role: 'group', name: 'Rows 1 to 12' }, times: 4, spans: 0.92 }]),
    );
    expect(outcome).toMatchObject({ completed: true, executed: 1 });
    expect(targets).toEqual(Array.from({ length: 4 }, () => ({ direction: 'down', t: undefined })));
    // One relocation backoff (the first look and eight raw ones over 14s),
    // then one settled look before each later repeat, as a viewport scroll takes.
    expect(Date.now() - startedMs).toBe(14_000);
    expect(host.looks).toEqual(['held-still', ...Array.from({ length: 8 }, () => 'raw'), 'held-still', 'held-still', 'held-still']);
  });

  it('counts the repeats of a folded scroll that ran before a later one lost the list', async () => {
    const list: SemanticNode = { ref: { id: 'g1', revision: 'r1' }, role: 'group', name: 'Rows 1 to 12', rect: { x: 0, y: 0, width: 390, height: 300 } };
    const host = makeHost({ nodes: [list, email] });
    host.capture = async () => {
      host.observations += 1;
      // The list leaves the tree after the first scroll.
      return screen(host.calls.includes('scroll') ? [email] : [list, email]);
    };
    const outcome = await replayTrace(host, trace([{ name: 'scroll', summary: 'scroll down x3', direction: 'down', target: { role: 'group', name: 'Rows 1 to 12' }, times: 3, spans: 0.3 }]));
    expect(outcome).toMatchObject({ completed: false, executed: 1, stopReason: 'target-not-found' });
    expect(outcome.summaries).toEqual(['scroll down x3 (1 of 3 repeats)']);
    expect(host.calls).toEqual(['scroll']);
  });

  it('hands off when a smaller scrolled region cannot be re-found, never scrolling the viewport for it', async () => {
    const host = makeHost({ nodes: [email] });
    const carousel = { role: 'group', name: 'Recommended' };
    const outcome = await replayTrace(host, trace([{ name: 'scroll', summary: 'scroll right', direction: 'right', target: carousel, spans: 0.18 }]));
    expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(host.calls).toEqual([]);
    const unknown = await replayTrace(makeHost({ nodes: [email] }), trace([{ name: 'scroll', summary: 'scroll right', direction: 'right', target: carousel }]));
    expect(unknown).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
  });

});

describe('replayTrace: bare-point drags', () => {
  it('replays a bare-point drag with both points as recorded, on the recorded viewport only', async () => {
    const shape: RecordedAction = {
      name: 'dragAt',
      summary: 'drag from the point (100, 100) to the point (300, 100)',
      from: { point: { x: 100, y: 100 } },
      to: { point: { x: 300, y: 100 } },
      viewport: VIEWPORT,
    };
    const drags: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
    expect(await replayTrace(host, trace([shape]))).toMatchObject({ completed: true, executed: 1 });
    expect(drags).toEqual([{ from: { x: 100, y: 100 }, to: { x: 300, y: 100 } }]);
    const resized = makeHost({ viewport: { width: 390, height: 844 } });
    expect(await replayTrace(resized, trace([shape]))).toMatchObject({ completed: false, executed: 0, stopReason: 'viewport-changed' });
    expect(resized.calls).toEqual([]);
  });

  it('places each end of a bare-point drag inside the live box of the node it sat in, and hands off when one is gone', async () => {
    const board: SemanticNode = { ref: { id: 'b', revision: 'r1' }, role: 'img', name: 'Board', rect: { x: 100, y: 200, width: 400, height: 200 } };
    const moved: RecordedAction = {
      name: 'dragAt',
      summary: 'drag from the point (100, 50) on img "Board" to the point (300, 150) on img "Board"',
      from: { point: { x: 100, y: 50 }, within: { target: { role: 'img', name: 'Board' }, fx: 0.25, fy: 0.25 } },
      to: { point: { x: 300, y: 150 }, within: { target: { role: 'img', name: 'Board' }, fx: 0.75, fy: 0.75 } },
      viewport: VIEWPORT,
    };
    const drags: unknown[] = [];
    const host = makeHost({ nodes: [board, email], onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
    expect(await replayTrace(host, trace([moved]))).toMatchObject({ completed: true, executed: 1 });
    // The recording had the board at (0, 0); the live board moved to (100, 200), and both ends move with it.
    expect(drags).toEqual([{ from: { x: 200, y: 250 }, to: { x: 400, y: 350 } }]);
    const tray = { target: { role: 'img', name: 'Tray' }, fx: 0.5, fy: 0.5 };
    const gone = makeHost({ nodes: [board, email] });
    expect(await replayTrace(gone, trace([{ ...moved, to: { point: { x: 300, y: 150 }, within: tray } }]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    expect(gone.calls).not.toContain('dragAt');
  });

  it('replays a bare-point swipe from where its start landed, keeping its path whatever sits under the end', async () => {
    const row: SemanticNode = { ref: { id: 'r', revision: 'r1' }, role: 'button', name: 'Invoice 7', rect: { x: 0, y: 300, width: 400, height: 100 } };
    const swipe: RecordedAction = {
      name: 'swipeAt',
      summary: 'swipe from the point (300, 50) on button "Invoice 7" to the point (100, 50)',
      from: { point: { x: 300, y: 50 }, within: { target: { role: 'button', name: 'Invoice 7' }, fx: 0.75, fy: 0.5 } },
      // An end recorded inside a node that is gone is not looked for: only the start is placed.
      to: { point: { x: 100, y: 50 }, within: { target: { role: 'img', name: 'Tray' }, fx: 0.5, fy: 0.5 } },
      viewport: VIEWPORT,
    };
    const swipes: unknown[] = [];
    const host = makeHost({ nodes: [row, email], onAction: (name, detail) => void (name === 'swipeAt' && swipes.push(detail)) });
    expect(await replayTrace(host, trace([swipe]))).toMatchObject({ completed: true, executed: 1 });
    // The recording had the row at the top; the live row sits 300 lower, and the path moves with it.
    expect(swipes).toEqual([{ from: { x: 300, y: 350 }, to: { x: 100, y: 350 } }]);
    expect(host.calls).not.toContain('dragAt');
    const gone = makeHost({ nodes: [email] });
    expect(await replayTrace(gone, trace([swipe]))).toMatchObject({ completed: false, executed: 0, stopReason: 'target-not-found' });
    const bare: RecordedAction = { ...swipe, from: { point: { x: 300, y: 50 } }, to: { point: { x: 100, y: 50 } } };
    const resized = makeHost({ viewport: { width: 390, height: 844 } });
    expect(await replayTrace(resized, trace([bare]))).toMatchObject({ completed: false, executed: 0, stopReason: 'viewport-changed' });
  });

  it('places both ends of a bare-point drag on the same look when one end waits and the other moves', async () => {
    const card = (y: number): SemanticNode => ({ ref: { id: 'c', revision: 'r1' }, role: 'button', name: 'Card', rect: { x: 0, y, width: 200, height: 100 } });
    const lane: SemanticNode = { ref: { id: 'l', revision: 'r1' }, role: 'region', name: 'Done', rect: { x: 400, y: 0, width: 200, height: 400 } };
    const drag: RecordedAction = {
      name: 'dragAt',
      summary: 'drag from the point (100, 50) on button "Card" to the point (500, 200) on region "Done"',
      from: { point: { x: 100, y: 50 }, within: { target: { role: 'button', name: 'Card' }, fx: 0.5, fy: 0.5 } },
      to: { point: { x: 500, y: 200 }, within: { target: { role: 'region', name: 'Done' }, fx: 0.5, fy: 0.5 } },
      viewport: VIEWPORT,
    };
    for (const waits of ['destination', 'source'] as const) {
      const drags: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
      let captures = 0;
      host.capture = async () => {
        captures += 1;
        // On the first look one end has not rendered and the other sits at the top; by the next look it moved down.
        if (captures < 2) return screen(waits === 'destination' ? [card(0)] : [lane]);
        return screen([card(300), lane]);
      };
      expect(await replayTrace(host, trace([drag])), waits).toMatchObject({ completed: true, executed: 1 });
      expect(drags, waits).toEqual([{ from: { x: 100, y: 350 }, to: { x: 500, y: 200 } }]);
    }
  });

  it('uses the current observation when both drag points already identify a control', async () => {
    const node = (id: string, role: string, name: string, x: number): SemanticNode => ({
      ref: { id, revision: 'r1' }, role, name, rect: { x, y: 0, width: 150, height: 100 },
    });
    const card = node('card', 'button', 'Card', 25);
    const twin = node('twin', 'button', 'Card', 225);
    const lane = node('lane', 'region', 'Done', 425);
    const other = node('other', 'region', 'Done', 645);
    const extra = node('extra', 'region', 'Done', 865);
    const drag: RecordedAction = {
      name: 'dragAt',
      summary: 'drag Card to Done',
      from: { point: { x: 100, y: 50 }, within: { target: { role: 'button', name: 'Card' }, fx: 0.5, fy: 0.5 } },
      to: { point: { x: 500, y: 50 }, within: { target: { role: 'region', name: 'Done', position: { index: 0, of: 2 } }, fx: 0.5, fy: 0.5 } },
      viewport: VIEWPORT,
    };
    const drags: unknown[] = [];
    const host = makeHost({ onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
    host.capture = async () => host.looks.length === 1
      ? screen([card, twin, lane, other, extra])
      : screen([card, twin, other, extra]);

    expect(await replayTrace(host, trace([drag]))).toMatchObject({ completed: true, executed: 1 });
    expect(drags).toEqual([{ from: { x: 100, y: 50 }, to: { x: 500, y: 50 } }]);
  });

  describe('a drag between points whose destination is late', () => {
    const card: SemanticNode = { ref: { id: 'c', revision: 'r1' }, role: 'button', name: 'Card', rect: { x: 0, y: 0, width: 200, height: 100 } };
    const lane: SemanticNode = { ref: { id: 'l', revision: 'r1' }, role: 'region', name: 'Done', rect: { x: 450, y: 0, width: 200, height: 100 } };
    /** The node under another id, as an engine lists a second control of the same kind. */
    const as = (node: SemanticNode, id: string): SemanticNode => ({ ...node, ref: { id, revision: 'r1' } });
    const at = (node: SemanticNode, x: number): SemanticNode => ({ ...node, rect: { x, y: 0, width: 200, height: 100 } });
    const hidden = (node: SemanticNode): SemanticNode => ({ ...node, states: { hidden: true } });
    const withTestId = (node: SemanticNode, testId: string): SemanticNode => ({ ...node, testId });
    const twin = at(as(card, 'twin'), 220);
    const third = at(as(card, 'third'), 700);
    /** The card 25 pixels to the right, where a drag from its middle starts at x 125. */
    const moved = at(card, 25);
    /** The twin where the card was recorded, under the recorded point. */
    const twinInPlace = as(card, 'twin');
    const firstOfTwo = { position: { index: 0, of: 2 } };
    const primary = { testId: 'card-primary' };

    interface WaitCase {
      readonly label: string;
      /** What the recording kept of the source beside its role and name. */
      readonly source?: Pick<TraceTargetDescriptor, 'position' | 'testId' | 'twinsWithoutTestId'>;
      /** What the recording kept of the drop target beside its role and name. */
      readonly destination?: Pick<TraceTargetDescriptor, 'testId' | 'twinsWithoutTestId'>;
      /** What each look shows, in order. */
      readonly looks: readonly (readonly SemanticNode[])[];
      /** Where the drag starts when the replay sends one. */
      readonly dragsFrom?: { readonly x: number; readonly y: number };
      /** Why the replay stops when it sends none. */
      readonly stops?: 'target-ambiguous' | 'target-not-found';
      /** The last look repeats until the wait runs out. */
      readonly waitsOut?: true;
      /** What one more look would show. Only a replay that misses the case's stop takes it, so the failure shows what that replay does next. */
      readonly laterLook?: readonly SemanticNode[];
    }

    it.each<WaitCase>([
      {
        label: 'waits for the destination when the source point resolves same-named candidates',
        looks: [[card, twin], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'stops when same-named sources overlap at the recorded point',
        looks: [[card, at(twin, 25)]],
        stops: 'target-ambiguous',
      },
      {
        label: 'refuses the remaining twin when the source leaves while waiting for the destination',
        looks: [[card, twin], [twin, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'refuses a twin that moves into the recorded point',
        looks: [[card, twin], [twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when only the unrelated twin leaves',
        looks: [[card, twin], [moved, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when the source count drops from three to two',
        looks: [[card, twin, third], [moved, twin, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'drags a positioned source once the group settles to its recorded count while the destination loads',
        source: firstOfTwo,
        looks: [[card, twin, third], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'picks a positioned source by order, whichever control left',
        source: firstOfTwo,
        looks: [[card, twin, third], [twinInPlace, third, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'stops when the source group grows to three',
        looks: [[card, twin], [card, twin, third]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when a unique source gains a look-alike under the recorded point and moves away while the destination loads',
        looks: [[card], [at(card, 700), twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops on the look that look-alike shows, before the destination does',
        looks: [[card], [at(card, 700), twinInPlace]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when a unique source gains a look-alike anywhere while the destination loads, as nothing tells the two apart',
        looks: [[card], [card, twin, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when the source group grows to three with the newcomer under the recorded point',
        looks: [[card, twin], [at(card, 700), twin, as(card, 'new'), lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when the dispatched pixel lands where a sibling look-alike overlaps the source the point picks',
        looks: [[card, twin], [at(card, 60), at(twin, 150), lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when a visible drop target gains a look-alike under its recorded point while the source loads',
        looks: [[hidden(card), lane], [card, at(lane, 900), as(lane, 'other')]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when a unique source goes hidden and a look-alike shows under the recorded point',
        looks: [[card], [hidden(card), twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'keeps waiting for a unique source that leaves for a look while the destination loads',
        looks: [[card], [], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'keeps waiting for a unique source that is hidden for a look while the destination loads',
        looks: [[card], [hidden(card)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'keeps waiting for a unique source that scrolls out of view for a look while the destination loads',
        looks: [[card], [at(card, 1300)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'keeps waiting for a unique drop target that leaves for a look while the source loads',
        looks: [[hidden(card), lane], [hidden(card)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'stops when a twin stays listed but goes hidden',
        looks: [[card, twin], [moved, hidden(twin), lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'drags the control under the recorded point when the source and its twin swap places',
        looks: [[card, twin], [at(as(card, 'twin'), 0), at(as(card, 'c'), 220), lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'keeps waiting for a positioned source when its destination is already visible',
        source: firstOfTwo,
        looks: [[card, twin, third, lane], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'waits for a positioned source to be identifiable again after it was found hidden',
        source: firstOfTwo,
        looks: [[hidden(card), twin, lane], [hidden(card), twin, third, lane], [card, twin, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'refuses a look-alike under the point while a positioned source found hidden stays ambiguous',
        source: firstOfTwo,
        looks: [[hidden(card), twin, lane], [hidden(card), twinInPlace, third, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'uses a recovered test ID when the same source group remains',
        source: primary,
        looks: [[card, twin], [withTestId(moved, 'card-primary'), twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'stops when the source no longer shares the originally matched test ID',
        source: primary,
        looks: [
          [withTestId(card, 'card-primary'), withTestId(twin, 'card-primary')],
          [withTestId(moved, 'updated-card-id'), withTestId(twin, 'card-primary'), lane],
        ],
        stops: 'target-ambiguous',
      },
      {
        label: 'drags when the originally matched test ID group stays intact',
        source: primary,
        looks: [
          [withTestId(card, 'card-primary'), withTestId(twin, 'card-primary')],
          [withTestId(moved, 'card-primary'), withTestId(twin, 'card-primary'), lane],
        ],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'waits for a late destination that appears hidden and then shows',
        looks: [[card, twin], [moved, twin, hidden(lane)], [moved, twin, lane]],
        dragsFrom: { x: 125, y: 50 },
      },
      {
        label: 'waits for a destination that is hidden on the first look',
        looks: [[card, twin, hidden(at(lane, 900))], [card, twin, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'waits for a hidden destination when the source has no twin',
        looks: [[card], [card, hidden(at(lane, 900))], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'waits for a source that is listed but hidden',
        looks: [[hidden(at(card, 300)), lane], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'waits for a destination that lies outside the viewport',
        looks: [[card, at(lane, 1300)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'keeps dragging the visible source when an offscreen twin unmounts',
        looks: [[card, twin, at(third, 1400)], [card, twin, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'refuses a twin under the source point after the original scrolls out of view',
        looks: [[card, twin], [at(card, 1300), twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'refuses the surviving drop target while the source gains a box',
        looks: [[hidden(card), lane, at(as(lane, 'other'), 750)], [card, at(as(lane, 'other'), 750)]],
        stops: 'target-ambiguous',
      },
      {
        label: 'refuses a new drop target under the point while the original remains hidden',
        looks: [[card, hidden(lane)], [card, hidden(lane), as(lane, 'other')]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when a hidden drop target gains a twin while the source is absent',
        looks: [[hidden(lane)], [hidden(lane), as(lane, 'other')]],
        laterLook: [card, as(lane, 'other')],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops without a drag when the destination stays outside the viewport',
        looks: [[card, twin, at(lane, 1300)]],
        stops: 'target-not-found',
        waitsOut: true,
      },
      {
        label: 'waits for a source that lies outside the viewport',
        looks: [[at(card, 1300), lane], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'stops without a drag when the source stays hidden',
        looks: [[hidden(card), lane]],
        stops: 'target-not-found',
        waitsOut: true,
      },
      {
        label: 'stops without a drag when the destination stays hidden',
        looks: [[card, twin], [moved, twin, hidden(lane)]],
        stops: 'target-not-found',
        waitsOut: true,
      },
      {
        label: 'refuses a recovered test ID on a hidden source',
        source: primary,
        looks: [[card, twin], [card, twin, hidden(withTestId(third, 'card-primary')), lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when a hidden source gains a visible twin under the point',
        looks: [[hidden(card), lane], [hidden(card), twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when the source becomes hidden and its twin moves into the point',
        looks: [[card, twin], [hidden(card), twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'stops when the source loses its box and its twin moves into the point',
        looks: [[card, twin], [{ ref: card.ref, role: 'button', name: 'Card' }, twinInPlace, lane]],
        stops: 'target-ambiguous',
      },
      {
        label: 'keeps looking for a hidden source recorded by test ID after it leaves beside a twin without one',
        source: { ...primary, twinsWithoutTestId: true },
        looks: [[hidden(withTestId(card, 'card-primary')), twin], [twin, lane], [withTestId(card, 'card-primary'), twin, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'keeps that refusal when a second twin shows before the source is back',
        source: { ...primary, twinsWithoutTestId: true },
        looks: [[hidden(withTestId(card, 'card-primary')), twin], [twin, lane], [twin, third, lane], [withTestId(card, 'card-primary'), twin, third, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'never drags from the twin under the point when that hidden source stays away',
        source: { ...primary, twinsWithoutTestId: true },
        looks: [[hidden(withTestId(card, 'card-primary')), twin], [twinInPlace, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'keeps looking for a source recorded by test ID that was found alone, after it leaves beside a twin without one',
        source: { ...primary, twinsWithoutTestId: true },
        looks: [[withTestId(card, 'card-primary'), twin], [twin], [withTestId(card, 'card-primary'), twin, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'stops when a listed source without a place waits on a drop point two overlapping look-alikes leave unsettled',
        looks: [[hidden(card), lane, at(as(lane, 'other'), 500)]],
        laterLook: [card, at(as(lane, 'other'), 900)],
        stops: 'target-ambiguous',
      },
      {
        label: 'still waits for an unlisted source whatever the drop targets show, as main does',
        looks: [[lane, at(as(lane, 'other'), 500)], [card, lane]],
        dragsFrom: { x: 100, y: 50 },
      },
      {
        label: 'never drags from a control that took the place of a source found by test ID while the drop target loads',
        source: primary,
        looks: [[withTestId(card, 'card-primary'), hidden(lane)], [twinInPlace, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'never drops on a look-alike once a drop target found by test ID without a place leaves',
        destination: { testId: 'lane-done' },
        looks: [[card, hidden(withTestId(lane, 'lane-done')), at(as(lane, 'other'), 800)], [card, at(as(lane, 'other'), 800)]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'refuses three same-named sources without the test ID that replace a positioned source found by it',
        source: { ...primary, ...firstOfTwo },
        looks: [[withTestId(card, 'card-primary'), withTestId(twin, 'card-primary')], [card, twin, third, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'refuses a source without the test ID once a later look showed the test ID, after a look found only that source',
        source: primary,
        looks: [[hidden(card)], [hidden(card), hidden(withTestId(as(card, 'recorded'), 'card-primary'))], [card, lane]],
        stops: 'target-ambiguous',
        waitsOut: true,
      },
      {
        label: 'keeps looking for a hidden drop target recorded by test ID after it leaves beside a twin without one',
        destination: { testId: 'lane-done', twinsWithoutTestId: true },
        looks: [[card, hidden(withTestId(lane, 'lane-done')), at(as(lane, 'other'), 800)], [card, at(as(lane, 'other'), 800)], [card, withTestId(lane, 'lane-done'), at(as(lane, 'other'), 800)]],
        dragsFrom: { x: 100, y: 50 },
      },
    ])('$label', async ({ source, destination, looks, dragsFrom, stops, waitsOut, laterLook }) => {
      const drag: RecordedAction = {
        name: 'dragAt',
        summary: 'drag Card to Done',
        from: { point: { x: 100, y: 50 }, within: { target: { role: 'button', name: 'Card', ...source }, fx: 0.5, fy: 0.5 } },
        to: { point: { x: 550, y: 50 }, within: { target: { role: 'region', name: 'Done', ...destination }, fx: 0.5, fy: 0.5 } },
        viewport: VIEWPORT,
      };
      const drags: unknown[] = [];
      const host = makeHost({ onAction: (name, detail) => void (name === 'dragAt' && drags.push(detail)) });
      host.capture = async () => screen(host.looks.length > looks.length && laterLook !== undefined ? laterLook : looks[Math.min(host.looks.length, looks.length) - 1]!);

      const outcome = await replayTrace(host, trace([drag]));
      if (stops === undefined) {
        expect(outcome).toMatchObject({ completed: true, executed: 1 });
        expect(drags).toEqual([{ from: dragsFrom, to: { x: 550, y: 50 } }]);
      } else {
        expect(outcome).toMatchObject({ completed: false, executed: 0, stopReason: stops });
        expect(drags).toEqual([]);
      }
      // A case ends on the last look it lists, unless it waits that look out.
      if (waitsOut === true) expect(host.looks.length).toBeGreaterThan(looks.length + 1);
      else expect(host.looks).toEqual(['held-still', ...looks.slice(1).map(() => 'raw')]);
    });
  });
});
