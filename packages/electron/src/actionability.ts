import { pollCondition, withTimeout, type Deadline, type EngineCall, type ViewportPoint } from '@e2e-dev/core/engine';
import type { Readiness } from '@e2e-dev/dom';
import type { DevTools } from './devtools.ts';
import { GONE, notActionable } from './errors.ts';
import type { NodeOps } from './in-page/node-ops.ts';
import type { AppWindow } from './windows.ts';

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WaitTarget {
  readonly devtools: DevTools;
  readonly window: AppWindow;
  readonly backendNodeId: number;
  readonly operation: EngineCall;
  readonly deadline: Deadline;
}

type ReadinessCheck = { [K in keyof NodeOps]: ReturnType<NodeOps[K]> extends Readiness ? K : never }[keyof NodeOps];

const INERT_REASONS = new Set(['activeModalDialog', 'inertElement']);

async function blocked(target: WaitTarget): Promise<boolean> {
  const { nodes } = await target.window.page.session.send('Accessibility.getPartialAXTree', { backendNodeId: target.backendNodeId, fetchRelatives: false });
  return nodes[0]?.ignoredReasons?.some((reason) => INERT_REASONS.has(reason.name)) === true;
}

export async function checkStable(target: WaitTarget, last: string | undefined): Promise<Readiness> {
  const cut = new Error('the stability read outlasted the wait');
  try {
    return await withTimeout(target.devtools.callOn(target.window.page, target.backendNodeId, 'checkStable'), Math.max(1, target.deadline.remaining()), () => cut);
  } catch (cause) {
    if (cause !== cut) throw cause;
    return { ok: false, reason: last ?? 'it is not stable (its window drew no two frames in time to show it holding still)' };
  }
}

export async function waitReady<K extends ReadinessCheck>(target: WaitTarget, check: K, ...args: Parameters<NodeOps[K]>): Promise<void> {
  let reason = '';
  await pollCondition({
    deadline: target.deadline,
    signal: target.operation.signal,
    negated: false,
    evaluate: async () => {
      const state: Readiness = await target.devtools.callOn(target.window.page, target.backendNodeId, check, ...args);
      if (!state.ok && state.final === true) throw notActionable(`the element cannot take the action: ${state.reason}`);
      if (state.ok && (check === 'checkConnected' || !(await blocked(target)))) return true;
      reason = state.ok ? 'it is inert (a modal or the app blocks it)' : state.reason;
      return false;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
}

export async function actionablePoint(
  target: WaitTarget,
  enabled: boolean,
  { scroll = true, stable = false, control }: { readonly scroll?: boolean; readonly stable?: boolean; readonly control?: number } = {},
): Promise<ViewportPoint> {
  const { devtools, window, backendNodeId } = target;
  const { session } = window.page;
  let reason: string | undefined;
  let point: ViewportPoint | undefined;
  let covered = false;
  const probe = async (): Promise<ViewportPoint | string> => {
    const state = await devtools.callOn(window.page, backendNodeId, 'checkEnabled', enabled);
    if (!state.ok) return state.reason;
    if (scroll && covered) await devtools.callOn(window.page, backendNodeId, 'scrollIntoView');
    else if (scroll) await session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => devtools.callOn(window.page, backendNodeId, 'scrollIntoView'));
    let own = await contentBox(target);
    let fallback = scroll && own === undefined ? await fallbackBox(target, true) : undefined;
    if (stable) {
      const still = await checkStable(target, reason);
      if (!still.ok) return still.reason;
      const rested = await devtools.callOn(window.page, backendNodeId, 'checkEnabled', enabled);
      if (!rested.ok) return rested.reason;
      if (control !== undefined) {
        const controlRested = await devtools.callOn(window.page, control, 'checkControlEnabled');
        if (!controlRested.ok) return controlRested.reason;
      }
      own = await contentBox(target);
      fallback = undefined;
    }
    const box = own ?? (fallback !== undefined ? fallback : await fallbackBox(target, false)) ?? undefined;
    if (box === undefined) return 'it has no box on screen (hidden, or empty)';
    const { cssVisualViewport: viewport } = await session.send('Page.getLayoutMetrics');
    const area = scroll || own === undefined ? { x: 0, y: 0, width: viewport.clientWidth, height: viewport.clientHeight } : await devtools.visibleBox(window.page, backendNodeId);
    const shown = area === null ? undefined : clip(box, area);
    if (shown === undefined) return 'it is outside the window';
    const centre = whole({ x: shown.x + shown.width / 2, y: shown.y + shown.height / 2 });
    const hit = await devtools.callOn(window.page, backendNodeId, 'hitTest', centre.x, centre.y);
    covered = !hit.ok;
    return hit.ok ? centre : hit.reason;
  };
  await pollCondition({
    deadline: target.deadline,
    signal: target.operation.signal,
    negated: false,
    evaluate: async () => {
      const found = await probe();
      if (typeof found === 'string') {
        reason = found;
        return false;
      }
      point = found;
      return true;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason ?? 'it never became actionable'}`),
  });
  if (point === undefined) throw notActionable(`the element cannot take the action: ${reason ?? 'it never became actionable'}`);
  return point;
}

export async function contentBox(target: Pick<WaitTarget, 'devtools' | 'window' | 'backendNodeId'>): Promise<Box | undefined> {
  const { session } = target.window.page;
  const { quads } = await session.send('DOM.getContentQuads', { backendNodeId: target.backendNodeId }).catch((cause: unknown) => {
    if (cause instanceof Error && GONE.test(cause.message)) throw cause;
    return { quads: [] as number[][] };
  });
  return quads.map(boxOf).find((box) => box.width * box.height > 0);
}

async function fallbackBox(target: Pick<WaitTarget, 'devtools' | 'window' | 'backendNodeId'>, scroll: boolean): Promise<Box | null> {
  const { devtools, window, backendNodeId } = target;
  if (scroll) await devtools.callOn(window.page, backendNodeId, 'scrollIntoViewIfNeeded', true);
  return (await devtools.callOn(window.page, backendNodeId, 'stableBox', false)).box;
}

export function whole(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

function boxOf(quad: readonly number[]): Box {
  const xs = [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0];
  const ys = [quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function clip(box: Box, area: Box): Box | undefined {
  const left = Math.max(area.x, box.x);
  const top = Math.max(area.y, box.y);
  const right = Math.min(area.x + area.width, box.x + box.width);
  const bottom = Math.min(area.y + area.height, box.y + box.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : undefined;
}
