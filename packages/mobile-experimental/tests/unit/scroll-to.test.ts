import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineCall, SemanticNode } from '@e2e-dev/core/engine';
import { projectSnapshot } from '../../src/nodes.ts';
import { above, clipTo, regionSignature } from '../../src/scroll-to.ts';
import type { ScreenFixture, NodeFixture } from '../helpers/screens.ts';
import { PHONE, rawNodes, SETTINGS_NODES, SETTINGS_SNAPSHOT } from '../helpers/screens.ts';
import { harness, openHandle, type Harness } from '../helpers/harness.ts';
import { autoAdvanceTimers, sleep } from '../helpers/engine.ts';

beforeEach(autoAdvanceTimers);

afterEach(() => {
  vi.useRealTimers();
});

const REGION = { x: 0, y: 100, width: 400, height: 800 };

function operation(timeoutMs = 30_000): EngineCall {
  return { signal: new AbortController().signal, timeoutMs, origin: 'test' };
}

function scrolled(offset: number): ScreenFixture {
  const nodes = SETTINGS_NODES.map((node) =>
    node.rect !== undefined && node.rect.y > 100 ? { ...node, rect: { ...node.rect, y: node.rect.y - offset } } : node,
  );
  return { ...SETTINGS_SNAPSHOT, nodes };
}

function screens(h: Harness, list: readonly ScreenFixture[]): void {
  let taken = 0;
  h.fake.respond('snapshot', () => list[Math.min(taken++, list.length - 1)]!);
}

async function opened(): Promise<Harness> {
  const h = harness({ transition: 0 });
  await openHandle(h);
  return h;
}

function named(root: SemanticNode, name: string): SemanticNode {
  const found = [root, ...(root.children ?? []).flatMap(function walk(node): SemanticNode[] {
    return [node, ...(node.children ?? []).flatMap(walk)];
  })].find((node) => node.name === name);
  if (found === undefined) throw new Error(`no node named ${name}`);
  return found;
}

describe('regionSignature', () => {
  const project = (nodes: readonly NodeFixture[]) => {
    let id = 0;
    return projectSnapshot(rawNodes(nodes), { mintId: () => `n${(id += 1)}`, viewport: PHONE }).index;
  };
  const row = (label: string, y: number, role = 'Cell'): NodeFixture => ({ depth: 0, role, label, rect: { x: 0, y, width: 390, height: 44 } });

  it('changes when a row in the region moves, and not when only a row outside it does', () => {
    const region = { x: 0, y: 100, width: 390, height: 400 };
    const before = regionSignature(project([row('A', 120), row('Outside', 600)]), region);
    expect(regionSignature(project([row('A', 120), row('Outside', 640)]), region)).toBe(before);
    expect(regionSignature(project([row('A', 90), row('Outside', 600)]), region)).not.toBe(before);
  });

  it('tells apart pages of a gallery that differ only in their test id', () => {
    const region = { x: 0, y: 0, width: 390, height: 844 };
    const page = (identifier: string): NodeFixture => ({ ...row('Photo', 100, 'Image'), identifier });
    expect(regionSignature(project([page('photo-2')]), region)).not.toBe(regionSignature(project([page('photo-1')]), region));
  });

  it('leaves out a spinner, which turns on its own, and rounds boxes to whole points', () => {
    const region = { x: 0, y: 0, width: 390, height: 844 };
    const base = regionSignature(project([row('A', 120)]), region);
    expect(regionSignature(project([row('A', 120.3), row('Loading', 300, 'ActivityIndicator')]), region)).toBe(base);
  });
});

describe('above', () => {
  it('cuts the region off at the keyboard, and leaves it whole with none or one below it', () => {
    expect(above(REGION, 500)).toEqual({ ...REGION, height: 400 });
    expect(above(REGION, undefined)).toBe(REGION);
    expect(above(REGION, 1_000)).toBe(REGION);
  });
});

describe('clipTo', () => {
  it('keeps the part of a box on the screen, and nothing of one off it', () => {
    expect(clipTo({ x: -10, y: 700, width: 420, height: 400 }, { width: 390, height: 844 })).toEqual({ x: 0, y: 700, width: 390, height: 144 });
    expect(clipTo({ x: 0, y: 900, width: 390, height: 40 }, { width: 390, height: 844 })).toMatchObject({ height: 0 });
  });
});

describe('scrollTo on the device surface', () => {
  it('reports every swipe it sends, edge drags one by one, in debug output', async () => {
    const h = harness({ transition: 0 });
    const phases: string[] = [];
    await h.start();
    await h.open({ onTiming: (phase) => phases.push(phase) });
    await h.handle.openApp!({ restart: true }, operation());
    const point = { x: 100, y: 300 };
    const action = { kind: 'swipeTo', target: { x: 100, y: 100 } } as const;
    await h.handle.performAt!(point, action, operation());
    await h.handle.performAt!(point, { ...action, durationMs: 400 }, operation());
    const { root } = await h.handle.observe!({}, operation());
    screens(h, [scrolled(0), scrolled(300), scrolled(600), scrolled(600)]);
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(phases.filter((phase) => phase === 'mobile.swipe')).toHaveLength(8);
    expect(phases).not.toContain('mobile.input');
  });

  it.each([['ios', 60], ['android', 32]] as const)('drags the %s screen until a drag moves nothing, sending more drags per read while it moves', async (platform, durationMs) => {
    const h = harness({ platform, transition: 0 });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    screens(h, [scrolled(0), scrolled(300), scrolled(600), scrolled(600)]);
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    const calls = h.fake.calls.slice(before).filter((call) => call.method !== 'screenshot' && call.method !== 'settle');
    expect(calls.map((call) => call.method)).toEqual([
      'snapshot',
      'swipe',
      'snapshot',
      'swipe',
      'swipe',
      'snapshot',
      'swipe',
      'swipe',
      'swipe',
      'snapshot',
      'snapshot',
    ]);
    const swipes = h.fake.of('swipe', before);
    expect(swipes).toEqual(swipes.map(() => ({ from: { x: 195, y: 633 }, to: { x: 195, y: 211 }, durationMs })));
  });

  it('waits out the bounce at the edge, so reads that catch it at different heights still end the scroll', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    let drags = 0;
    let bounce: number[] = [];
    h.fake.respond('swipe', () => {
      drags += 1;
      bounce = [120 + drags * 7, 40];
      return null;
    });
    h.fake.respond('snapshot', () => scrolled(600 + (bounce.shift() ?? 0)));
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(5_000));
    expect(drags).toBe(1);
  });

  const list = (offset: number, hiddenBelow: boolean): ScreenFixture => {
    const base = scrolled(offset);
    return { ...base, nodes: base.nodes.map((node) => (node.label === 'Scroller' ? { ...node, scrollable: true, hiddenBelow } : node)) };
  };

  it('reads an Android fling as a fling while the list reports more rows, and confirms the edge on a screen at rest', async () => {
    const h = harness({ platform: 'android', transition: 0 });
    await openHandle(h);
    const { root } = await h.handle.observe!({}, operation());
    let atRest = false;
    let reads = 0;
    const waitsAfterRead: number[] = [];
    h.fake.respond('swipe', () => {
      atRest = false;
      return null;
    });
    h.fake.respond('settle', () => {
      waitsAfterRead.push(reads);
      atRest = true;
      return { settled: true, waitedMs: 0, frames: 0 };
    });
    h.fake.respond('snapshot', () => {
      reads += 1;
      if (reads <= 3) return list(reads * 40, true);
      return list(atRest && reads > 4 ? 200 : 160, false);
    });
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(waitsAfterRead[0]).toBe(4);
    expect(atRest).toBe(true);
    expect(h.fake.of('settle')).toEqual(h.fake.of('settle').map(() => expect.objectContaining({ quietMs: 300 })));
  });

  it('drags once more when a drag moved nothing while the list still reports rows past the edge', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    screens(h, [list(0, true), list(0, true), list(0, true), list(90, false)]);
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(h.fake.of('swipe', before)).toHaveLength(5);
  });

  it('reads again when the screen does not come to rest, so a tree from before the drag does not end the scroll', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    screens(h, [scrolled(0), scrolled(0), scrolled(300), scrolled(300), scrolled(300)]);
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(h.fake.of('swipe', before)).toHaveLength(3);
  });

  it('never reads a truncated capture as unchanged, so a capped tree does not end the scroll', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    const cut = { ...scrolled(0), truncated: true };
    screens(h, [scrolled(0), cut, cut, cut, scrolled(0), scrolled(0)]);
    const before = h.fake.calls.length;
    await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    expect(h.fake.calls.slice(before).filter((call) => call.method === 'swipe')).toHaveLength(9);
  });

  it('drags inside a node\'s own box, and stops after one drag when it is at its edge already', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    const scroller = named(root, 'Scroller');
    await h.handle.perform!(scroller.ref, { kind: 'scrollTo', edge: 'top' }, operation());
    const swipes = h.fake.of('swipe');
    expect(swipes).toEqual([{ from: { x: 195, y: 420 }, to: { x: 195, y: 620 }, durationMs: 60 }]);
  });

  it('keeps dragging the box it measured when the node\'s own label changes as it scrolls', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    const scroller = named(root, 'Scroller');
    let reads = 0;
    h.fake.respond('snapshot', () => {
      reads += 1;
      const base = scrolled(0);
      const label = reads <= 1 ? 'Scroller' : 'Scroller, row 20';
      return { ...base, nodes: base.nodes.map((node) => (node.label === 'Scroller' ? { ...node, label } : node)) };
    });
    await h.handle.perform!(scroller.ref, { kind: 'scrollTo', edge: 'bottom' }, operation());
    const swipes = h.fake.of('swipe');
    expect(swipes.length).toBeGreaterThan(0);
    expect(swipes).toEqual(swipes.map(() => expect.objectContaining({ from: { x: 195, y: 620 } })));
  });

  it('refuses a node with no area on screen as having no bounds, not as covered by a keyboard', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    const hidden = named(root, 'Hidden');
    await expect(h.handle.perform!(hidden.ref, { kind: 'scrollTo', edge: 'bottom' }, operation())).rejects.toMatchObject({
      code: 'NOT_ACTIONABLE',
      message: expect.stringContaining('has no bounds on screen'),
    });
  });

  it('starts no pass the budget cannot finish, so it fails with its own reason, within the budget', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    let loaded = 0;
    h.fake.respond('swipe', async () => {
      await sleep(100);
      return null;
    });
    h.fake.respond('snapshot', async () => {
      await sleep(10);
      const base = scrolled(0);
      return { ...base, nodes: base.nodes.map((node) => (node.label === 'About' ? { ...node, label: `About ${(loaded += 1)}` } : node)) };
    });
    const started = Date.now();
    const failure = await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(900)).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringMatching(/^the content was still moving after 3 drags when the budget ran out$/) });
    expect(Date.now() - started).toBeLessThanOrEqual(900);
  });

  it('counts every drag it sent in its timeout message, not the reads between them', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    let loaded = 0;
    h.fake.respond('snapshot', async () => {
      await sleep(60);
      const base = scrolled(0);
      return { ...base, nodes: base.nodes.map((node) => (node.label === 'About' ? { ...node, label: `About ${(loaded += 1)}` } : node)) };
    });
    const before = h.fake.calls.length;
    const failure = await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(1_500)).catch((cause: unknown) => cause);
    const drags = h.fake.of('swipe', before).length;
    expect(drags).toBeGreaterThan(3);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT', message: `the content was still moving after ${drags} drags when the budget ran out` });
  });

  it('says the screen could not be read whole when every capture is truncated', async () => {
    const h = await opened();
    const { root } = await h.handle.observe!({}, operation());
    h.fake.respond('snapshot', async () => {
      await sleep(60);
      return { ...scrolled(0), truncated: true };
    });
    const failure = await h.handle.perform!(root.ref, { kind: 'scrollTo', edge: 'bottom' }, operation(600)).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringContaining('read with nodes left out (the tree was cut)') });
  });
});
