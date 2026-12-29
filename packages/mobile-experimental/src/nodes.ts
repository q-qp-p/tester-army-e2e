import type { ScrollDirection, SemanticNode, ViewportSize } from '@e2e-dev/core/engine';
import { centreOf, contains, type Drag, type ScrollBox } from './support.ts';
import type { Point, RawNode, Rect } from './wire.ts';

export interface ProjectedNode {
  readonly id: string;
  readonly kind: string;
  readonly app: string | undefined;
  readonly raw: RawNode;
  readonly appName: string | undefined;
  readonly node: SemanticNode;
  readonly parent: ProjectedNode | undefined;
  readonly onKeyboard: boolean;
  readonly behindKeyboard: boolean;
  readonly content: string[] | undefined;
}

export interface ProjectedSnapshot {
  readonly roots: readonly SemanticNode[];
  readonly index: readonly ProjectedNode[];
  readonly viewport: ViewportSize;
}

const ROLE_MAP: Readonly<Record<string, string>> = {
  'pop-up-button': 'button',
  'disclosure-triangle': 'button',
  'text-field': 'textbox',
  'search-field': 'textbox',
  'text-view': 'textbox',
  'secure-text-field': 'textbox',
  toggle: 'switch',
  'check-box': 'checkbox',
  'static-text': 'text',
  cell: 'listitem',
  'tab-bar': 'tablist',
  'tab-group': 'tablist',
  'segmented-control': 'tablist',
  'menu-bar': 'menubar',
  'menu-item': 'menuitem',
  'menu-bar-item': 'menuitem',
  'menu-button': 'menuitem',
  'radio-group': 'radiogroup',
  'radio-button': 'radio',
  stepper: 'spinbutton',
  'table-row': 'row',
  sheet: 'dialog',
  'navigation-bar': 'navigation',
  'activity-indicator': 'status',
  'progress-indicator': 'progressbar',
};

const SECURE_KIND = 'secure-text-field';
const TEXT_INPUT_ROLES = new Set(['textbox', 'searchbox', 'combobox']);

export function mayTakeText(node: SemanticNode): boolean {
  if (node.role === undefined) return false;
  if (TEXT_INPUT_ROLES.has(node.role)) return true;
  if (node.role !== 'other') return false;
  if (node.value !== undefined) return true;
  const children = node.children ?? [];
  return children.length > 0 && children.every((child) => child.role === 'text' && child.children === undefined);
}

const FIELD_ROLES: ReadonlySet<string> = new Set(['textbox', 'searchbox']);

export function withEmptyState(node: SemanticNode): SemanticNode {
  if (node.states?.secure === true) return node;
  return { ...node, states: { ...node.states, empty: !holdsContent(node) } };
}

function holdsContent(node: SemanticNode): boolean {
  if (node.states?.secure === true) return false;
  if (node.role !== undefined && FIELD_ROLES.has(node.role)) return (node.value ?? '') !== '';
  return (node.text ?? '').trim() !== '' || (node.value ?? '').trim() !== '' || (node.children ?? []).some(holdsContent);
}

const CHECKABLE_ROLES = new Set(['switch', 'checkbox']);
const CHECKED_VALUES = new Set(['1', 'on', 'true', 'checked', 'selected']);
const UNCHECKED_VALUES = new Set(['0', 'off', 'false', 'unchecked']);

export function rectOf({ rect }: Pick<RawNode, 'rect'>): Rect | undefined {
  return rect.x === 0 && rect.y === 0 && rect.width === 0 && rect.height === 0 ? undefined : rect;
}

function drawnKeyboard(nodes: readonly RawNode[], screen: ViewportSize): Rect[] {
  return nodes.flatMap(({ onKeyboard, invisible, rect }) => {
    if (!onKeyboard || invisible || rect.width <= 0 || rect.height <= 0) return [];
    return rect.x < screen.width && rect.x + rect.width > 0 && rect.y < screen.height && rect.y + rect.height > 0 ? [rect] : [];
  });
}

export function keyboardOnScreen(nodes: readonly RawNode[], screen: ViewportSize): boolean {
  return drawnKeyboard(nodes, screen).length > 0;
}

export function keyboardBand(nodes: readonly RawNode[], screen: ViewportSize): Rect | undefined {
  const drawn = drawnKeyboard(nodes, screen);
  if (drawn.length === 0) return undefined;
  const x = Math.min(...drawn.map((rect) => rect.x));
  const y = Math.min(...drawn.map((rect) => rect.y));
  const right = Math.max(...drawn.map((rect) => rect.x + rect.width));
  const bottom = Math.max(screen.height, ...drawn.map((rect) => rect.y + rect.height));
  return { x, y, width: right - x, height: bottom - y };
}

const REACT_NATIVE_ROLE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  alert: 'alert',
  checkbox: 'checkbox',
  'combo box': 'combobox',
  menu: 'menu',
  'menu bar': 'menubar',
  'menu item': 'menuitem',
  'progress bar': 'progressbar',
  'radio button': 'radio',
  'radio group': 'radiogroup',
  'scroll bar': 'scrollbar',
  'spin button': 'spinbutton',
  switch: 'switch',
  tab: 'tab',
  'tab list': 'tablist',
  timer: 'timer',
  'tool bar': 'toolbar',
};

const REACT_NATIVE_STATE_WORDS: ReadonlySet<string> = new Set(['checked', 'unchecked', 'expanded', 'collapsed']);

const REACT_NATIVE_LOOSE_STATE_WORDS: ReadonlySet<string> = new Set(['mixed', 'busy']);

function reactNativeValue({ roleDescription, value }: RawNode): { readonly expanded: boolean | undefined; readonly value: string | undefined } | undefined {
  if (roleDescription === undefined || value === undefined) return undefined;
  const words = value.split(', ').slice(1);
  let expanded: boolean | undefined;
  const kept: string[] = [];
  for (let word = words[0]; word !== undefined; word = words[0]) {
    const state = word.toLowerCase();
    if (REACT_NATIVE_LOOSE_STATE_WORDS.has(state)) kept.push(word);
    else if (!REACT_NATIVE_STATE_WORDS.has(state)) break;
    else if (state === 'expanded' || state === 'collapsed') expanded = state === 'expanded';
    words.shift();
  }
  const rest = [...kept, ...words];
  return { expanded, value: rest.length === 0 ? undefined : rest.join(', ') };
}

const ANDROID_ROLE_MAP: Readonly<Record<string, string>> = {
  'text-view': 'text',
  'edit-text': 'textbox',
  'auto-complete-text-view': 'textbox',
  'text-input-edit-text': 'textbox',
  'search-view': 'textbox',
  button: 'button',
  'image-button': 'button',
  'material-button': 'button',
  'image-view': 'image',
  switch: 'switch',
  'switch-compat': 'switch',
  'switch-material': 'switch',
  'toggle-button': 'switch',
  'check-box': 'checkbox',
  'material-check-box': 'checkbox',
  'radio-button': 'radio',
  'seek-bar': 'slider',
  slider: 'slider',
  spinner: 'combobox',
  'progress-bar': 'progressbar',
  'radio-group': 'radiogroup',
  'number-picker': 'spinbutton',
  toolbar: 'toolbar',
  'tab-layout': 'tablist',
  'tab-widget': 'tablist',
  'bottom-navigation-view': 'tablist',
  'tab-layout$tab-view': 'tab',
  'bottom-navigation-item-view': 'tab',
  'web-view': 'document',
  'recycler-view': 'list',
  'list-view': 'list',
  'abs-list-view': 'list',
  'grid-view': 'list',
  'scroll-view': 'group',
  'view-group': 'group',
  view: 'group',
  'compose-view': 'group',
  'view-factory-holder': 'group',
  'card-view': 'group',
};

const NAMED_BY_CONTENT: ReadonlySet<string | undefined> = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'menuitem',
  'radio',
  'switch',
  'tab',
]);

const NAMES_NO_OWNER: ReadonlySet<string | undefined> = new Set([...NAMED_BY_CONTENT, ...TEXT_INPUT_ROLES, 'slider', 'spinbutton']);

const ANDROID_TITLE_IDS = [':id/collapsing_toolbar', ':id/action_bar', ':id/toolbar'];

function kindOf(raw: RawNode): string {
  return normalizeKind(raw.role);
}

function isAndroidClass(role: string): boolean {
  return role.includes('.');
}

const KIND_CACHE_LIMIT = 1024;
const normalizedKinds = new Map<string, string>();

function normalizeKind(type: string): string {
  const kept = normalizedKinds.get(type);
  if (kept !== undefined) return kept;
  const kind = type.slice(type.lastIndexOf('.') + 1)
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replaceAll(/[\s_]+/g, '-')
    .toLowerCase();
  if (normalizedKinds.size < KIND_CACHE_LIMIT) normalizedKinds.set(type, kind);
  return kind;
}

const TAB_CONTAINER_KINDS = new Set(['tab-bar', 'segmented-control']);

export const FLOATING_TAB = '_UIFloatingTabBarItemCell';

export const FLOATING_TAB_BAR = '_UIFloatingTabBar';

function roleOf(kind: string, android: boolean, subrole: string | undefined, parentKind: string | undefined): string | undefined {
  if (kind === '') return undefined;
  if (android) return ANDROID_ROLE_MAP[kind] ?? (kind.endsWith('layout') ? 'group' : kind);
  if (subrole === FLOATING_TAB) return 'tab';
  if (subrole === FLOATING_TAB_BAR) return 'tablist';
  if (kind === 'button' && parentKind !== undefined && TAB_CONTAINER_KINDS.has(parentKind)) return 'tab';
  return ROLE_MAP[kind] ?? kind;
}

function containerKind(parent: ProjectedNode | undefined): string | undefined {
  let node = parent;
  while (node?.kind === 'other') node = node.parent;
  return node?.kind;
}

function describedRole(source: RawNode, echoesLink: boolean): string | undefined {
  if (source.heading) return 'heading';
  if (source.roleDescription === undefined) return undefined;
  if (describesLink(source)) return echoesLink ? undefined : 'link';
  return REACT_NATIVE_ROLE_DESCRIPTIONS[source.roleDescription.toLowerCase()];
}

function describesLink(node: RawNode): boolean {
  return node.roleDescription?.toLowerCase() === 'link';
}

function echoedLinks(raw: readonly RawNode[], parents: readonly (number | undefined)[]): ReadonlyMap<number, number> {
  const echoes = new Map<number, number>();
  raw.forEach((node, position) => {
    const parent = parents[position];
    if (parent === undefined || !describesLink(node) || kindOf(node) !== 'button') return;
    const text = raw[parent] as RawNode;
    const name = rawName(node);
    if (name !== undefined && describesLink(text) && nonEmpty(text.label) === name) echoes.set(position, parent);
  });
  return echoes;
}

function rawName(node: RawNode): string | undefined {
  return nonEmpty(node.contentDescription) ?? nonEmpty(node.label);
}

function isMenuTrigger(node: RawNode, parent: ProjectedNode | undefined): boolean {
  return parent?.kind === 'pop-up-button' && kindOf(node) === 'button' && rawName(node) === undefined && nonEmpty(node.identifier) === undefined;
}

export function menuTriggerOf(entry: ProjectedNode, index: readonly ProjectedNode[]): ProjectedNode | undefined {
  if (entry.kind !== 'pop-up-button') return undefined;
  return index.find(({ parent, raw }) =>
    parent === entry && isMenuTrigger(raw, parent) && !raw.invisible && raw.rect.width > 0 && raw.rect.height > 0);
}

function foldedPlaceholder(
  source: RawNode,
  kids: readonly number[],
  raw: readonly RawNode[],
  children: ReadonlyMap<number, readonly number[]>,
): { label: string; placeholder: string; child: number } | undefined {
  if (kids.length !== 1) return undefined;
  const child = kids[0] as number;
  const text = raw[child] as RawNode;
  if (children.has(child)) return undefined;
  const placeholder = nonEmpty(text.label);
  const label = source.label;
  if (kindOf(text) !== 'static-text' || placeholder === undefined || label === undefined) return undefined;
  if (!label.endsWith(`, ${placeholder}`) || label.length === placeholder.length + 2) return undefined;
  return { label: label.slice(0, -(placeholder.length + 2)), placeholder, child };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

function nodeAttributes(
  source: RawNode,
  android: boolean,
  projected: { readonly identifier: string | undefined; readonly placeholder: string | undefined },
): Record<string, string> | undefined {
  const contentDescription = android ? nonEmpty(source.contentDescription) : undefined;
  const ownText = source.hintShowing ? undefined : nonEmpty(source.label);
  const label = android ? (contentDescription ?? ownText) : nonEmpty(source.label);
  const type = nonEmpty(source.role);
  const attributes: Record<string, string> = {};
  if (label !== undefined) attributes.label = label;
  if (projected.identifier !== undefined) attributes['resource-id'] = projected.identifier;
  if (type !== undefined) attributes.class = type;
  if (contentDescription !== undefined) attributes['content-desc'] = contentDescription;
  if (projected.placeholder !== undefined) attributes.placeholder = projected.placeholder;
  return Object.keys(attributes).length === 0 ? undefined : attributes;
}

function editableRole(role: string | undefined, editable: boolean | undefined): string | undefined {
  if (editable !== true) return role;
  return role !== undefined && TEXT_INPUT_ROLES.has(role) ? role : 'textbox';
}

function readOnlyState(role: string | undefined, editable: boolean | undefined, android: boolean): boolean | undefined {
  if (!android || editable === undefined) return undefined;
  if (role === 'combobox') return editable ? false : undefined;
  if (role !== 'textbox' && role !== 'searchbox') return undefined;
  return !editable;
}

function checkedOf(role: string | undefined, value: string | undefined): boolean | undefined {
  if (role === undefined || !CHECKABLE_ROLES.has(role) || value === undefined) return undefined;
  const lowered = value.trim().toLowerCase();
  if (CHECKED_VALUES.has(lowered)) return true;
  if (UNCHECKED_VALUES.has(lowered)) return false;
  return undefined;
}

function parentPositions(raw: readonly RawNode[]): (number | undefined)[] {
  const open: number[] = [];
  return raw.map(({ depth }, position) => {
    while (open.length > 0 && (raw[open.at(-1) as number] as RawNode).depth >= depth) open.pop();
    const parent = open.at(-1);
    open.push(position);
    return parent;
  });
}

const SYSTEM_UI_PACKAGE = 'com.android.systemui';
const SYSTEM_BAR_MAX_SHARE = 0.25;
const SYSTEM_BAR_MIN_WIDTH_SHARE = 0.9;
const STATUS_ICON_BAND_SHARE = 0.08;
const STATUS_ICON_MAX_WIDTH_SHARE = 0.5;
const STATUS_ICON_KINDS: ReadonlySet<string> = new Set(['text-view', 'image-view', 'frame-layout', 'linear-layout', 'view', 'view-group']);

function isSystemBar(node: RawNode, screen: ViewportSize, displayOnly: () => boolean): boolean {
  const rect = rectOf(node);
  if (node.bundleId !== SYSTEM_UI_PACKAGE || rect === undefined) return false;
  const { y, width, height } = rect;
  const band = screen.height * STATUS_ICON_BAND_SHARE;
  const inEdgeBand = y + height <= band || y >= screen.height - band;
  if (inEdgeBand && width < screen.width * STATUS_ICON_MAX_WIDTH_SHARE && displayOnly()) return true;
  if (height >= screen.height * SYSTEM_BAR_MAX_SHARE || width < screen.width * SYSTEM_BAR_MIN_WIDTH_SHARE) return false;
  return y <= 0 || y + height >= screen.height - 1e-6;
}

function isBehind(keyboard: Rect | undefined, rect: Rect | undefined, screen: ViewportSize, android: boolean): boolean {
  if (keyboard === undefined || rect === undefined) return false;
  if (android) return contains(keyboard, centreOf(rect));
  const start = { x: Math.max(rect.x, 0), y: Math.max(rect.y, 0) };
  const end = { x: Math.min(rect.x + rect.width, screen.width), y: Math.min(rect.y + rect.height, screen.height) };
  return start.x < end.x && start.y < end.y && contains(keyboard, start) && contains(keyboard, end);
}

type MutableNode = { -readonly [Key in keyof SemanticNode]: SemanticNode[Key] };
type NodeStates = NonNullable<SemanticNode['states']>;
type MutableStates = { -readonly [Key in keyof NodeStates]: NodeStates[Key] };

export function projectSnapshot(
  raw: readonly RawNode[],
  options: {
    readonly mintId: () => string;
    readonly viewport: ViewportSize;
    readonly keyboard?: Rect | undefined;
    readonly app?: string | undefined;
    readonly appName?: string | undefined;
  },
): ProjectedSnapshot {
  const { viewport } = options;
  const parents = parentPositions(raw);
  const echoes = echoedLinks(raw, parents);
  const echoedTexts = new Set(echoes.values());
  const children = new Map<number, number[]>();
  const roots: number[] = [];
  parents.forEach((parent, position) => {
    if (parent === undefined) {
      roots.push(position);
      return;
    }
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [position]);
    else siblings.push(position);
  });

  const index: ProjectedNode[] = [];
  const placed = new Map<number, ProjectedNode>();
  const contentNames = (position: number): string[] =>
    (children.get(position) ?? []).flatMap((child) => {
      const { raw: { invisible }, node } = placed.get(child) as ProjectedNode;
      if (invisible || NAMES_NO_OWNER.has(node.role)) return [];
      return node.name === undefined ? contentNames(child) : [node.name];
    });
  const contentOf = (position: number): string[] =>
    (children.get(position) ?? []).flatMap((child) => {
      const part = raw[child] as RawNode;
      if (part.invisible) return [];
      const text = part.secure || part.editable === true ? undefined : rawName(part);
      return [...(text === undefined ? [] : [text]), ...contentOf(child)];
    });
  const build = (position: number, parent: ProjectedNode | undefined, parentOnKeyboard: boolean): SemanticNode => {
    const source = raw[position] as RawNode;
    const id = options.mintId();
    const kind = kindOf(source);
    const onKeyboard = parentOnKeyboard || source.onKeyboard;
    const rect = rectOf(source);
    const android = isAndroidClass(source.role);
    const spelled = android || kind !== 'other' ? undefined : reactNativeValue(source);
    const nativeRole = isMenuTrigger(source, parent) ? 'group' : roleOf(kind, android, source.subrole, containerKind(parent));
    const role = editableRole(describedRole(source, echoedTexts.has(position)) ?? nativeRole, source.editable);
    const editable = source.editable === true || (role !== undefined && TEXT_INPUT_ROLES.has(role));
    const fieldValue = spelled === undefined ? source.value : spelled.value;
    const value = source.hintShowing ? '' : fieldValue;
    const secure = kind === SECURE_KIND || source.secure;
    const checked = source.checked === 'mixed' ? undefined : source.checked ?? checkedOf(role, value);
    const identifier = nonEmpty(source.identifier);
    const kids = children.get(position) ?? [];
    const blank = editable && !secure && (value === undefined || value === '') && nonEmpty(source.placeholder) === undefined;
    const folded = !android && blank ? foldedPlaceholder(source, kids, raw, children) : undefined;
    const label = folded === undefined ? nonEmpty(source.label) : folded.label;
    const placeholder = folded?.placeholder ?? nonEmpty(source.placeholder);
    const attributes = nodeAttributes(source, android, { identifier, placeholder });
    const ownName = nonEmpty(source.contentDescription) ?? label;
    const namedByContent = android && ownName === undefined && NAMED_BY_CONTENT.has(role);
    const projected: { node: SemanticNode | undefined; behindKeyboard: boolean } = { node: undefined, behindKeyboard: false };
    const entry: ProjectedNode = {
      id,
      kind,
      app: source.bundleId ?? options.app,
      raw: source,
      appName: source.bundleId === undefined && !onKeyboard ? options.appName : undefined,
      parent,
      onKeyboard,
      content: namedByContent ? contentOf(position) : undefined,
      get node(): SemanticNode {
        return projected.node as SemanticNode;
      },
      get behindKeyboard(): boolean {
        return projected.behindKeyboard;
      },
    };
    index.push(entry);
    placed.set(position, entry);
    const childNodes = kids.filter((child) => child !== folded?.child).map((child) => build(child, entry, onKeyboard));
    const name = namedByContent ? nonEmpty(contentNames(position).join(', ')) : ownName;
    projected.behindKeyboard = !onKeyboard && !source.focused && isBehind(options.keyboard, rect, viewport, android) && childNodes.every((child) => child.states?.hidden === true);
    const echoedText = echoes.get(position);
    const disabled = !source.enabled || (echoedText !== undefined && !(raw[echoedText] as RawNode).enabled);
    const states: MutableStates = {};
    if (disabled) states.disabled = true;
    if (source.selected) states.selected = true;
    if (source.focused) states.focused = true;
    if (source.invisible || projected.behindKeyboard) states.hidden = true;
    if (secure) states.secure = true;
    if (checked !== undefined) states.checked = checked;
    const expanded = source.expanded ?? spelled?.expanded;
    if (expanded !== undefined) states.expanded = expanded;
    const readonly = readOnlyState(role, source.editable, android);
    if (readonly !== undefined) states.readonly = readonly;
    const node: MutableNode = { ref: { id, revision: '' } };
    if (role !== undefined) node.role = role;
    if (name !== undefined) node.name = name;
    if (label !== undefined) node.text = label;
    const echoesLabel = android && !editable && value === source.label;
    if (!secure && value !== undefined && value !== '' && !echoesLabel) node.value = value;
    if (secure) node.inputPurpose = 'password';
    if (Object.keys(states).length > 0) node.states = states;
    if (attributes !== undefined) node.attributes = attributes;
    if (identifier !== undefined) node.testId = identifier;
    if (rect !== undefined) node.rect = { ...rect };
    if (identifier !== undefined) node.selector = `id=${quoteTerm(identifier)}`;
    if (childNodes.length > 0) node.children = childNodes;
    projected.node = node;
    return node;
  };
  const displayOnly = (position: number): boolean => {
    const node = raw[position] as RawNode;
    if (node.editable === true || !STATUS_ICON_KINDS.has(kindOf(node))) return false;
    return (children.get(position) ?? []).every(displayOnly);
  };
  const rootNodes = roots
    .filter((position) => !isSystemBar(raw[position] as RawNode, viewport, () => displayOnly(position)))
    .map((position) => build(position, undefined, false));
  return { roots: rootNodes, index, viewport };
}

function quoteTerm(value: string): string {
  return /[\s"'|\\]/.test(value) ? JSON.stringify(value) : value;
}

export const ROOT_ID = 'root';

export function screenRoot(roots: readonly SemanticNode[], viewport: ViewportSize): SemanticNode {
  return {
    ref: { id: ROOT_ID, revision: '' },
    role: 'screen',
    rect: { x: 0, y: 0, width: viewport.width, height: viewport.height },
    ...(roots.length === 0 ? {} : { children: roots }),
  };
}

export function screenTitle({ index }: Pick<ProjectedSnapshot, 'index'>): string | undefined {
  const textOf = (value: string | undefined): string | undefined => (value === undefined || value.trim() === '' ? undefined : value);
  const bar =
    index.find((entry) => entry.kind === 'navigation-bar') ??
    index.find((entry) => ANDROID_TITLE_IDS.some((suffix) => entry.raw.identifier?.endsWith(suffix) === true));
  if (bar === undefined) return undefined;
  if (bar.kind === 'navigation-bar') {
    const identifier = textOf(bar.raw.identifier);
    const shown =
      identifier !== undefined &&
      index.some((entry) => (entry.node.role === 'text' || entry.node.role === 'heading') && entry.raw.label === identifier && isWithin(entry, bar));
    return shown ? identifier : undefined;
  }
  const label = textOf(bar.raw.label);
  if (label !== undefined) return label;
  const text = index.find((entry) => (entry.node.role === 'text' || entry.node.role === 'heading') && textOf(entry.raw.label) !== undefined && isWithin(entry, bar));
  return text?.raw.label;
}

export function isWithin(entry: ProjectedNode, ancestor: ProjectedNode): boolean {
  for (let current = entry.parent; current !== undefined; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

interface Scroller extends ScrollBox {
  readonly entry: ProjectedNode;
  readonly hittable: boolean;
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function scrollBoxOf(found: ProjectedNode, viewportSize: number, keyboard: Rect | undefined, beside?: Point): Scroller | undefined {
  const axis = beside === undefined ? 'y' : 'x';
  const size = beside === undefined ? 'height' : 'width';
  const { rect } = found.raw;
  const start = rect[axis];
  const end = start + rect[size];
  const reachable = !found.raw.enabled || found.raw.hittable;
  const onScreen = !found.raw.invisible && start >= 0 && end <= viewportSize;
  const clearOfKeys = keyboard === undefined || !overlaps(rect, keyboard);
  const fullyShown = reachable && onScreen && clearOfKeys;
  let fallback: Scroller | undefined;
  for (let current = found.parent; current !== undefined; current = current.parent) {
    if (beside === undefined ? current.kind === HORIZONTAL_SCROLL_KIND : !scrollsSideways(current)) continue;
    const box = scrollBox(current);
    if (box === undefined) continue;
    if (beside !== undefined && (beside.y < box.y || beside.y > box.y + box.height)) continue;
    const hangsOutside = start < box[axis] || end > box[axis] + box[size];
    if (current.raw.overflows && hangsOutside) {
      if (!fullyShown) fallback ??= box;
      continue;
    }
    if (beside === undefined || fallback !== undefined || !contains(box, beside)) return box;
  }
  return fallback;
}

export function scrollerBeside(point: Point, found: ProjectedNode, viewportWidth: number, keyboard: Rect | undefined): ProjectedNode | undefined {
  return scrollBoxOf(found, viewportWidth, keyboard, point)?.entry;
}

export function isScrolledAway(point: Point, { parent }: ProjectedNode): boolean {
  for (let current = parent; current !== undefined; current = current.parent) {
    const box = scrollBox(current);
    if (box !== undefined && !contains(box, point)) return true;
  }
  return false;
}

const HORIZONTAL_SCROLL_KIND = 'horizontal-scroll-view';

const SCROLL_KINDS: ReadonlySet<string> = new Set([
  'scroll-view',
  'horizontal-scroll-view',
  'nested-scroll-view',
  'table',
  'collection-view',
  'recycler-view',
  'list-view',
  'abs-list-view',
  'grid-view',
]);

const VERTICAL_SCROLL_KINDS: ReadonlySet<string> = new Set(['nested-scroll-view', 'table', 'list-view', 'abs-list-view', 'grid-view']);

function scrollsSideways({ kind, raw }: ProjectedNode): boolean {
  if (kind === HORIZONTAL_SCROLL_KIND) return true;
  if (VERTICAL_SCROLL_KINDS.has(kind)) return false;
  return !isAndroidClass(raw.role) || (kind !== 'scroll-view' && !raw.hiddenAbove && !raw.hiddenBelow);
}

function scrollBox(entry: ProjectedNode): Scroller | undefined {
  const rect = entry.node.rect;
  const scrolls = SCROLL_KINDS.has(entry.kind) || entry.raw.scrollable;
  if (!scrolls || entry.node.states?.hidden === true) return undefined;
  if (rect === undefined || rect.width <= 0 || rect.height <= 0) return undefined;
  return { ...rect, hiddenAbove: entry.raw.hiddenAbove, hiddenBelow: entry.raw.hiddenBelow, entry, hittable: entry.raw.hittable };
}

export function scrollBoxAt(index: readonly ProjectedNode[], point: Point, direction: ScrollDirection): Scroller | undefined {
  const vertical = direction === 'up' || direction === 'down';
  let found: Scroller | undefined;
  for (const entry of index) {
    const box = vertical && entry.kind === HORIZONTAL_SCROLL_KIND ? undefined : scrollBox(entry);
    if (box !== undefined && contains(box, point) && (found === undefined || box.width * box.height <= found.width * found.height)) found = box;
  }
  return found;
}

const BAR_KINDS: ReadonlySet<string> = new Set(['navigation-bar', 'toolbar', 'tab-bar']);
const TOUCH_THROUGH_KINDS: ReadonlySet<string> = new Set(['static-text', 'image']);
const DRAG_CLEARANCE = 8;

function takesTouches({ kind, raw }: ProjectedNode): boolean {
  return BAR_KINDS.has(kind) || (raw.touchable ?? !TOUCH_THROUGH_KINDS.has(kind));
}

export function startClear(drag: Drag, region: Rect, scroller: ProjectedNode, index: readonly ProjectedNode[]): Drag[] {
  const start = index.indexOf(scroller);
  if (drag.dy === 0 || start < 0) return [drag];
  let end = start + 1;
  while (end < index.length && isWithin(index[end] as ProjectedNode, scroller)) end += 1;
  const isPart = ({ raw }: ProjectedNode): boolean => raw.rect.height < region.height / 2;
  const inFront = index.filter((entry, at) =>
    isPart(entry) && entry.raw.hittable && takesTouches(entry) && (at >= end || (BAR_KINDS.has(entry.kind) && !isWithin(entry, scroller))));
  const nested = index.slice(start + 1, end).filter((entry) => isPart(entry) && entry.kind !== HORIZONTAL_SCROLL_KIND && scrollBox(entry) !== undefined);
  let { y } = drag;
  for (;;) {
    const passed = y === drag.y ? inFront : [...inFront, ...nested];
    const cover = passed.find(({ raw }) => contains(raw.rect, { x: drag.x, y }))?.raw.rect;
    if (cover === undefined) break;
    y = drag.dy > 0 ? cover.y + cover.height + DRAG_CLEARANCE : cover.y - DRAG_CLEARANCE;
  }
  if (y === drag.y) return [drag];
  const room = drag.dy > 0 ? region.y + region.height - DRAG_CLEARANCE - y : y - region.y - DRAG_CLEARANCE;
  const moved = { ...drag, y };
  if (room >= Math.abs(drag.dy)) return [moved];
  const half = { ...moved, dy: drag.dy / 2 };
  return room >= Math.abs(half.dy) ? [half, half] : [drag];
}
