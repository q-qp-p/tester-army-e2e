import type { CaptureSnapshotResult } from 'agent-device';
import { KEY_NAMES, parseKey, type SemanticNode, type ViewportSize } from '@e2e-dev/core/engine';
import { canFallbackEnter } from './errors.ts';
import { keyboardOnScreen, SCREEN_KINDS, scrollBoxOf, type ProjectedNode, type ProjectedSnapshot } from './nodes.ts';
import type { AgentDeviceClient, MobilePlatform } from './options.ts';
import { contains, unsupported, type Point, type Rect } from './support.ts';

const CONTROL_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'option',
  'slider',
  'spinbutton',
  'listitem',
  'navigation',
  'toolbar',
  'tablist',
]);

const SCROLL_KINDS: ReadonlySet<string> = new Set(['scroll-view', 'table', 'collection-view', 'recycler-view', 'list-view']);

const STATIC_ROLES: ReadonlySet<string> = new Set(['text', 'image', 'heading', 'status', 'progressbar']);

const CONTROL_CLEARANCE = 8;

const MERGED_SHARE = 0.5;

const EDGE_SHARE = 0.1;

const GRID_STEPS = 40;

function dragRegion(entry: ProjectedNode, platform: MobilePlatform, oversized: boolean): 'scroll' | 'row' | 'control' | 'ignore' {
  if (SCROLL_KINDS.has(entry.kind)) return 'scroll';
  const { role, children } = entry.node;
  if (platform === 'ios') {
    if (oversized && (role === 'toolbar' || role === 'navigation')) return 'ignore';
    if (role === 'listitem' && scrollBoxOf(entry.parent) !== undefined) return 'row';
  }
  if (role !== undefined && CONTROL_ROLES.has(role)) return 'control';
  if (children !== undefined || oversized || STATIC_ROLES.has(role ?? '')) return 'ignore';
  return 'control';
}

export function keyboardDragStart(
  projected: ProjectedSnapshot,
  viewport: ViewportSize,
  keyboardTop: number,
  platform: MobilePlatform,
): { point: Point; onRow: boolean; inScrollView: boolean } | undefined {
  const controls: Rect[] = [];
  const rows: Rect[] = [];
  const scrollViews: Rect[] = [];
  const merged = viewport.width * viewport.height * MERGED_SHARE;
  for (const entry of projected.index) {
    const { rect, states } = entry.node;
    if (rect === undefined || states?.hidden === true || SCREEN_KINDS.has(entry.kind)) continue;
    const region = dragRegion(entry, platform, rect.width * rect.height > merged);
    if (region === 'scroll' && rect.y < keyboardTop) scrollViews.push(rect);
    if (region === 'row') rows.push(grow(rect, CONTROL_CLEARANCE));
    if (region === 'control') controls.push(grow(rect, CONTROL_CLEARANCE));
  }
  const left = viewport.width * EDGE_SHARE;
  const right = viewport.width * (1 - EDGE_SHARE);
  const top = viewport.height * EDGE_SHARE;
  const bottom = Math.min(viewport.height * (1 - EDGE_SHARE), keyboardTop - CONTROL_CLEARANCE);
  const centre = { x: viewport.width / 2, y: viewport.height / 2 };
  const step = Math.min(viewport.width, viewport.height) / GRID_STEPS;
  let best: { point: Point; distance: number; onRow: boolean } | undefined;
  for (let y = centre.y - Math.floor((centre.y - top) / step) * step; y <= bottom; y += step) {
    for (let x = centre.x - Math.floor((centre.x - left) / step) * step; x <= right; x += step) {
      const point = { x, y };
      if (scrollViews.length > 0 && !scrollViews.some((view) => contains(view, point))) continue;
      if (controls.some((control) => contains(control, point))) continue;
      const distance = Math.hypot(x - centre.x, y - centre.y);
      const onRow = rows.some((row) => contains(row, point));
      if (best !== undefined) {
        if (onRow && !best.onRow) continue;
        if (onRow === best.onRow && distance >= best.distance) continue;
      }
      best = { point, distance, onRow };
    }
  }
  return best && { point: best.point, onRow: best.onRow, inScrollView: scrollViews.length > 0 };
}

function grow(rect: Rect, margin: number): Rect {
  return { x: rect.x - margin, y: rect.y - margin, width: rect.width + margin * 2, height: rect.height + margin * 2 };
}

export type KeyboardCapture = Partial<Pick<CaptureSnapshotResult, 'nodes' | 'keyboard' | 'viewport'>>;

export type KeyboardUnknown = {
  readonly code: 'ENGINE_FAILURE' | 'UNSUPPORTED_CAPABILITY';
  readonly message: string;
  readonly settling?: true;
};

const CANNOT_TELL = 'cannot tell whether the keyboard is shown:';

function reportedKeyboard(fact: KeyboardCapture['keyboard']): boolean | undefined {
  if (fact?.kind === 'visibility-only' || fact?.kind === 'tree-rejected') return fact.visible;
  if (fact?.kind === 'visible' || fact?.kind === 'derived') return true;
  if (fact?.kind === 'absent') return false;
  return undefined;
}

export function keyboardShownIn(capture: KeyboardCapture, truncated: boolean): boolean | KeyboardUnknown {
  const fact = capture.keyboard;
  const nodes = capture.nodes ?? [];
  const reported = reportedKeyboard(fact);
  if (reported !== undefined) return reported;
  if (keyboardOnScreen(nodes, capture.viewport)) return true;
  if (fact?.kind === 'tree-rejected') {
    return {
      code: 'ENGINE_FAILURE',
      message: `${CANNOT_TELL} agent-device found keyboard elements but rejected where they sit, and none is drawn on screen, as while the keyboard slides in or out. Read it again once it settles.`,
      settling: true,
    };
  }
  if (truncated) {
    return {
      code: 'ENGINE_FAILURE',
      message: `${CANNOT_TELL} agent-device measured nothing, and the accessibility tree it returned was incomplete (sparse or cut), so missing keys cannot be read as no keyboard. Read it again once the screen has rendered.`,
    };
  }
  const reading = fact?.kind === 'unmeasurable' ? `its keyboard reading was unmeasurable (${fact.reason})` : 'it reported no keyboard reading';
  return {
    code: 'UNSUPPORTED_CAPABILITY',
    message: `${CANNOT_TELL} the tree shows no keyboard drawn on screen, and agent-device did not prove the keyboard absent: ${reading}`,
  };
}

export type SoftKey = { readonly kind: 'enter' } | { readonly kind: 'delete' } | { readonly kind: 'text'; readonly text: string };

export function softKey(key: string): SoftKey {
  const parsed = parseKey(key);
  if (parsed === undefined) {
    throw unsupported(`"${key}" is not a key: press takes one key in the form [Modifier+]...Key, a named key (${KEY_NAMES.join(', ')}) or one character`);
  }
  if (parsed.modifiers.length > 0) {
    throw unsupported(`agent-device cannot hold ${parsed.modifiers.join('+')} on a device surface; press the key alone`);
  }
  if (parsed.key.kind === 'char') return { kind: 'text', text: parsed.key.char };
  switch (parsed.key.name) {
    case 'Enter':
      return { kind: 'enter' };
    case 'Space':
      return { kind: 'text', text: ' ' };
    case 'Backspace':
      return { kind: 'delete' };
    default:
      throw unsupported(
        `agent-device cannot press ${parsed.key.name} on a device surface; only Enter, Space, Backspace, and single characters reach the soft keyboard`,
      );
  }
}

export function typesIntoNode(field: { readonly node: SemanticNode; readonly takesText: boolean }): boolean {
  return field.takesText && (field.node.role !== 'combobox' || field.node.states?.readonly === false);
}

export function deletesFromNode(node: SemanticNode): boolean {
  return node.role === 'textbox' || node.role === 'searchbox' || (node.role === 'combobox' && node.states?.readonly === false);
}

export function describeField(node: SemanticNode): string {
  const role = node.role ?? 'unknown';
  if (node.states?.disabled === true) return `a disabled ${role}`;
  if (node.states?.readonly === true) return `a read-only ${role}`;
  return role;
}

export async function sendSoftKey(client: AgentDeviceClient, key: SoftKey, newlineEnter: boolean, signal: AbortSignal): Promise<unknown> {
  if (key.kind === 'enter') {
    if (newlineEnter) {
      try {
        return await client.interactions.type({ text: '\n', signal });
      } catch (error) {
        if (!canFallbackEnter(error)) throw error;
        signal.throwIfAborted();
      }
    }
    return client.command.keyboard({ action: 'enter', signal });
  }
  return client.interactions.type({ text: key.kind === 'delete' ? '\b' : key.text, signal });
}
