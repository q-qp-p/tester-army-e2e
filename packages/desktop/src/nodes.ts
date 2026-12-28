import type { SemanticNode, ViewportSize } from '@e2e-dev/core/engine';

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface RawNode {
  readonly ref_id?: string;
  readonly role: string;
  readonly name?: string;
  readonly value?: string;
  readonly description?: string;
  readonly hint?: string;
  readonly level?: number;
  readonly placeholder?: string;
  readonly native_id?: { readonly kind: string; readonly value: string };
  readonly states?: readonly string[];
  readonly available_actions?: readonly string[];
  readonly scroll_axes?: readonly string[];
  readonly bounds?: Rect;
  readonly subtree_truncated?: boolean;
  readonly children_count?: number;
  readonly elided?: number;
  readonly children?: readonly RawNode[];
}

export interface RawSnapshot {
  readonly app?: string;
  readonly snapshot_id: string;
  readonly complete?: boolean;
  readonly timed_out?: boolean;
  readonly root_unread?: boolean;
  readonly truncated?: boolean;
  readonly tree: RawNode;
  readonly window?: { readonly id: string; readonly title?: string };
}

const MAX_LABEL_CHARS = 1_000;

export const ROOT_ID = 'root';

export interface NodeBinding {
  readonly id: string;
  readonly ref?: string;
  readonly role?: string;
  readonly name?: string;
  readonly states: SemanticNode['states'];
  readonly actions: readonly string[];
  readonly windowId?: string;
  readonly rect?: Rect;
  readonly stable: boolean;
  readonly likeness: string;
  readonly testId?: string;
  readonly interactive: boolean;
  readonly offscreenItems: boolean;
  readonly scrolledOut?: true;
}

export interface ProjectedScreen {
  readonly root: SemanticNode;
  readonly bindings: ReadonlyMap<string, NodeBinding>;
  readonly window: Rect;
  readonly viewport: ViewportSize;
  readonly truncated: boolean;
  readonly elided: boolean;
  readonly cutShort: boolean;
  readonly timedOut: boolean;
  readonly rootUnread: boolean;
  readonly windowId?: string;
  readonly sheet?: string;
  readonly title?: string;
  readonly scrollTargets?: { readonly vertical?: string; readonly horizontal?: string };
  readonly focusedDisabled?: { readonly role?: string };
}

const ROLE_MAP: Readonly<Record<string, string>> = {
  alert: 'alert',
  alertdialog: 'alertdialog',
  application: 'application',
  article: 'article',
  banner: 'banner',
  button: 'button',
  cell: 'cell',
  checkbox: 'checkbox',
  column: 'columnheader',
  combobox: 'combobox',
  complementary: 'complementary',
  contentinfo: 'contentinfo',
  definition: 'definition',
  dialog: 'dialog',
  disclosure: 'button',
  document: 'document',
  form: 'form',
  grid: 'grid',
  group: 'group',
  heading: 'heading',
  image: 'image',
  incrementor: 'spinbutton',
  link: 'link',
  list: 'list',
  listbox: 'listbox',
  log: 'log',
  main: 'main',
  marquee: 'marquee',
  math: 'math',
  menu: 'menu',
  menubar: 'menubar',
  menubutton: 'button',
  menuitem: 'menuitem',
  navigation: 'navigation',
  note: 'note',
  option: 'option',
  outline: 'tree',
  paragraph: 'paragraph',
  popover: 'dialog',
  progressbar: 'progressbar',
  radiobutton: 'radio',
  radiogroup: 'radiogroup',
  region: 'region',
  row: 'row',
  scrollbar: 'scrollbar',
  search: 'search',
  separator: 'separator',
  sheet: 'dialog',
  slider: 'slider',
  statictext: 'text',
  status: 'status',
  switch: 'switch',
  tab: 'tab',
  tablist: 'tablist',
  tabpanel: 'tabpanel',
  table: 'table',
  term: 'term',
  textfield: 'textbox',
  timer: 'timer',
  toolbar: 'toolbar',
  tooltip: 'tooltip',
  treeitem: 'treeitem',
  webarea: 'document',
  window: 'window',
};

const CHECKABLE_ROLES = new Set(['checkbox', 'switch', 'radiobutton']);

const INPUT_ROLES = new Set(['textfield', 'combobox', 'slider', 'incrementor', 'datefield', 'timefield', 'colorwell']);

const TEXT_ROLES = new Set(['statictext', 'heading']);

const CONTENT_ROLES = new Set(['row', 'cell', 'treeitem', 'option', 'listitem']);

const DISPLAY_CONTAINER_ROLES = new Set(['group', 'row', 'cell', 'treeitem', 'option', 'listitem', 'layoutitem']);

const MAX_DISPLAY_LEAVES = 8;

const LAYOUT_PANE_ROLES = new Set(['scrollarea', 'splitgroup', 'tabpanel', 'region', 'main', 'navigation', 'complementary']);

const COLLECTION_ROLES = new Set(['outline', 'table', 'list', 'listbox', 'grid', 'browser', 'tablist', 'menubar', 'toolbar', 'menu']);

const NON_INTERACTIVE_LEAF_ROLES = new Set([
  'unknown',
  'scrollbar',
  'separator',
  'splitter',
  'progressbar',
  'levelindicator',
  'relevanceindicator',
  'matte',
  'layoutitem',
  'paragraph',
  'tooltip',
  'helptag',
]);

const ACTION_ROLES = new Set(['button', 'link', 'menuitem', 'menubutton']);

const PASSIVE_ACTIONS = new Set(['Scroll', 'ScrollTo']);

const MAX_LANDMARK_NODES = 64;
const MAX_LANDMARK_DEPTH = 4;

const MAX_CONTENT_SIG_NODES = 32;
const MAX_CONTENT_SIG_DEPTH = 4;

const STATE_NAMES = ['focused', 'disabled', 'secure', 'expanded', 'selected', 'hidden', 'pressed'] as const;

function label(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}

function shownText(node: RawNode): string | undefined {
  return label(node.value ?? node.name);
}

function collapsed(node: RawNode): boolean {
  return node.bounds !== undefined && (node.bounds.width <= 0 || node.bounds.height <= 0) && (node.children ?? []).length === 0 && (node.children_count ?? 0) === 0 && (node.elided ?? 0) === 0;
}

function concealed(node: RawNode): boolean {
  return node.states?.includes('offscreen') === true || node.states?.includes('hidden') === true || collapsed(node);
}

function contentText(node: RawNode, hidden: boolean): string | undefined {
  const texts: string[] = [];
  const collect = (parent: RawNode): void => {
    for (const child of parent.children ?? []) {
      if (!hidden && concealed(child)) continue;
      const shown = TEXT_ROLES.has(child.role) ? shownText(child) : undefined;
      if (shown === undefined) collect(child);
      else texts.push(shown.trim());
    }
  };
  collect(node);
  return label(texts.join(' '));
}

function transparent(raw: RawNode): boolean {
  if (raw.ref_id !== undefined || raw.native_id !== undefined || raw.states?.includes('secure') === true) return false;
  if (label(raw.name) !== undefined || label(raw.value) !== undefined) return false;
  return raw.role === 'group' || raw.role === 'unknown' || raw.role === 'layoutitem' || raw.role === 'matte' || raw.role === 'splitter';
}

function identityOf(node: RawNode, named = false): string {
  const name = node.name ?? (TEXT_ROLES.has(node.role) ? node.value : undefined) ?? '';
  const id = node.native_id?.value;
  if (id === undefined) return JSON.stringify(['name', node.role, name]);
  return JSON.stringify(named ? ['id+name', node.role, id, name] : ['id', node.role, id]);
}

function isUnnamed(node: RawNode): boolean {
  return node.native_id === undefined && label(node.name) === undefined;
}

function displayLabel(node: RawNode): string | undefined {
  if (!DISPLAY_CONTAINER_ROLES.has(node.role) || childrenCut(node)) return undefined;
  const parts: string[] = [];
  let leaves = 0;
  let totalChars = 0;
  let valid = true;
  const pushPart = (kind: 'text' | 'image', value: string): void => {
    const token = JSON.stringify([kind, value]);
    totalChars += token.length;
    if (totalChars > MAX_LABEL_CHARS) {
      valid = false;
      return;
    }
    parts.push(token);
  };
  const walk = (parent: RawNode): void => {
    for (const child of parent.children ?? []) {
      if (!valid) return;
      if (child.states?.includes('unread') === true || childrenCut(child)) {
        valid = false;
        return;
      }
      if (transparent(child)) {
        walk(child);
        continue;
      }
      if (TEXT_ROLES.has(child.role)) {
        const shown = shownText(child);
        if (shown !== undefined) {
          leaves += 1;
          if (leaves > MAX_DISPLAY_LEAVES) {
            valid = false;
            return;
          }
          pushPart('text', shown);
        }
        if ((child.children?.length ?? 0) > 0) walk(child);
        continue;
      }
      if (child.role === 'image' && (child.children?.length ?? 0) === 0) {
        leaves += 1;
        if (leaves > MAX_DISPLAY_LEAVES) {
          valid = false;
          return;
        }
        const imageName = label(child.name);
        if (imageName !== undefined) pushPart('image', imageName);
        continue;
      }
      valid = false;
      return;
    }
  };
  walk(node);
  if (!valid || parts.length === 0) return undefined;
  return JSON.stringify(parts);
}

function isNonInteractiveLeaf(node: RawNode, interactive: boolean): boolean {
  if (!NON_INTERACTIVE_LEAF_ROLES.has(node.role)) return false;
  if (interactive && DISPLAY_CONTAINER_ROLES.has(node.role)) return false;
  if ((node.children?.length ?? 0) > 0 || childrenCut(node)) return false;
  const actions = node.available_actions;
  return actions === undefined || actions.every((action) => PASSIVE_ACTIONS.has(action));
}

function landmarkSignature(node: RawNode): {
  readonly key: string;
  readonly headings: readonly string[];
  readonly hasContent: boolean;
  readonly hasInput: boolean;
  readonly hasAction: boolean;
  readonly capped: boolean;
} | undefined {
  if ((node.children?.length ?? 0) === 0 || childrenCut(node)) return undefined;
  const tokens: string[] = [];
  const seenTokens = new Set<string>();
  const headings: string[] = [];
  const seenHeadings = new Set<string>();
  let visited = 0;
  let valid = true;
  let hasContent = false;
  let hasInput = false;
  let hasAction = false;
  let capped = false;
  const addToken = (token: string): void => {
    if (seenTokens.has(token)) return;
    seenTokens.add(token);
    tokens.push(token);
  };
  const walk = (parent: RawNode, depth: number): void => {
    if (!valid) return;
    if (depth > MAX_LANDMARK_DEPTH) {
      capped = true;
      return;
    }
    for (const child of parent.children ?? []) {
      if (!valid) return;
      if (visited >= MAX_LANDMARK_NODES) {
        capped = true;
        return;
      }
      visited += 1;
      if (child.states?.includes('unread') === true) {
        valid = false;
        return;
      }
      if (COLLECTION_ROLES.has(child.role)) {
        hasContent = true;
        addToken(JSON.stringify([child.role, child.native_id?.value ?? '', label(child.name) ?? '']));
        continue;
      }
      if (childrenCut(child)) {
        valid = false;
        return;
      }
      if (transparent(child)) {
        walk(child, depth);
        continue;
      }
      if (child.role === 'heading') {
        const headingText = shownText(child) ?? '';
        const token = JSON.stringify(['heading', headingText]);
        addToken(token);
        if (headingText !== '' && !seenHeadings.has(token)) {
          seenHeadings.add(token);
          headings.push(token);
        }
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      if (child.role === 'statictext') {
        if (shownText(child) !== undefined) hasContent = true;
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      if (child.role === 'image') {
        if (label(child.name) !== undefined) hasContent = true;
        continue;
      }
      if (isUnnamed(child) && DISPLAY_CONTAINER_ROLES.has(child.role) && displayLabel(child) !== undefined) {
        hasContent = true;
        addToken(JSON.stringify([child.role, '', '']));
        continue;
      }
      if (INPUT_ROLES.has(child.role) || child.role === 'search') {
        hasInput = true;
        addToken(JSON.stringify([child.role, child.native_id?.value ?? '', label(child.name) ?? '']));
        continue;
      }
      if (ACTION_ROLES.has(child.role)) hasAction = true;
      const childName = label(child.name);
      const childId = child.native_id?.value;
      if (childId !== undefined || childName !== undefined) {
        addToken(JSON.stringify([child.role, childId ?? '', childName ?? '']));
      } else if ((child.children?.length ?? 0) > 0) {
        addToken(JSON.stringify([child.role, '', '']));
      }
      if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
    }
  };
  walk(node, 0);
  if (!valid) return undefined;
  return { key: JSON.stringify(tokens), headings, hasContent, hasInput, hasAction, capped };
}

function contentSignature(node: RawNode): string | undefined {
  if ((node.children?.length ?? 0) === 0 || childrenCut(node)) return undefined;
  const parts: string[] = [];
  let visited = 0;
  let valid = true;
  let hasTextOrImage = false;
  let totalChars = 0;
  const pushPart = (part: string): void => {
    totalChars += part.length;
    if (totalChars > MAX_LABEL_CHARS) {
      valid = false;
      return;
    }
    parts.push(part);
  };
  const walk = (parent: RawNode, depth: number): void => {
    if (!valid || depth > MAX_CONTENT_SIG_DEPTH) {
      valid = false;
      return;
    }
    for (const child of parent.children ?? []) {
      if (!valid) return;
      visited += 1;
      if (visited > MAX_CONTENT_SIG_NODES || child.states?.includes('unread') === true || childrenCut(child)) {
        valid = false;
        return;
      }
      if (transparent(child)) {
        walk(child, depth);
        continue;
      }
      if (TEXT_ROLES.has(child.role)) {
        const shown = shownText(child);
        if (shown !== undefined) {
          hasTextOrImage = true;
          pushPart(JSON.stringify([child.role, shown]));
        }
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      if (child.role === 'image') {
        const imageName = label(child.name);
        if (imageName !== undefined) {
          hasTextOrImage = true;
          pushPart(JSON.stringify(['image', imageName]));
        }
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      pushPart(JSON.stringify([child.role, child.native_id?.value ?? '', label(child.name) ?? '']));
      if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
    }
  };
  walk(node, 0);
  if (!valid || !hasTextOrImage || parts.length === 0) return undefined;
  return JSON.stringify(parts);
}

export interface ProjectOptions {
  readonly minimized?: boolean;
  readonly interactive?: boolean;
  readonly offscreenItems?: boolean;
  readonly origin?: Rect;
  readonly onLookAlike?: (identity: string, nthGroup?: string) => void;
  readonly onCompleteParent?: (prior: string, disambiguated: boolean) => void;
  readonly onPriorSeen?: (identity: string) => void;
  readonly priorIdOf?: (identity: string) => string | undefined;
}

type HiddenAbove = false | 'scrolled' | 'other';

function controlState(node: RawNode, id: string, minimized: boolean, hiddenAbove: HiddenAbove) {
  const rawStates = new Set(node.states ?? []);
  const secure = rawStates.has('secure');
  const states: Record<string, boolean> = {};
  for (const state of STATE_NAMES) if (rawStates.has(state)) states[state] = true;
  if (rawStates.has('offscreen') || minimized || hiddenAbove !== false) states.hidden = true;
  const drawsNothing = id !== ROOT_ID && collapsed(node);
  if (drawsNothing) states.hidden = true;
  const scrolledOut = (rawStates.has('offscreen') || hiddenAbove === 'scrolled') && !minimized && hiddenAbove !== 'other' && !drawsNothing;
  if (CHECKABLE_ROLES.has(node.role) && !rawStates.has('indeterminate')) states.checked = rawStates.has('checked') || node.value === '1';
  else if (rawStates.has('checked')) states.checked = true;
  if (rawStates.has('collapsed')) states.expanded = false;
  if (node.role === 'combobox' || node.role === 'disclosure' || node.role === 'menubutton' || node.role === 'treeitem') {
    if (node.available_actions?.includes('Expand') === true || node.available_actions?.includes('Collapse') === true) states.expanded = rawStates.has('expanded');
  }
  const settable = node.available_actions?.includes('SetValue') === true;
  if (node.role === 'textfield' && (settable || rawStates.has('readonly'))) states.readonly = !settable;
  else if (node.role === 'combobox' && settable) states.readonly = false;
  return { secure, states, scrolledOut };
}

function controlText(node: RawNode, name: string | undefined, hidden: boolean): string | undefined {
  if (TEXT_ROLES.has(node.role)) return shownText(node);
  if (INPUT_ROLES.has(node.role)) return undefined;
  if (CONTENT_ROLES.has(node.role)) return contentText(node, hidden) ?? name;
  return name;
}

function controlValue(node: RawNode, secure: boolean): string | undefined {
  if (secure || TEXT_ROLES.has(node.role) || CHECKABLE_ROLES.has(node.role)) return undefined;
  return node.role === 'textfield' ? (node.value ?? '') : node.value;
}

function nodeAttributes(node: RawNode, name: string | undefined, secure: boolean): Record<string, string> {
  const attributes: Record<string, string> = {};
  if (name !== undefined && !secure && !TEXT_ROLES.has(node.role) && name.length <= MAX_LABEL_CHARS) attributes.label = name;
  if (node.native_id !== undefined) attributes.identifier = node.native_id.value;
  const placeholder = label(node.placeholder);
  if (placeholder !== undefined) attributes.placeholder = placeholder;
  const hint = label(node.hint);
  if (hint !== undefined) attributes.hint = hint;
  const description = label(node.description);
  if (description !== undefined) attributes.description = description;
  if (node.native_id !== undefined) attributes['native-id-kind'] = node.native_id.kind;
  return attributes;
}

function wrapperVisibility(child: RawNode, inherited: HiddenAbove): HiddenAbove {
  if (inherited === 'other' || child.states?.includes('hidden') === true) return 'other';
  if (inherited === 'scrolled' || child.states?.includes('offscreen') === true) return 'scrolled';
  return false;
}

type LandmarkInfo = NonNullable<ReturnType<typeof landmarkSignature>>;

interface SiblingSignatures {
  readonly namedUnread: ReadonlySet<string>;
  readonly contentLabels: ReadonlyMap<RawNode, string>;
  readonly contentCounts: ReadonlyMap<string, number>;
  readonly textKeys: ReadonlyMap<RawNode, string>;
  readonly textCounts: ReadonlyMap<string, number>;
  readonly landmarks: ReadonlyMap<RawNode, LandmarkInfo>;
  readonly landmarkCounts: ReadonlyMap<string, number>;
  readonly headingCounts: ReadonlyMap<string, number>;
  readonly contentSigs: ReadonlyMap<RawNode, string>;
  readonly contentSigCounts: ReadonlyMap<string, number>;
}

interface ChildKeyContext {
  readonly plainKey: string;
  readonly namedKey: string;
  readonly plainCount: number;
  readonly namedCount: number;
  readonly namedIndex: number;
  readonly contentKey: string | undefined;
  readonly textKey: string | undefined;
  readonly landmarkKey: string | undefined;
  readonly contentSigKey: string | undefined;
}

function isUnread(child: RawNode): boolean {
  return child.states?.includes('unread') === true;
}

function indexLookAlikeSiblings(kept: readonly RawNode[], named: ReadonlyMap<string, number>): SiblingSignatures {
  const namedUnread = new Set<string>();
  const contentLabels = new Map<RawNode, string>();
  const contentCounts = new Map<string, number>();
  const textKeys = new Map<RawNode, string>();
  const textCounts = new Map<string, number>();
  const landmarks = new Map<RawNode, LandmarkInfo>();
  const landmarkCounts = new Map<string, number>();
  const headingCounts = new Map<string, number>();
  const contentSigs = new Map<RawNode, string>();
  const contentSigCounts = new Map<string, number>();
  for (const child of kept) {
    const namedKey = identityOf(child, true);
    const namedCount = named.get(namedKey) ?? 0;
    if (isUnread(child)) {
      if (namedCount > 1) namedUnread.add(namedKey);
      continue;
    }
    if (namedCount <= 1) {
      if (isUnnamed(child) && DISPLAY_CONTAINER_ROLES.has(child.role)) {
        const display = displayLabel(child);
        if (display !== undefined) {
          contentLabels.set(child, display);
          const contentKey = JSON.stringify(['content', namedKey, display]);
          contentCounts.set(contentKey, (contentCounts.get(contentKey) ?? 0) + 1);
        }
      }
      continue;
    }
    if (TEXT_ROLES.has(child.role) && (child.children?.length ?? 0) === 0 && !childrenCut(child)) {
      const shown = shownText(child);
      if (shown !== undefined && shown.length <= MAX_LABEL_CHARS) {
        const textKey = JSON.stringify(['text', namedKey, shown]);
        textKeys.set(child, textKey);
        textCounts.set(textKey, (textCounts.get(textKey) ?? 0) + 1);
      }
      continue;
    }
    const display = displayLabel(child);
    if (display !== undefined) {
      contentLabels.set(child, display);
      const contentKey = JSON.stringify(['content', namedKey, display]);
      contentCounts.set(contentKey, (contentCounts.get(contentKey) ?? 0) + 1);
      continue;
    }
    const lm = landmarkSignature(child);
    if (lm !== undefined) {
      landmarks.set(child, lm);
      const landmarkKey = JSON.stringify(['landmarks', namedKey, lm.key]);
      landmarkCounts.set(landmarkKey, (landmarkCounts.get(landmarkKey) ?? 0) + 1);
      for (const heading of lm.headings) {
        const headingKey = `${namedKey}\0${heading}`;
        headingCounts.set(headingKey, (headingCounts.get(headingKey) ?? 0) + 1);
      }
    }
    const cs = contentSignature(child);
    if (cs !== undefined) {
      contentSigs.set(child, cs);
      const contentSigKey = JSON.stringify(['content-sig', namedKey, cs]);
      contentSigCounts.set(contentSigKey, (contentSigCounts.get(contentSigKey) ?? 0) + 1);
    }
  }
  return {
    namedUnread,
    contentLabels,
    contentCounts,
    textKeys,
    textCounts,
    landmarks,
    landmarkCounts,
    headingCounts,
    contentSigs,
    contentSigCounts,
  };
}

function canUseLandmarkKey(
  child: RawNode,
  namedKey: string,
  lm: LandmarkInfo | undefined,
  landmarkKey: string | undefined,
  sigs: SiblingSignatures,
  interactive: boolean,
): boolean {
  if (lm === undefined || landmarkKey === undefined) return false;
  if (!isUnnamed(child) || sigs.landmarkCounts.get(landmarkKey) !== 1) return false;
  if (LAYOUT_PANE_ROLES.has(child.role)) return true;
  if (interactive || child.role !== 'group' || lm.capped) return false;
  if (!lm.hasContent && lm.key !== '[]') return true;
  return lm.hasInput && !lm.hasAction && lm.headings.some((heading) => sigs.headingCounts.get(`${namedKey}\0${heading}`) === 1);
}

function resolveSiblingKey(
  child: RawNode,
  ctx: ChildKeyContext,
  sigs: SiblingSignatures,
  prior: string | undefined,
  priorIdOf: ((identity: string) => string | undefined) | undefined,
  interactive: boolean,
): { readonly seen: string | undefined; readonly intrinsic: boolean } {
  if (isUnread(child)) return { seen: undefined, intrinsic: false };
  if (ctx.plainCount === 1) {
    if (ctx.contentKey !== undefined && prior !== undefined && priorIdOf?.(`${prior}/${ctx.contentKey}`) !== undefined) {
      return { seen: ctx.contentKey, intrinsic: false };
    }
    return { seen: ctx.plainKey, intrinsic: true };
  }
  if (ctx.namedCount === 1) return { seen: ctx.namedKey, intrinsic: true };
  if (sigs.namedUnread.has(ctx.namedKey)) return { seen: undefined, intrinsic: false };
  if (ctx.contentKey !== undefined && sigs.contentCounts.get(ctx.contentKey) === 1) return { seen: ctx.contentKey, intrinsic: false };
  if (ctx.textKey !== undefined && sigs.textCounts.get(ctx.textKey) === 1) return { seen: ctx.textKey, intrinsic: false };
  if (canUseLandmarkKey(child, ctx.namedKey, sigs.landmarks.get(child), ctx.landmarkKey, sigs, interactive)) return { seen: ctx.landmarkKey, intrinsic: false };
  if (ctx.contentSigKey !== undefined && sigs.contentSigCounts.get(ctx.contentSigKey) === 1) return { seen: ctx.contentSigKey, intrinsic: false };
  if (isNonInteractiveLeaf(child, interactive)) return { seen: JSON.stringify(['nth', ctx.namedKey, ctx.namedCount, ctx.namedIndex]), intrinsic: false };
  return { seen: undefined, intrinsic: false };
}

function notifyLookAlikes(
  prior: string | undefined,
  ctx: ChildKeyContext,
  sigs: SiblingSignatures,
  onLookAlike: ((identity: string, nthGroup?: string) => void) | undefined,
): void {
  if (prior === undefined || onLookAlike === undefined) return;
  if (ctx.plainCount > 1) onLookAlike(`${prior}/${ctx.plainKey}`);
  if (ctx.namedCount <= 1) return;
  const namedIdentity = `${prior}/${ctx.namedKey}`;
  onLookAlike(namedIdentity, namedIdentity);
  const hasUnread = sigs.namedUnread.has(ctx.namedKey);
  if (ctx.contentKey !== undefined && (hasUnread || (sigs.contentCounts.get(ctx.contentKey) ?? 0) > 1)) onLookAlike(`${prior}/${ctx.contentKey}`);
  if (ctx.textKey !== undefined && (hasUnread || (sigs.textCounts.get(ctx.textKey) ?? 0) > 1)) onLookAlike(`${prior}/${ctx.textKey}`);
  if (ctx.landmarkKey !== undefined && (hasUnread || (sigs.landmarkCounts.get(ctx.landmarkKey) ?? 0) > 1)) onLookAlike(`${prior}/${ctx.landmarkKey}`);
  if (ctx.contentSigKey !== undefined && (hasUnread || (sigs.contentSigCounts.get(ctx.contentSigKey) ?? 0) > 1)) onLookAlike(`${prior}/${ctx.contentSigKey}`);
}

export function projectSnapshot(
  raw: RawSnapshot,
  idFor: (identity: string | undefined) => string,
  {
    minimized = false,
    interactive = false,
    offscreenItems = false,
    origin,
    onLookAlike,
    onCompleteParent,
    onPriorSeen,
    priorIdOf,
  }: ProjectOptions = {},
): ProjectedScreen {
  const window = origin ?? raw.tree.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
  const bindings = new Map<string, NodeBinding>();
  const scrollTargets: { vertical?: string; horizontal?: string } = {};
  let focusedDisabled: { readonly role?: string } | undefined;

  const project = (node: RawNode, id: string, keyed: boolean, stable: boolean, likeness: string, hiddenAbove: HiddenAbove, prior: string | undefined): SemanticNode => {
    const role = ROLE_MAP[node.role] ?? (node.role === 'unknown' ? undefined : node.role);
    const { secure, states, scrolledOut } = controlState(node, id, minimized, hiddenAbove);
    const name = label(node.name ?? (TEXT_ROLES.has(node.role) ? node.value : undefined));
    const text = controlText(node, name, states.hidden === true);
    const value = controlValue(node, secure);
    const rect = node.bounds === undefined ? undefined : { x: node.bounds.x - window.x, y: node.bounds.y - window.y, width: node.bounds.width, height: node.bounds.height };
    const attributes = nodeAttributes(node, name, secure);
    if (node.ref_id !== undefined && node.available_actions?.includes('Scroll') === true && states.hidden !== true && states.disabled !== true) {
      const axes = node.scroll_axes ?? [];
      if (scrollTargets.vertical === undefined && axes.includes('vertical')) scrollTargets.vertical = id;
      if (scrollTargets.horizontal === undefined && axes.includes('horizontal')) scrollTargets.horizontal = id;
    }
    bindings.set(id, {
      id,
      ...(node.ref_id === undefined ? {} : { ref: node.ref_id }),
      ...(role === undefined ? {} : { role }),
      ...(name === undefined ? {} : { name }),
      states,
      actions: node.available_actions ?? [],
      ...(raw.window === undefined ? {} : { windowId: raw.window.id }),
      ...(rect === undefined ? {} : { rect }),
      stable,
      likeness,
      interactive,
      offscreenItems,
      ...(scrolledOut ? { scrolledOut } : {}),
      ...(node.native_id === undefined || node.native_id.value === '' ? {} : { testId: node.native_id.value }),
    });
    const kept: RawNode[] = [];
    const underHidden = new Map<RawNode, 'scrolled' | 'other'>();
    let wrapperCut = false;
    const collect = (child: RawNode, throughHidden: HiddenAbove): void => {
      if (transparent(child)) {
        if (child.states?.includes('focused') === true && child.states?.includes('disabled') === true && focusedDisabled === undefined) {
          const droppedRole = ROLE_MAP[child.role] ?? (child.role === 'unknown' ? undefined : child.role);
          focusedDisabled = droppedRole === undefined ? {} : { role: droppedRole };
        }
        if (childrenCut(child)) wrapperCut = true;
        const hiddenWrapper = wrapperVisibility(child, throughHidden);
        for (const grandchild of child.children ?? []) collect(grandchild, hiddenWrapper);
      } else {
        kept.push(child);
        if (throughHidden !== false) underHidden.set(child, throughHidden);
      }
    };
    for (const child of node.children ?? []) collect(child, false);
    const tally = (named: boolean): Map<string, number> => {
      const counts = new Map<string, number>();
      for (const child of kept) counts.set(identityOf(child, named), (counts.get(identityOf(child, named)) ?? 0) + 1);
      return counts;
    };
    const plain = tally(false);
    const named = tally(true);
    const sigs = indexLookAlikeSiblings(kept, named);
    const namedCursor = new Map<string, number>();
    const cut = childrenCut(node) || wrapperCut;
    if (prior !== undefined && !cut) onCompleteParent?.(prior, !stable);
    const previousId = (key: string | undefined): string | undefined => {
      if (prior === undefined || key === undefined) return undefined;
      return priorIdOf?.(`${prior}/${key}`);
    };
    const hiddenByParent = scrolledOut ? 'scrolled' : 'other';
    const children = kept.map((child) => {
      const plainKey = identityOf(child);
      const namedKey = identityOf(child, true);
      const plainCount = plain.get(plainKey) ?? 0;
      const namedCount = named.get(namedKey) ?? 0;
      const namedIndex = namedCursor.get(namedKey) ?? 0;
      namedCursor.set(namedKey, namedIndex + 1);
      const display = sigs.contentLabels.get(child);
      const lm = sigs.landmarks.get(child);
      const cs = sigs.contentSigs.get(child);
      const ctx: ChildKeyContext = {
        plainKey,
        namedKey,
        plainCount,
        namedCount,
        namedIndex,
        contentKey: display === undefined ? undefined : JSON.stringify(['content', namedKey, display]),
        textKey: sigs.textKeys.get(child),
        landmarkKey: lm === undefined ? undefined : JSON.stringify(['landmarks', namedKey, lm.key]),
        contentSigKey: cs === undefined ? undefined : JSON.stringify(['content-sig', namedKey, cs]),
      };
      const { seen, intrinsic } = resolveSiblingKey(child, ctx, sigs, prior, priorIdOf, interactive);
      const identity = cut ? undefined : seen;
      notifyLookAlikes(prior, ctx, sigs, onLookAlike);
      const childKeyed = keyed && identity !== undefined;
      const childStable = stable && intrinsic && identity !== undefined;
      const childId = idFor(childKeyed ? `${id}/${identity}` : undefined);
      if (!childKeyed && prior !== undefined && !cut && seen !== undefined) onPriorSeen?.(`${prior}/${seen}`);
      const childPrior = childKeyed ? childId : previousId(seen);
      const hidden = states.hidden === true ? hiddenByParent : (underHidden.get(child) ?? false);
      return project(child, childId, childKeyed, childStable, `${likeness}/${plainCount || 1}`, hidden, childPrior);
    });
    return {
      ref: { id, revision: '' },
      ...(role === undefined ? {} : { role }),
      ...(name === undefined ? {} : { name }),
      ...(text === undefined ? {} : { text }),
      ...(value === undefined ? {} : { value }),
      ...(node.native_id === undefined || node.native_id.value === '' ? {} : { testId: node.native_id.value }),
      ...(secure ? { inputPurpose: 'password' as const } : {}),
      ...(Object.keys(states).length === 0 ? {} : { states }),
      ...(node.role === 'heading' ? headingLevel(node) : {}),
      ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
      ...(rect === undefined ? {} : { rect }),
      ...(node.elided === undefined || node.elided <= 0 ? {} : { childrenOutOfView: node.elided }),
      ...(children.length === 0 ? {} : { children }),
    };
  };

  const root = project(raw.tree, ROOT_ID, true, true, '', false, ROOT_ID);
  const title = label(raw.tree.name) ?? label(raw.window?.title);
  return {
    root,
    bindings,
    window,
    viewport: { width: window.width, height: window.height },
    truncated: raw.complete === false || raw.truncated === true || hasTruncatedSubtree(raw.tree),
    elided: hasElided(raw.tree),
    cutShort: raw.complete === false || raw.truncated === true,
    timedOut: raw.timed_out === true,
    rootUnread: raw.root_unread === true,
    ...(raw.window === undefined ? {} : { windowId: raw.window.id }),
    ...(title === undefined ? {} : { title }),
    ...(scrollTargets.vertical === undefined && scrollTargets.horizontal === undefined ? {} : { scrollTargets }),
    ...(focusedDisabled === undefined ? {} : { focusedDisabled }),
  };
}

export function withStatusItems(screen: ProjectedScreen, items: ProjectedScreen): ProjectedScreen {
  const bindings = new Map(screen.bindings);
  for (const [id, binding] of items.bindings) if (id !== ROOT_ID) bindings.set(id, binding);
  const vertical = screen.scrollTargets?.vertical ?? items.scrollTargets?.vertical;
  const horizontal = screen.scrollTargets?.horizontal ?? items.scrollTargets?.horizontal;
  const focusedDisabled = screen.focusedDisabled ?? items.focusedDisabled;
  return {
    ...screen,
    ...(vertical === undefined && horizontal === undefined
      ? {}
      : { scrollTargets: { ...(vertical === undefined ? {} : { vertical }), ...(horizontal === undefined ? {} : { horizontal }) } }),
    ...(focusedDisabled === undefined ? {} : { focusedDisabled }),
    root: { ...screen.root, children: [...(screen.root.children ?? []), ...(items.root.children ?? [])] },
    bindings,
    truncated: screen.truncated || items.truncated,
    elided: screen.elided || items.elided,
    cutShort: screen.cutShort || items.cutShort,
    timedOut: screen.timedOut || items.timedOut,
  };
}

function headingLevel(node: RawNode): { level?: number } {
  if (node.level !== undefined) return { level: node.level };
  const match = /\blevel (\d)\b/i.exec(node.description ?? '');
  return match === null ? {} : { level: Number(match[1]) };
}

function childrenCut(node: RawNode): boolean {
  return cutOff(node) || (node.elided ?? 0) > 0;
}

function cutOff(node: RawNode): boolean {
  return node.subtree_truncated === true || (node.children_count !== undefined && node.children_count > (node.children?.length ?? 0));
}

function hasTruncatedSubtree(node: RawNode): boolean {
  return cutOff(node) || (node.children ?? []).some(hasTruncatedSubtree);
}

function hasElided(node: RawNode): boolean {
  return (node.elided ?? 0) > 0 || (node.children ?? []).some(hasElided);
}
