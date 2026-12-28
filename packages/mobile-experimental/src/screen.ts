import { createHash } from 'node:crypto';
import type { LocatorExpression, SemanticNode, ViewportSize } from '@e2e-dev/core/engine';
import { keyboardShownIn, typesIntoNode } from './keyboard.ts';
import { isScrolledAway, isWithin, keyboardBand, mayTakeText, menuTriggerOf, projectSnapshot, rectOf, type ProjectedNode, type ProjectedSnapshot } from './nodes.ts';
import { obj } from './objects.ts';
import { centreOf, contains, sameRect } from './support.ts';
import type { NodeTarget, Point, RawSnapshot, Rect } from './wire.ts';

export interface Capture {
  readonly raw: RawSnapshot;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly action: number;
  readonly focusRead?: 'transition' | 'settled' | undefined;
}

export interface ScreenRead {
  readonly startedAt: number;
  readonly durationMs: number;
  readonly action: number;
  readonly complete: boolean;
  readonly layout: string;
  readonly stage: Stage | undefined;
  readonly keyboardVisible: boolean;
  readonly keyboardTop: number | undefined;
}

export interface Screen extends ProjectedSnapshot {
  readonly capture: Capture;
  readonly read: ScreenRead;
  readonly keyboard: Rect | undefined;
}

export function readScreen(capture: Capture, mintId: () => string): Screen {
  const { raw, startedAt, durationMs, action } = capture;
  const { viewport } = raw;
  const shown = raw.keyboard.state === 'visible' ? raw.keyboard.frame : undefined;
  const drawn = shown ?? keyboardBand(raw.nodes, viewport);
  const keyboard = raw.keyboard.state === 'unknown' ? drawn : shown;
  const projection = projectSnapshot(raw.nodes, { mintId, viewport, keyboard });
  return {
    ...projection,
    capture,
    keyboard,
    read: {
      startedAt,
      durationMs,
      action,
      complete: !raw.truncated,
      layout: layoutOf(projection.index),
      stage: stageOf(raw),
      keyboardVisible: keyboardShownIn(raw) === true,
      keyboardTop: drawn?.y,
    },
  };
}

const KEYBOARD_WINDOWS: ReadonlySet<string | undefined> = new Set(['UITextEffectsWindow', 'UIRemoteKeyboardWindow']);

const DIALOGS: ReadonlySet<string> = new Set(['Sheet', 'Dialog']);

const CONTROLLER_HOLDER = 'UIViewControllerWrapperView';

export interface Stage {
  readonly controllers: string;
  readonly windows: string;
  readonly presented: boolean;
  readonly changing: boolean;
  readonly views?: ReadonlyMap<number, Rect>;
}

export type StageChange = 'nothing' | 'screen' | 'unknown';

const ANDROID_SYSTEM_UI = 'com.android.systemui';

const KEPT_SHARE = 2 / 3;

const COVERING_WIDTH = 0.9;

const COVERING_HEIGHT = 0.4;

export function stageChange(before: Stage | undefined, now: Stage | undefined, viewport: ViewportSize): StageChange {
  if (before === undefined || now === undefined || before.windows !== now.windows) return 'unknown';
  if (before.views !== undefined && now.views !== undefined) return keepsViews(before.views, now.views, viewport) ? 'nothing' : 'unknown';
  return now.presented || now.controllers !== before.controllers ? 'screen' : 'nothing';
}

function keepsViews(before: ReadonlyMap<number, Rect>, now: ReadonlyMap<number, Rect>, { width, height }: ViewportSize): boolean {
  let kept = 0;
  for (const [view, rect] of now) {
    const was = before.get(view);
    if (was !== undefined) kept += 1;
    const moved = was === undefined || was.x !== rect.x || was.y !== rect.y;
    if (moved && rect.width >= width * COVERING_WIDTH && rect.height >= height * COVERING_HEIGHT) return false;
  }
  return kept >= before.size * KEPT_SHARE;
}

function androidStage({ nodes, keyboard }: RawSnapshot): Stage | undefined {
  const views = new Map<number, Rect>();
  const windows = new Set<string>();
  for (const { viewId, windowId, onKeyboard, invisible, bundleId, rect } of nodes) {
    if (onKeyboard) continue;
    if (windowId !== undefined) windows.add(windowId);
    if (viewId !== undefined && !invisible && bundleId !== ANDROID_SYSTEM_UI) views.set(viewId, rect);
  }
  if (views.size === 0) return undefined;
  return { controllers: '', windows: [keyboard.state, ...windows].join(' '), presented: false, changing: false, views };
}

function stageOf(raw: RawSnapshot): Stage | undefined {
  return raw.unit === 'pt' ? iosStage(raw) : androidStage(raw);
}

function iosStage({ nodes }: RawSnapshot): Stage | undefined {
  const controllers: string[] = [];
  const windows: string[] = [];
  const open: { readonly depth: number; readonly holdsControllers: boolean; children: number }[] = [];
  let identified = false;
  let presented = false;
  let changing = false;
  for (const { depth, role, subrole, windowId } of nodes) {
    while ((open.at(-1)?.depth ?? -1) >= depth) open.pop();
    const parent = open.at(-1);
    const isFirst = (parent?.children ?? 0) === 0;
    if (parent !== undefined) parent.children += 1;
    identified ||= windowId !== undefined;
    presented ||= DIALOGS.has(role);
    if (windowId !== undefined && parent?.holdsControllers === true) {
      controllers.push(windowId);
      changing ||= !isFirst;
    } else if (role === 'Alert') {
      presented = true;
    } else if (role === 'Window' && !KEYBOARD_WINDOWS.has(subrole)) {
      windows.push(role);
      presented ||= windows.length > 1;
    } else if (windowId !== undefined) {
      if (isFirst) windows.push(windowId);
      else presented = true;
    }
    open.push({ depth, holdsControllers: subrole === CONTROLLER_HOLDER, children: 0 });
  }
  return identified ? { controllers: controllers.join(' '), windows: windows.join(' '), presented, changing } : undefined;
}

function layoutOf(index: readonly ProjectedNode[]): string {
  const rects = index
    .flatMap(({ onKeyboard, node: { role, testId, rect } }) => {
      if (onKeyboard) return [];

      if (role === 'text') {
        if (testId === undefined) return [];

        return rect === undefined ? [`text ${testId}`] : [`text ${testId} ${Math.round(rect.x)},${Math.round(rect.y)}`];
      }

      return rect === undefined
        ? []
        : [`${role ?? ''} ${testId ?? ''} ${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`];
    })
    .toSorted()
    .join('\n');
  return createHash('sha1').update(rects).digest('base64');
}

export interface Aim {
  readonly point: Point;
  readonly target: NodeTarget;
  readonly blocked: 'covered' | 'off screen' | 'scrolled away' | 'under the keyboard' | undefined;
}

export interface NodeBinding {
  readonly id: string;
  readonly node: SemanticNode;
  readonly aim: Aim | undefined;
  readonly controlAim: Aim | undefined;
  readonly viewport: ViewportSize;
  readonly takesText: boolean;
  readonly hidesText: boolean;
  readonly inDialog: boolean;
  readonly ordinal: number;
  readonly lookalikes: number;
  readonly unnamed: { readonly ordinal: number; readonly lookalikes: number };
  readonly content: string[] | undefined;
  readonly viewId: number | undefined;
  readonly read: ScreenRead;
  readonly locatedBy: LocatorExpression | undefined;
}

function isInDialog(entry: ProjectedNode): boolean {
  for (let container = entry.parent; container !== undefined; container = container.parent) {
    if (container.node.role === 'dialog' || container.node.role === 'alert') return true;
  }
  return false;
}

export function bindNode(entry: ProjectedNode, screen: Screen, locatedBy?: LocatorExpression): NodeBinding {
  const { children: _children, ...node } = entry.node;
  const place = lookalikesIn(screen.index).places.get(entry);
  const unnamed = unnamedIn(screen.index).places.get(entry);
  const aim = aimAt(entry, screen);
  const trigger = menuTriggerOf(entry, screen.index);
  const control = trigger ?? controlOf(entry, screen.index);
  return {
    id: entry.id,
    node,
    aim,
    controlAim: control === entry ? aim : aimAt(control, screen, trigger === undefined ? undefined : targetIdentity(entry)),
    viewport: screen.viewport,
    takesText: mayTakeText(entry.node),
    hidesText: entry.raw.secure,
    inDialog: isInDialog(entry),
    ordinal: place?.ordinal ?? -1,
    lookalikes: place?.group.length ?? 0,
    unnamed: { ordinal: unnamed?.ordinal ?? -1, lookalikes: unnamed?.group.length ?? 0 },
    content: entry.content,
    viewId: entry.raw.viewId,
    read: screen.read,
    locatedBy,
  };
}

function targetIdentity({ raw: { role, identifier, label } }: ProjectedNode): Pick<NodeTarget, 'role' | 'identifier' | 'label'> {
  return obj({ role, identifier, label });
}

function aimAt(entry: ProjectedNode, { index, viewport, keyboard }: Screen, parent?: NodeTarget['parent']): Aim | undefined {
  const { raw } = entry;
  const rect = rectOf(raw);
  if (rect === undefined) return undefined;
  const point = centreOf(rect);
  return {
    point,
    target: obj({ ...targetIdentity(entry), rect: { ...rect }, parent, content: hasOwnTestId(entry, index) ? undefined : entry.content }),
    blocked: blockedAt(point, entry, index, viewport, keyboard),
  };
}

function blockedAt(point: Point, entry: ProjectedNode, index: readonly ProjectedNode[], viewport: ViewportSize, keyboard: Rect | undefined): Aim['blocked'] {
  if (!contains({ x: 0, y: 0, ...viewport }, point)) return isScrolledAway(point, entry) ? 'scrolled away' : 'off screen';
  const { raw } = entry;
  if (raw.hittable || !raw.enabled || raw.invisible) return undefined;
  const position = lookalikesIn(index).places.get(entry)?.position ?? index.length;
  for (let at = position + 1; at < index.length; at += 1) {
    const inside = (index[at] as ProjectedNode).raw;
    if (inside.depth <= raw.depth) break;
    if (inside.hittable && contains(inside.rect, point)) return undefined;
  }
  return !entry.onKeyboard && keyboard !== undefined && contains(keyboard, point) ? 'under the keyboard' : 'covered';
}

function depthBelow(entry: ProjectedNode, ancestor: ProjectedNode): number {
  let hops = 0;
  for (let current = entry.parent; current !== undefined; current = current.parent) {
    hops += 1;
    if (current === ancestor) return hops;
  }
  return hops;
}

function controlOf(entry: ProjectedNode, index: readonly ProjectedNode[]): ProjectedNode {
  const { role } = entry.node;
  if (role !== 'switch' && role !== 'checkbox') return entry;
  let control = entry;
  let depth = 0;
  for (const candidate of index) {
    if (candidate.node.role !== role || candidate.node.rect === undefined || !isWithin(candidate, entry)) continue;
    const candidateDepth = depthBelow(candidate, entry);
    if (candidateDepth > depth) {
      control = candidate;
      depth = candidateDepth;
    }
  }
  return control;
}

export function sameInputPolicy(before: SemanticNode, after: SemanticNode): boolean {
  return before.inputPurpose === after.inputPurpose &&
    before.states?.disabled === after.states?.disabled &&
    before.states?.secure === after.states?.secure &&
    before.states?.hidden === after.states?.hidden;
}

interface Place {
  readonly position: number;
  readonly ordinal: number;
  readonly group: readonly ProjectedNode[];
}

interface Lookalikes {
  readonly groups: ReadonlyMap<string, readonly ProjectedNode[]>;
  readonly places: ReadonlyMap<ProjectedNode, Place>;
}

function lookalikeKey({ role, testId, name, text }: SemanticNode): string {
  return JSON.stringify([role, testId, name, text]);
}

function grouping(keyOf: (entry: Pick<ProjectedNode, 'node' | 'content'>) => string): (index: readonly ProjectedNode[]) => Lookalikes {
  const byIndex = new WeakMap<readonly ProjectedNode[], Lookalikes>();
  return (index) => {
    const known = byIndex.get(index);
    if (known !== undefined) return known;

    const groups = new Map<string, ProjectedNode[]>();
    const places = new Map<ProjectedNode, Place>();
    for (const [position, entry] of index.entries()) {
      const key = keyOf(entry);
      const group = groups.get(key) ?? [];
      places.set(entry, { position, ordinal: group.length, group });
      group.push(entry);
      groups.set(key, group);
    }

    const grouped = { groups, places };
    byIndex.set(index, grouped);
    return grouped;
  };
}

const lookalikesIn = grouping(({ node }) => lookalikeKey(node));

function unnamedKey({ node, content }: Pick<ProjectedNode, 'node' | 'content'>): string {
  return content === undefined ? lookalikeKey(node) : JSON.stringify([node.role, node.testId]);
}

const unnamedIn = grouping(unnamedKey);

function hasOwnTestId(entry: ProjectedNode, index: readonly ProjectedNode[]): boolean {
  return entry.node.testId !== undefined && unnamedIn(index).places.get(entry)?.group.length === 1;
}

export function wasOn({ node }: ProjectedNode, { index }: ProjectedSnapshot): boolean {
  return lookalikesIn(index).groups.has(lookalikeKey(node));
}

function alikeButForContent(entry: NodeBinding, index: readonly ProjectedNode[]): readonly ProjectedNode[] {
  return unnamedIn(index).groups.get(unnamedKey(entry)) ?? [];
}

function alike(entry: NodeBinding, index: readonly ProjectedNode[]): readonly ProjectedNode[] {
  const same = lookalikesIn(index).groups.get(lookalikeKey(entry.node)) ?? [];
  if (same.length > 0 || entry.node.testId === undefined || entry.unnamed.lookalikes !== 1) return same;
  const now = alikeButForContent(entry, index);
  return now.length === 1 ? now : same;
}

function named({ node }: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode[] {
  return index.filter((candidate) => candidate.node.role === node.role && candidate.node.testId === node.testId);
}

export function standsAlone(entry: NodeBinding, before: readonly ProjectedNode[]): boolean {
  return (entry.node.testId !== undefined && named(entry, before).length === 1) || alike(entry, before).length === 1;
}

export function findTapped(entry: NodeBinding, index: readonly ProjectedNode[], before: readonly ProjectedNode[]): ProjectedNode | undefined {
  const { testId, rect } = entry.node;
  if (testId !== undefined && named(entry, before).length === 1) {
    const now = named(entry, index);
    return now.length === 1 ? now[0] : undefined;
  }
  const here = alike(entry, index);
  if (alike(entry, before).length !== 1 || here.length !== 1) return undefined;
  return sameRect(here[0]?.node.rect, rect) ? here[0] : undefined;
}

export function refind(entry: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode | undefined {
  const candidates = alike(entry, index);
  if (candidates.length <= 1 || entry.node.rect === undefined) return candidates[0];
  const was = centreOf(entry.node.rect);
  let best = candidates[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  const ordered = candidates.length === entry.lookalikes;
  for (const [position, candidate] of candidates.entries()) {
    if (candidate.node.rect === undefined) continue;
    const at = centreOf(candidate.node.rect);
    const distance = Math.hypot(at.x - was.x, at.y - was.y);
    if (distance < bestDistance || (distance === bestDistance && ordered && position === entry.ordinal)) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

export function focusAfterTap(entry: NodeBinding, index: readonly ProjectedNode[]): 'here' | 'elsewhere' | 'unreported' {
  const byId = entry.node.testId === undefined ? [] : named(entry, index);
  const here = alike(entry, index);
  let field = refind(entry, index);
  if (byId.length === 1) [field] = byId;
  else if (here.length === entry.lookalikes) field = here[entry.ordinal];
  const focused = index.filter((candidate) => candidate.node.states?.focused === true && typesIntoNode({ node: candidate.node, takesText: mayTakeText(candidate.node) }));
  if (field?.node.states?.focused === true) return 'here';
  if (focused.length === 0) return 'unreported';
  const isField = (candidate: ProjectedNode): boolean =>
    field === undefined ? candidate.node.role === entry.node.role && sameRect(candidate.node.rect, entry.node.rect) : isWithin(candidate, field) || isWithin(field, candidate);
  return focused.some(isField) ? 'here' : 'elsewhere';
}

function sharesContent({ content: before = [] }: NodeBinding, { content: now = [] }: ProjectedNode): boolean {
  return before.every((text) => now.includes(text)) || now.every((text) => before.includes(text));
}

export function scrolledTo(entry: NodeBinding, index: readonly ProjectedNode[]): readonly ProjectedNode[] {
  const inPlace = (candidates: readonly ProjectedNode[], ordinal: number, count: number): readonly ProjectedNode[] => {
    if (candidates.length === 1) return candidates;
    return candidates.length === count ? candidates.slice(ordinal, ordinal + 1) : [];
  };
  const others = alikeButForContent(entry, index);
  const views = entry.viewId === undefined ? [] : others.filter(({ raw }) => raw.viewId === entry.viewId);
  const view = views.length === 1 ? views[0] : undefined;
  if (view !== undefined && sharesContent(entry, view)) return [view];
  const candidates = entry.node.name === undefined ? [] : alike(entry, index);
  if (candidates.length > 0) return inPlace(candidates, entry.ordinal, entry.lookalikes);
  if (view !== undefined) return [];
  return inPlace(others, entry.unnamed.ordinal, entry.unnamed.lookalikes).filter((candidate) => sharesContent(entry, candidate));
}

export function samePlace(entry: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode | undefined {
  const found = refind(entry, index);
  return found !== undefined && sameRect(found.node.rect, entry.node.rect) ? found : undefined;
}

export function secureBounds({ index, read, capture }: Screen): readonly Rect[] | undefined {
  if (!read.complete) return undefined;
  const bounds: Rect[] = [];
  for (const rect of capture.raw.hiddenSecure ?? []) {
    if (rectOf({ rect }) === undefined) return undefined;
    bounds.push(rect);
  }
  for (const { node } of index) {
    if (node.states?.secure !== true) continue;
    if (node.rect === undefined) return undefined;
    bounds.push(node.rect);
  }
  return bounds;
}

export function sameSecureBounds(before: Screen, after: Screen): boolean {
  const was = secureBounds(before);
  const now = secureBounds(after);
  if (was === undefined || was.length !== now?.length) return false;
  if (before.viewport.width !== after.viewport.width || before.viewport.height !== after.viewport.height) return false;
  return was.every((rect, index) => sameRect(rect, now[index]));
}
