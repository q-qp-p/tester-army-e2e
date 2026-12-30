import type * as Dom from '../index.ts';

declare const readSemanticsFunction: typeof Dom.readSemanticsFunction;
declare const SECURE_FIELD_SELECTOR: typeof Dom.SECURE_FIELD_SELECTOR;
declare const FRAME_CHANNEL: string;

export interface ClockHost {
  readonly __pwClock?: {
    readonly builtins: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame' | 'setTimeout' | 'clearTimeout'>;
    readonly controller: { now(): number };
  };
}

export type Readiness = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly final?: true };

export type PressVerdict = Readiness & { readonly blocked: number };

export interface WantedOption {
  readonly label?: string;
  readonly value?: string;
  readonly index?: number;
}

type TouchLanding = 'unseen' | 'touched' | 'missed' | 'clicked' | 'clickMissed';

export type ScrollAlign = 'start' | 'center' | 'end' | 'nearest';

type ActionableProbe =
  | {
      readonly ok: true;
      readonly point: { readonly x: number; readonly y: number };
      readonly ownBox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
      readonly turned?: { readonly width: number; readonly height: number };
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly covered?: true;
      readonly outside?: true;
      readonly final?: true;
      readonly turned?: { readonly width: number; readonly height: number };
    };

type Rect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

type SwipeArea = { readonly ok: true; readonly box: Rect; readonly shown: Rect } | { readonly ok: false; readonly reason: string; readonly final?: true };

type FillOutcome =
  | { readonly kind: 'set'; readonly result: Readiness }
  | { readonly kind: 'applySet'; readonly value: string }
  | { readonly kind: 'insert' }
  | { readonly kind: 'lostFocus' }
  | { readonly kind: 'replaced' };

type CheckState =
  | { readonly kind: 'none' }
  | { readonly kind: 'already' }
  | { readonly kind: 'radio' }
  | { readonly kind: 'toggle'; readonly native: boolean };

type FileInputState =
  | { readonly kind: 'chooser' }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'ready' };

interface AttachedFile {
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly lastModified: number;
  readonly relativePath: string;
}

interface PendingUpload {
  readonly files: FileList;
  readonly length: number;
}

export interface NodeOps {
  followLabel(): Element | null;
  checkControlEnabled(): Readiness;
  readCheckedAsLeft(): boolean | null;
  fileInputKind(): { readonly directory: boolean; readonly multiple: boolean };
  setFiles(files: readonly { readonly name: string; readonly mimeType: string; readonly base64: string; readonly lastModified?: number; readonly relativePath?: string }[], inDocument?: boolean, fireEvents?: boolean): readonly AttachedFile[] | undefined;
  fireInputEvents(inDocument?: boolean): boolean;
  checkVisible(): Readiness;
  checkConnected(): Readiness;
  checkEnabled(enabled: boolean): Readiness;
  hitTest(x: number, y: number): Readiness;
  scrollIntoView(block?: ScrollAlign): void;
  focus(resetSelection?: boolean): 'held' | 'moved' | 'none' | 'custom' | 'customReset';
  blur(): void;
  checkEditable(): Readiness;
  selectContents(allowUnfocusable: boolean): 'held' | 'lostFocus' | 'replaced';
  readChecked(): boolean | null;
  checkSelect(wanted: WantedOption): Readiness;
  selectOption(wanted: WantedOption): Readiness;
  clearFiles(inDocument?: boolean): void;
  isNativeRadio(): boolean;
  takesText(replacing: boolean): boolean;
  viewportIntersection(): { readonly intersects: boolean; readonly ratio: number };
  dragTargetPreview(): {
    readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
    readonly view: { readonly intersects: boolean; readonly ratio: number };
  };
  box(): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  startsHtmlDrag(x: number, y: number): boolean;
  watchPointer(): Element;
  pointerReached(): { readonly reached: boolean; readonly connected: boolean; readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null };
  watchTouch(): Element;
  touchLanded(): TouchLanding;
  unwatchTouch(): TouchLanding;
  guardPress(): Element;
  pressGuarded(): PressVerdict;
  stableBox(wait?: boolean): Promise<{ readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null; readonly moving: boolean }>;
  scrollIntoViewIfNeeded(label?: boolean): boolean;
  selectAll(): boolean;
  findScrollContainer(edge: 'top' | 'bottom' | 'left' | 'right', fromCenter?: boolean): Element | null;
  scrollToEdge(edge: 'top' | 'bottom' | 'left' | 'right'): Promise<{ readonly state: 'settled' | 'moved' | 'detached'; readonly from: number; readonly extent: number }>;
  probeActionable(enabled: boolean, scrolls: boolean, align?: ScrollAlign): Promise<ActionableProbe>;
  swipeBox(vertical: boolean, align?: ScrollAlign): ActionableProbe;
  swipeArea(align?: ScrollAlign): Promise<SwipeArea>;
  aimWithin(left: number, top: number, right: number, bottom: number, pageOnly: boolean): ActionableProbe;
  checkFrameOwner(inert: boolean): Readiness;
  fillValue(value: string): Promise<FillOutcome>;
  commitSetValue(value: string): Readiness | 'replaced';
  checkState(want: boolean): CheckState;
  fileInputState(count: number): FileInputState;
}

export function nodeOp<K extends keyof NodeOps>(node: Node, name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]> {
  const nodeProto: unknown = Object.getPrototypeOf(Element.prototype);
  const rawNodeType: ((this: Node) => number) | undefined = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'nodeType')?.get : undefined;
  const nodeTypeOf = (target: Node): number => (rawNodeType !== undefined ? rawNodeType.call(target) : target.nodeType);
  const isDocument = (target: Node): target is Document => nodeTypeOf(target) === 9;
  const isShadowRoot = (target: Node): target is ShadowRoot => nodeTypeOf(target) === 11 && 'host' in target;
  const elementOf = (target: Node): Element | null => {
    if (isDocument(target)) return target.documentElement;
    return nodeTypeOf(target) === 1 ? (target as Element) : target.parentElement;
  };
  const owner = elementOf(node);
  const viewport = (): Element | null => {
    const doc: Document | null = owner === null && isDocument(node) ? node : ownerDocOf(owner ?? node);
    return doc?.scrollingElement ?? null;
  };
  const viewWidth = (): number => viewport()?.clientWidth ?? innerWidth;
  const viewHeight = (): number => viewport()?.clientHeight ?? innerHeight;
  const TEXT_INPUT_TYPES = new Set(['', 'text', 'password', 'email', 'search', 'tel', 'url', 'number']);
  const SET_VALUE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
  const CHECKED_ROLES = new Set(['checkbox', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'switch', 'treeitem']);
  const VALID_ARIA_ROLES = new Set([
    'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption', 'cell', 'checkbox',
    'code', 'columnheader', 'combobox', 'complementary', 'contentinfo', 'definition', 'deletion', 'dialog', 'directory',
    'document', 'emphasis', 'feed', 'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
    'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'mark', 'marquee', 'math', 'menu', 'menubar',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'meter', 'navigation', 'none', 'note', 'option', 'paragraph',
    'presentation', 'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar',
    'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript', 'superscript', 'switch',
    'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid',
    'treeitem',
  ]);
  const TYPEAHEAD_ROLES = new Set(['listbox', 'option', 'tree', 'treeitem', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'combobox', 'grid', 'gridcell', 'radiogroup', 'tablist', 'tab']);
  const TYPED_PICKER_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);
  const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
  const FOLLOW_LABEL_STOPS = 'a, input, textarea, button, select, option, optgroup';
  const FOLLOW_LABEL_ROLES = new Set(['link', 'button', 'checkbox', 'radio']);
  const explicitRole = (element: Element): string => (Element.prototype.getAttribute.call(element, 'role') ?? '').trim().split(/\s+/).map((token) => token.toLowerCase()).find((token) => VALID_ARIA_ROLES.has(token)) ?? '';
  const globalWeakMap = <Key extends WeakKey, Val>(symbolName: string): WeakMap<Key, Val> => {
    const key = Symbol.for(symbolName);
    const known = Reflect.get(globalThis, key) as WeakMap<Key, Val> | undefined;
    if (known !== undefined) return known;
    const created = new WeakMap<Key, Val>();
    Reflect.set(globalThis, key, created);
    return created;
  };
  const pointerWatches = () => globalWeakMap<Element, { reached: boolean; readonly stop: () => void }>('e2e.pointerWatches');
  const pendingUploads = () => globalWeakMap<HTMLInputElement, PendingUpload>('e2e.pendingUploadFiles');
  const retainedUploads = () => globalWeakMap<object, unknown>('e2e.retainedUploadFiles');
  const touchWatches = () => globalWeakMap<Element, { landing: TouchLanding; readonly stop: () => void }>('e2e.touchWatches');
  const pressGuards = () => globalWeakMap<Element, { verdict: Readiness | undefined; blocked: number; readonly stop: () => void }>('e2e.pressGuards');
  const live = (beforeMutation = true): Element => {
    if (owner?.isConnected !== true) {
      throw new Error(beforeMutation ? 'Node is detached before action: it is no longer in the document' : 'Node is detached: it is no longer in the document');
    }
    return owner;
  };
  const fileInput = (inDocument: boolean): HTMLInputElement => {
    if (inDocument) live();
    if (owner instanceof HTMLInputElement && owner.type === 'file') return owner;
    if (owner === null) throw new Error('the input no longer takes files: it is no element');
    const description = owner instanceof HTMLInputElement ? `a ${owner.type} input` : `a <${tagOf(owner).toLowerCase()}>`;
    throw new Error(`the input no longer takes files: it is ${description}`);
  };
  const rawMatches = Element.prototype.matches;
  const rawClosest = Element.prototype.closest;
  const rawHasAttribute = Element.prototype.hasAttribute;
  const rawGetAttribute = Element.prototype.getAttribute;
  const rawGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  const rawGetClientRects = Element.prototype.getClientRects;
  const rawCheckVisibility = typeof Element.prototype.checkVisibility === 'function' ? Element.prototype.checkVisibility : undefined;
  const rawGetAnimations = typeof Element.prototype.getAnimations === 'function' ? Element.prototype.getAnimations : undefined;
  const rawScrollIntoView = Element.prototype.scrollIntoView;
  const nativeScrollIfNeeded: unknown = Reflect.get(Element.prototype, 'scrollIntoViewIfNeeded');
  const rawScrollIntoViewIfNeeded = typeof nativeScrollIfNeeded === 'function' ? (nativeScrollIfNeeded as (this: Element, centerIfNeeded: boolean) => void) : undefined;
  const rawTagName: ((this: Element) => string) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get;
  const rawNamespaceURI: ((this: Element) => string | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'namespaceURI')?.get;
  const rawId: ((this: Element) => string) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'id')?.get;
  const rawShadowRoot: ((this: Element) => ShadowRoot | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawAssignedSlot: ((this: Element) => HTMLSlotElement | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'assignedSlot')?.get;
  const rawChecked: ((this: HTMLInputElement) => boolean) | undefined = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.get;
  const rawInputType: ((this: HTMLInputElement) => string) | undefined = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'type')?.get;
  const rawInputReadOnly: ((this: HTMLInputElement) => boolean) | undefined = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'readOnly')?.get;
  const rawTextAreaReadOnly: ((this: HTMLTextAreaElement) => boolean) | undefined = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'readOnly')?.get;
  const rawTextAreaValue: ((this: HTMLTextAreaElement) => string) | undefined = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.get;
  const rawOptionValue: ((this: HTMLOptionElement) => string) | undefined = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'value')?.get;
  const rawOptionLabel: ((this: HTMLOptionElement) => string) | undefined = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'label')?.get;
  const rawSetFiles: ((this: HTMLInputElement, files: FileList) => void) | undefined = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
  const rawSetSelectedIndex: ((this: HTMLSelectElement, index: number) => void) | undefined = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex')?.set;
  const rawSetOptionSelected: ((this: HTMLOptionElement, selected: boolean) => void) | undefined = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected')?.set;
  const rawParentElement: ((this: Node) => HTMLElement | null) | undefined = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'parentElement')?.get : undefined;
  const rawChildNodes: ((this: Node) => NodeListOf<ChildNode>) | undefined = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'childNodes')?.get : undefined;
  const rawOwnerDocument: ((this: Node) => Document | null) | undefined = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'ownerDocument')?.get : undefined;
  const rawGetRootNode = nodeProto !== null && typeof nodeProto === 'object'
    ? (Object.getOwnPropertyDescriptor(nodeProto, 'getRootNode')?.value as ((this: Node) => Node) | undefined)
    : undefined;
  const elMatches = (el: Element, selector: string): boolean => rawMatches.call(el, selector);
  const elClosest = (el: Element, selector: string): Element | null => rawClosest.call(el, selector);
  const elHasAttr = (el: Element, attr: string): boolean => rawHasAttribute.call(el, attr);
  const elGetAttr = (el: Element, attr: string): string | null => rawGetAttribute.call(el, attr);
  const elRect = (el: Element): DOMRect => rawGetBoundingClientRect.call(el);
  const clientRectsOf = (el: Element): DOMRectList => rawGetClientRects.call(el);
  const elCheckVisible = (el: Element): boolean => (rawCheckVisibility !== undefined ? rawCheckVisibility.call(el, { visibilityProperty: true }) : el.checkVisibility({ visibilityProperty: true }));
  const tagOf = (el: Element): string => (rawTagName !== undefined ? rawTagName.call(el) : el.tagName);
  const idOf = (el: Element): string => (rawId !== undefined ? rawId.call(el) : el.id);
  const parentElOf = (el: Element): HTMLElement | null => (rawParentElement !== undefined ? rawParentElement.call(el) : el.parentElement);
  const childNodesOf = (target: Node): NodeListOf<ChildNode> => (rawChildNodes !== undefined ? rawChildNodes.call(target) : target.childNodes);
  const ownerDocOf = (target: Node): Document => ((rawOwnerDocument !== undefined ? rawOwnerDocument.call(target) : target.ownerDocument) as Document);
  const rootNodeOf = (el: Element): Node => (typeof rawGetRootNode === 'function' ? rawGetRootNode.call(el) : el.getRootNode());
  const assignedSlotOf = (el: Element): HTMLSlotElement | null => (rawAssignedSlot !== undefined ? rawAssignedSlot.call(el) : el.assignedSlot);
  const checkedOf = (input: HTMLInputElement): boolean => (rawChecked !== undefined ? rawChecked.call(input) : input.checked);
  const textAreaValueOf = (field: HTMLTextAreaElement): string => (rawTextAreaValue !== undefined ? rawTextAreaValue.call(field) : field.value);
  const optionValueOf = (option: HTMLOptionElement): string => (rawOptionValue !== undefined ? rawOptionValue.call(option) : option.value);
  const optionLabelOf = (option: HTMLOptionElement): string => (rawOptionLabel !== undefined ? rawOptionLabel.call(option) : option.label);
  const setFilesOf = (input: HTMLInputElement, files: FileList): void => {
    if (rawSetFiles !== undefined) rawSetFiles.call(input, files);
    else input.files = files;
  };
  const namespaceOf = (el: Element): string | null => (rawNamespaceURI !== undefined ? rawNamespaceURI.call(el) : el.namespaceURI);
  const isHtmlEl = (el: Element): el is HTMLElement => namespaceOf(el) === 'http://www.w3.org/1999/xhtml';
  const isSvgEl = (el: Element): el is SVGElement => namespaceOf(el) === 'http://www.w3.org/2000/svg';
  const isMathEl = (el: Element): el is MathMLElement => typeof MathMLElement === 'function' && namespaceOf(el) === 'http://www.w3.org/1998/Math/MathML';
  const isHtmlSvgOrMathEl = (el: Element): el is HTMLElement | SVGElement | MathMLElement => isHtmlEl(el) || isSvgEl(el) || isMathEl(el);
  const isInput = (el: Element): el is HTMLInputElement => isHtmlEl(el) && tagOf(el).toLowerCase() === 'input';
  const isTextArea = (el: Element): el is HTMLTextAreaElement => isHtmlEl(el) && tagOf(el).toLowerCase() === 'textarea';
  const isSelect = (el: Element): el is HTMLSelectElement => isHtmlEl(el) && tagOf(el).toLowerCase() === 'select';
  const isLabel = (el: Element): el is HTMLLabelElement => isHtmlEl(el) && tagOf(el).toLowerCase() === 'label';
  const isEditableEl = (el: Element): el is HTMLElement => isHtmlEl(el) && el.isContentEditable;
  const typeOf = (target: Element): string => {
    if (!isInput(target)) return (elGetAttr(target, 'type') ?? '').toLowerCase();
    return rawInputType !== undefined ? rawInputType.call(target) : target.type;
  };
  const readOnlyOf = (field: HTMLInputElement | HTMLTextAreaElement): boolean => {
    if (isInput(field)) return rawInputReadOnly !== undefined ? rawInputReadOnly.call(field) : field.readOnly;
    return rawTextAreaReadOnly !== undefined ? rawTextAreaReadOnly.call(field) : field.readOnly;
  };
  const above = (target: Element, selector: string): Element | null => {
    for (let at: Element | null = target; at !== null; at = flatParent(at)) {
      if (elMatches(at, selector)) return at;
    }
    return null;
  };
  const widgetOf = (target: Element): Element => {
    if (elMatches(target, 'input, textarea, select') || isEditableEl(target)) return target;
    for (let at: Element | null = target; at !== null; at = parentElOf(at)) {
      if (elMatches(at, 'button') || ['button', 'checkbox', 'radio'].includes(explicitRole(at))) return at;
    }
    return target;
  };
  const isAriaDisabled = (widget: Element): boolean =>
    above(widget, '[aria-disabled="true" i]') !== null &&
    readSemanticsFunction(widget, { testIdAttribute: '', secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'node' } }).states.disabled;
  const isNativelyDisabled = (widget: Element): boolean => elClosest(widget, ':disabled:not(fieldset)') !== null;
  const isDisabled = (target: Element): boolean => {
    const widget = labelled(target);
    return isNativelyDisabled(widget) || isAriaDisabled(widget);
  };
  const closedRoots = (globalThis as Record<symbol, (WeakMap<Element, ShadowRoot> & { readonly count?: number }) | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const modalOrder = (globalThis as Record<symbol, WeakMap<Element, number> | undefined>)[Symbol.for('e2e.modalDialogOrder')];
  const hasClosedRoots = closedRoots !== undefined && closedRoots.count !== 0;
  const shadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot) ?? (hasClosedRoots ? closedRoots.get(el) ?? null : null);
  const flatParent = (at: Element): Element | null => {
    const slot = assignedSlotOf(at);
    if (slot != null) return slot;
    const parent = parentElOf(at);
    if (parent !== null) {
      const closed = hasClosedRoots ? closedRoots.get(parent) : undefined;
      if (closed !== undefined && typeof closed.querySelectorAll === 'function') {
        const wanted = elGetAttr(at, 'slot') ?? '';
        for (const candidate of closed.querySelectorAll('slot')) {
          if (!(candidate instanceof HTMLSlotElement)) continue;
          if (closed.slotAssignment === 'manual') {
            if (candidate.assignedElements().includes(at)) return candidate;
          } else if ((elGetAttr(candidate, 'name') ?? '') === wanted) {
            return candidate;
          }
        }
      }
      return parent;
    }
    const root = rootNodeOf(at);
    return isShadowRoot(root) ? root.host : null;
  };
  const firstArea = (rects: readonly DOMRect[]): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null => {
    for (const rect of rects) if (rect.width > 0 && rect.height > 0) return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    return null;
  };
  const replacedTags = new Set(['img', 'video', 'audio', 'canvas', 'iframe', 'embed', 'object', 'input', 'textarea', 'select', 'button', 'meter', 'progress']);
  const contentArea = (element: Element, keep: (rect: DOMRect) => boolean): ReturnType<typeof firstArea> => {
    const own = (): ReturnType<typeof firstArea> => firstArea(Array.from(clientRectsOf(element)).filter(keep));
    if (!isHtmlEl(element) || replacedTags.has(tagOf(element).toLowerCase()) || getComputedStyle(element).display !== 'inline') return own();
    const doc = ownerDocOf(element);
    const visit = (container: Element | ShadowRoot): ReturnType<typeof firstArea> => {
      const assigned = container instanceof HTMLSlotElement ? container.assignedNodes() : [];
      const nodes: readonly Node[] = assigned.length > 0 ? assigned : Array.from(childNodesOf(container));
      for (const child of nodes) {
        if (child.nodeType === 3) {
          const parent = (child as Text).assignedSlot ?? child.parentElement;
          if (parent !== null && getComputedStyle(parent).visibility !== 'visible') continue;
          const range = doc.createRange();
          range.selectNode(child);
          const box = firstArea(Array.from(range.getClientRects()).filter(keep));
          if (box !== null) return box;
          continue;
        }
        if (!(child instanceof Element)) continue;
        const { display, position, float, visibility } = getComputedStyle(child);
        if (display === 'none' || float !== 'none' || position === 'absolute' || position === 'fixed') continue;
        const box = display === 'contents' || visibility !== 'visible' ? visit(shadowOf(child) ?? child) : contentArea(child, keep);
        if (box !== null) return box;
      }
      return null;
    };
    return visit(shadowOf(element) ?? element) ?? own();
  };
  const firstContentArea = (element: Element): ReturnType<typeof firstArea> => {
    const width = viewWidth();
    const height = viewHeight();
    return contentArea(element, (rect) => rect.x < width && rect.y < height && rect.x + rect.width > 0 && rect.y + rect.height > 0) ?? contentArea(element, () => true);
  };
  const contentsBox = (element: Element): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null => {
    const style = getComputedStyle(element);
    if (clientRectsOf(element).length > 0 || style.display !== 'contents') return null;
    if (shadowOf(element) === null && style.visibility === 'visible') {
      const range = ownerDocOf(element).createRange();
      range.selectNodeContents(element);
      const direct = firstArea(Array.from(range.getClientRects()));
      if (direct !== null) return direct;
    }
    const rendered = firstRenderedContent(element);
    if (rendered === null) return null;
    return rendered.kind === 'text' ? rendered.box : firstArea(Array.from(clientRectsOf(rendered.element)));
  };
  const firstRenderedContent = (
    root: Element,
  ): { readonly kind: 'element'; readonly element: Element } | { readonly kind: 'text'; readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } } | null => {
    const doc = ownerDocOf(root);
    const visit = (
      container: Element | ShadowRoot,
      inheritedVisibility: string,
    ): { readonly kind: 'element'; readonly element: Element } | { readonly kind: 'text'; readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } } | null => {
      const assigned = container instanceof HTMLSlotElement ? container.assignedNodes() : [];
      const nodes: readonly Node[] = assigned.length > 0 ? assigned : Array.from(childNodesOf(container));
      for (const child of nodes) {
        if (child.nodeType === 3) {
          if (inheritedVisibility !== 'visible') continue;
          const range = doc.createRange();
          range.selectNode(child);
          const box = firstArea(Array.from(range.getClientRects()));
          if (box !== null) return { kind: 'text', box };
          continue;
        }
        if (!(child instanceof Element)) continue;
        const style = getComputedStyle(child);
        if (style.display === 'none') continue;
        const hasArea = firstArea(Array.from(clientRectsOf(child))) !== null;
        if (style.visibility === 'visible' && hasArea) return { kind: 'element', element: child };
        const clipsContent = style.overflowX === 'hidden' || style.overflowY === 'hidden' || style.overflowX === 'clip' || style.overflowY === 'clip';
        if (style.display === 'contents' || !clipsContent || hasArea) {
          const nested = visit(child, style.visibility);
          if (nested !== null) return nested;
        }
        const shadow = shadowOf(child);
        if (shadow !== null) {
          const inShadow = visit(shadow, style.visibility);
          if (inShadow !== null) return inShadow;
        }
      }
      return null;
    };
    const rootVisibility = getComputedStyle(root).visibility;
    const shadow = shadowOf(root);
    return shadow !== null ? visit(shadow, rootVisibility) : visit(root, rootVisibility);
  };
  const cssZoomOf = (element: Element): number => {
    const zoom = (element as Element & { readonly currentCSSZoom?: number }).currentCSSZoom;
    return typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  };
  const transformOf = (element: Element): 'none' | 'scaled' | 'turned' => {
    let kind: 'none' | 'scaled' = 'none';
    for (let at: Element | null = element; at !== null; at = flatParent(at)) {
      const style = getComputedStyle(at);
      if (style.rotate !== 'none' || style.transform.startsWith('matrix3d')) return 'turned';
      if (style.offsetPath !== 'none' && style.offsetRotate !== '0deg') return 'turned';
      const matrix = /^matrix\(([^,]+), ([^,]+), ([^,]+), ([^,]+),/.exec(style.transform);
      if (matrix !== null && (Number(matrix[2]) !== 0 || Number(matrix[3]) !== 0)) return 'turned';
      const resized = matrix !== null && (Number(matrix[1]) !== 1 || Number(matrix[4]) !== 1);
      if (resized || (style.scale !== 'none' && style.scale !== '1')) kind = 'scaled';
    }
    return kind;
  };
  const scrollScale = (
    at: Element,
    bounds: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number } | null,
  ): { readonly x: number; readonly y: number } => {
    const zoom = cssZoomOf(at);
    const x = bounds !== null && at instanceof HTMLElement && at.offsetWidth > 0 ? (bounds.right - bounds.left) / at.offsetWidth : zoom;
    const y = bounds !== null && at instanceof HTMLElement && at.offsetHeight > 0 ? (bounds.bottom - bounds.top) / at.offsetHeight : zoom;
    return { x: x > 0 ? x : 1, y: y > 0 ? y : 1 };
  };
  const scrollBoxIntoView = (
    anchor: Element,
    initial: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
    block: ScrollAlign,
    force = false,
  ): void => {
    let current = initial;
    const doc = ownerDocOf(anchor);
    const scrolling = doc.scrollingElement ?? doc.documentElement;
    const alignDelta = (pos: number, size: number, low: number, high: number): number => {
      if (block === 'start') return pos - low;
      if (block === 'end') return pos + size - high;
      if (block === 'nearest') {
        if (pos < low && pos + size > high) return 0;
        return pos < low ? pos - low : Math.max(0, pos + size - high);
      }
      return pos + size / 2 - (low + (high - low) / 2);
    };
    const isViewportFixed = (el: Element): boolean => !(el instanceof HTMLElement) || el.offsetParent === null;
    const anchorStyle = getComputedStyle(anchor);
    if (anchorStyle.display !== 'contents' && anchorStyle.position === 'fixed' && isViewportFixed(anchor)) return;
    for (let at = flatParent(anchor); at !== null; at = flatParent(at)) {
      const isRoot = at === scrolling;
      const style = getComputedStyle(at);
      const stopsAtFixed = style.display !== 'contents' && style.position === 'fixed' && isViewportFixed(at);
      const canY = (isRoot || (style.overflowY !== 'visible' && style.overflowY !== 'clip')) && at.scrollHeight > at.clientHeight;
      const canX = (isRoot || (style.overflowX !== 'visible' && style.overflowX !== 'clip')) && at.scrollWidth > at.clientWidth;
      if (!canX && !canY) {
        if (isRoot || stopsAtFixed) break;
        continue;
      }
      const bounds = isRoot ? { left: 0, top: 0, right: viewWidth(), bottom: viewHeight() } : elRect(at);
      const needY = canY && (force || current.y < bounds.top || current.y + current.height > bounds.bottom);
      const needX = canX && (force || current.x < bounds.left || current.x + current.width > bounds.right);
      if (needX || needY) {
        const div = scrollScale(at, isRoot ? null : bounds);
        const beforeX = at.scrollLeft;
        const beforeY = at.scrollTop;
        at.scrollBy({
          left: needX ? alignDelta(current.x, current.width, bounds.left, bounds.right) / div.x : 0,
          top: needY ? alignDelta(current.y, current.height, bounds.top, bounds.bottom) / div.y : 0,
          behavior: 'instant',
        });
        if (at.scrollLeft !== beforeX || at.scrollTop !== beforeY) {
          scrolled = true;
          const updated = contentsBox(anchor);
          if (updated !== null) current = updated;
        }
      }
      if (isRoot || stopsAtFixed) break;
    }
  };
  const laidOut = (target: Element): Element => {
    if (clientRectsOf(target).length > 0 || getComputedStyle(target).display !== 'contents') return target;
    const first = firstRenderedContent(target);
    if (first?.kind === 'element') return first.element;
    for (let at = flatParent(target); at !== null; at = flatParent(at)) if (clientRectsOf(at).length > 0) return at;
    return target;
  };

  const descendantsOf = (root: Document | ShadowRoot): ArrayLike<Element> => {
    if ('getElementsByTagName' in root && typeof root.getElementsByTagName === 'function') return root.getElementsByTagName('*');
    return typeof root.querySelectorAll === 'function' ? root.querySelectorAll('*') : [];
  };

  const openModalDialogsIn = (root: Document | ShadowRoot, found: Element[] = []): Element[] => {
    if (typeof root.querySelectorAll === 'function') {
      try {
        for (const el of root.querySelectorAll('dialog:modal')) {
          if (el.localName === 'dialog' && elMatches(el, 'dialog:modal')) found.push(el);
        }
      } catch {
      }
    }
    const elements = descendantsOf(root);
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i]!;
      const shadow = shadowOf(el);
      if (shadow !== null) openModalDialogsIn(shadow, found);
    }
    return found;
  };
  const deepAt = (doc: Document, clientX: number, clientY: number): Element | null => {
    if (typeof doc.elementFromPoint !== 'function') return null;
    const root = doc.documentElement;
    const inherited = root === null ? 1 : cssZoomOf(root) / (Number.parseFloat(getComputedStyle(root).zoom) || 1);
    const scale = Number.isFinite(inherited) && inherited > 0 ? inherited : 1;
    const x = clientX * scale;
    const y = clientY * scale;
    let hit = doc.elementFromPoint(x, y);
    const visited = new Set<Element>();
    while (hit !== null && !visited.has(hit)) {
      visited.add(hit);
      const shadow = shadowOf(hit);
      if (shadow === null) break;
      let inner = typeof shadow.elementFromPoint === 'function' ? shadow.elementFromPoint(x, y) : null;
      if ((inner === null || inner === hit) && typeof shadow.elementsFromPoint === 'function') inner = shadow.elementsFromPoint(x, y)[0] ?? null;
      if (inner === null || inner === hit) break;
      if (rootNodeOf(inner) !== shadow) break;
      hit = inner;
    }
    return hit;
  };
  const modalAncestorsAt = (doc: Document, open: ReadonlySet<Element>, x: number, y: number): { readonly hit: Element; readonly ancestors: readonly Element[] } | undefined => {
    const hit = deepAt(doc, x, y);
    if (hit === null) return undefined;
    const ancestors: Element[] = [];
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (open.has(at)) ancestors.push(at);
    }
    return ancestors.length > 0 ? { hit, ancestors } : undefined;
  };
  const hitTopModalIn = (doc: Document, open: ReadonlySet<Element>, dialogs: readonly Element[]): { readonly definite?: Element; readonly nested?: Element } => {
    let nestedCandidate: Element | undefined;
    let nestedConsistent = true;
    const probeAt = (x: number, y: number): Element | undefined => {
      const res = modalAncestorsAt(doc, open, x, y);
      if (res === undefined) return undefined;
      if (res.ancestors.length === 1) return res.ancestors[0];
      const innermost = res.ancestors[0]!;
      if (res.hit === innermost) {
        const rect = elRect(innermost);
        if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return innermost;
      }
      if (nestedCandidate === undefined) nestedCandidate = innermost;
      else if (nestedCandidate !== innermost) nestedConsistent = false;
      return undefined;
    };
    const fromViewport = probeAt(0, 0) ?? probeAt(Math.floor(viewWidth() / 2), Math.floor(viewHeight() / 2));
    if (fromViewport !== undefined) return { definite: fromViewport };
    for (const dialog of dialogs) {
      if (typeof dialog.getBoundingClientRect !== 'function') continue;
      const rect = dialog.getBoundingClientRect();
      const left = Math.max(0, rect.left);
      const topEdge = Math.max(0, rect.top);
      const right = Math.min(viewWidth(), rect.right);
      const bottom = Math.min(viewHeight(), rect.bottom);
      if (right <= left || bottom <= topEdge) continue;
      const hit = probeAt(Math.floor((left + right) / 2), Math.floor((topEdge + bottom) / 2)) ?? probeAt(Math.floor(left + 1), Math.floor(topEdge + 1));
      if (hit !== undefined) return { definite: hit };
    }
    return nestedConsistent && nestedCandidate !== undefined ? { nested: nestedCandidate } : {};
  };
  const topModalIn = (doc: Document, dialogs: readonly Element[]): Element | undefined => {
    if (dialogs.length <= 1) return dialogs[0];
    const open = new Set(dialogs);
    const hit = hitTopModalIn(doc, open, dialogs);
    if (hit.definite !== undefined) return hit.definite;
    let top: Element | undefined;
    let topOrder = 0;
    let complete = true;
    for (const dialog of dialogs) {
      const order = modalOrder?.get(dialog);
      if (order === undefined) {
        complete = false;
        break;
      }
      if (order > topOrder) {
        top = dialog;
        topOrder = order;
      }
    }
    if (complete && top !== undefined) return top;
    let active = doc.activeElement;
    while (active !== null) {
      const inner = shadowOf(active)?.activeElement ?? null;
      if (inner === null) break;
      active = inner;
    }
    const focusedModals: Element[] = [];
    for (let at: Element | null = active; at !== null; at = flatParent(at)) {
      if (open.has(at)) focusedModals.push(at);
    }
    if (focusedModals.length === 1) return focusedModals[0];
    return hit.nested;
  };
  let modalState: { readonly doc: Document; readonly hasModals: boolean; readonly topModal: Element | undefined } | undefined;
  const resolveModalState = (doc: Document): { readonly hasModals: boolean; readonly topModal: Element | undefined } => {
    if (modalState !== undefined && modalState.doc === doc) return modalState;
    const modals = openModalDialogsIn(doc);
    modalState = { doc, hasModals: modals.length > 0, topModal: modals.length > 0 ? topModalIn(doc, modals) : undefined };
    return modalState;
  };
  const isInert = (target: Element): boolean => {
    const { hasModals, topModal } = resolveModalState(ownerDocOf(target));
    for (let at: Element | null = target; at !== null; at = flatParent(at)) {
      if (elHasAttr(at, 'inert') || getComputedStyle(at).getPropertyValue('interactivity') === 'inert') return true;
      if (hasModals) {
        if (topModal !== undefined && at === topModal) return false;
      } else if (elMatches(at, 'dialog:modal')) {
        return false;
      }
    }
    return hasModals;
  };
  const holdsFocus = (target: Element): boolean => {
    const root = rootNodeOf(target);
    return (isDocument(root) || isShadowRoot(root)) && root.activeElement === target;
  };
  const takesOwnInput = (el: Element): boolean => isInput(el) || isTextArea(el) || ['IFRAME', 'FRAME', 'WEBVIEW'].includes(tagOf(el)) || (shadowOf(el)?.activeElement ?? null) !== null;
  const focusInHost = (host: Element): boolean => {
    if (holdsFocus(host)) return true;
    const root = rootNodeOf(host);
    const active = isDocument(root) || isShadowRoot(root) ? root.activeElement : null;
    if (active === null || !isEditableEl(active) || takesOwnInput(active)) return false;
    return editingHost(active) === host;
  };
  const unfocusableHost = (host: Element): boolean => getComputedStyle(host).display === 'contents';
  const focusFrameOf = (target: Element): void => {
    const doc = ownerDocOf(target);
    const view = doc.defaultView ?? window;
    if (view !== view.parent && !doc.hasFocus()) view.focus();
  };
  const keepsInput = (host: Element): boolean => {
    if (focusInHost(host)) return true;
    if (!unfocusableHost(host)) return false;
    const doc = ownerDocOf(host);
    if (!doc.hasFocus()) return false;
    let active = doc.activeElement;
    for (let inner = active === null ? null : shadowOf(active)?.activeElement ?? null; inner !== null; inner = shadowOf(inner)?.activeElement ?? null) active = inner;
    let at = flatParent(host);
    while (at !== null && at !== active) at = flatParent(at);
    if (active !== null && at === null) return false;
    const anchor = doc.getSelection()?.anchorNode ?? null;
    return anchor !== null && host.contains(anchor);
  };
  const optionIndex = (options: readonly HTMLOptionElement[], wanted: WantedOption): number => {
    if (wanted.index !== undefined) return wanted.index >= 0 && wanted.index < options.length ? wanted.index : -1;
    if (wanted.value !== undefined) return options.findIndex((option) => optionValueOf(option) === wanted.value);
    const { label } = wanted;
    if (label === undefined) return -1;
    const normalize = (text: string): string => text.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
    const needle = normalize(label);
    return options.findIndex((option) => normalize(optionLabelOf(option)) === needle);
  };

  const findOption = (select: HTMLSelectElement, wanted: WantedOption): { readonly option: HTMLOptionElement } | Readiness => {
    const options = [...select.options];
    const index = optionIndex(options, wanted);
    const option = options[index];
    if (option === undefined) {
      const byValue = wanted.label !== undefined && options.some((each) => optionValueOf(each) === wanted.label) ? `; an option has the value ${JSON.stringify(wanted.label)}: pass { value: ${JSON.stringify(wanted.label)} }` : '';
      return { ok: false, reason: `no option matches ${JSON.stringify(wanted)}; the options are ${options.map((each) => JSON.stringify(optionLabelOf(each))).join(', ')}${byValue}` };
    }
    if (elMatches(option, ':disabled') || isAriaDisabled(option)) return { ok: false, reason: `option being selected is not enabled: ${JSON.stringify(optionLabelOf(option))} is disabled` };
    return { option };
  };
  const selectReadiness = (element: Element, wanted: WantedOption, shown: boolean): Readiness => {
    if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
    if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
    if (!shown) return { ok: false, reason: 'it is not visible' };
    if (!isSelect(element)) return { ok: false, reason: 'Element is not a <select> element', final: true };
    const found = findOption(element, wanted);
    return 'option' in found ? { ok: true } : found;
  };
  const labelled = (target: Element = live()): Element => {
    const element = widgetOf(target);
    if (elMatches(element, FOLLOW_LABEL_STOPS) || FOLLOW_LABEL_ROLES.has(explicitRole(element)) || isEditableEl(element)) return element;
    const label = elClosest(element, 'label');
    return label !== null && isHtmlEl(label) ? ((label as HTMLLabelElement).control ?? element) : element;
  };
  const editingHost = (target: Element): Element => {
    let host = target;
    if (isEditableEl(target) && !isInput(target) && !isTextArea(target)) {
      const root = ownerDocOf(target).documentElement;
      for (let parent = parentElOf(host); parent?.isContentEditable === true && parent !== root; parent = parentElOf(host)) host = parent;
    }
    return host;
  };
  const fire = (target: Element): void => {
    const NativeEvent = (Object.getPrototypeOf(ownerDocOf(target).createEvent('Event')) as { readonly constructor: typeof Event }).constructor;
    target.dispatchEvent(new NativeEvent('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new NativeEvent('change', { bubbles: true }));
  };
  const hitTestFor = (element: Element, x: number, y: number): Readiness => {
    const hit = deepAt(ownerDocOf(element), x, y);
    if (hit === null) return { ok: false, reason: 'its centre is outside the window' };
    const control = elMatches(element, 'input, textarea, select') || isEditableEl(element) ? element : (elClosest(element, 'button, [role=button], a, [role=link]') ?? element);
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (at === element || at === control) return { ok: true };
    }
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (isLabel(at)) {
        if (at.control === element && isInput(element) && (typeOf(element) === 'checkbox' || typeOf(element) === 'radio')) return { ok: true };
        break;
      }
      if (elMatches(at, INTERACTIVE)) break;
    }
    const hitId = idOf(hit);
    return { ok: false, reason: `another element (${tagOf(hit).toLowerCase()}${hitId === '' ? '' : `#${hitId}`}) would receive the click` };
  };
  const isClippedHiddenCheckbox = (element: Element): element is HTMLInputElement => {
    if (!isInput(element) || (typeOf(element) !== 'checkbox' && typeOf(element) !== 'radio')) return false;
    const own = elRect(element);
    if (own.width <= 0 || own.height <= 0) return true;
    const style = getComputedStyle(element);
    return (
      style.clip === 'rect(0px, 0px, 0px, 0px)' ||
      style.clip === 'rect(0px 0px 0px 0px)' ||
      /^inset\(\s*(?:50%|100%)\s*\)$/.test(style.clipPath ?? '') ||
      (own.width <= 1 && own.height <= 1 && (style.overflow === 'hidden' || style.overflow === 'clip' || style.overflowX === 'hidden' || style.overflowX === 'clip'))
    );
  };
  const visibleLabels = (element: HTMLInputElement): HTMLLabelElement[] => {
    const found: HTMLLabelElement[] = [];
    for (const label of element.labels ?? []) {
      if (!label.checkVisibility({ visibilityProperty: true })) continue;
      const box = label.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) found.push(label);
    }
    return found;
  };
  const verifiedLabelPoint = (element: HTMLInputElement, label: HTMLLabelElement): { readonly x: number; readonly y: number } | null => {
    if (typeof element.ownerDocument.elementFromPoint !== 'function') return null;
    const rect = label.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(viewWidth(), rect.right);
    const bottom = Math.min(viewHeight(), rect.bottom);
    if (right <= left || bottom <= top) return null;
    const width = right - left;
    const height = bottom - top;
    const clampX = (value: number): number => Math.min(Math.floor(right - 0.001), Math.max(Math.ceil(left), Math.round(value)));
    const clampY = (value: number): number => Math.min(Math.floor(bottom - 0.001), Math.max(Math.ceil(top), Math.round(value)));
    const cx = clampX(left + width / 2);
    const cy = clampY(top + height / 2);
    const candidates: readonly (readonly [number, number])[] = [
      [cx, cy],
      [clampX(left + width * 0.25), cy],
      [clampX(left + width * 0.75), cy],
      [clampX(left + 2), cy],
      [clampX(right - 2), cy],
      [cx, clampY(top + 2)],
      [cx, clampY(bottom - 2)],
    ];
    const seen = new Set<string>();
    for (const [x, y] of candidates) {
      const key = `${x},${y}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (hitTestFor(element, x, y).ok) return { x, y };
    }
    return null;
  };
  const pixel = (low: number, high: number): number => {
    const middle = low + (high - low) / 2;
    const rounded = Math.round(middle);
    if (rounded >= low && rounded < high) return rounded;
    const floored = Math.floor(middle);
    return floored >= low ? floored : rounded;
  };
  const ownPointReachable = (element: HTMLInputElement, own: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): boolean => {
    if (typeof element.ownerDocument.elementFromPoint !== 'function') return false;
    const left = Math.max(0, own.x);
    const top = Math.max(0, own.y);
    const right = Math.min(viewWidth(), own.x + own.width);
    const bottom = Math.min(viewHeight(), own.y + own.height);
    if (right <= left || bottom <= top) return false;
    return hitTestFor(element, pixel(left, right), pixel(top, bottom)).ok;
  };
  const labelFallback = (element: HTMLInputElement): { readonly label: HTMLLabelElement; readonly point: { readonly x: number; readonly y: number } | null } | null => {
    const labels = visibleLabels(element);
    if (labels.length === 0) return null;
    for (const label of labels) {
      const point = verifiedLabelPoint(element, label);
      if (point !== null) return { label, point };
    }
    return { label: labels[0]!, point: null };
  };
  const drawingLabel = (element: Element): Element | null => {
    if (!isClippedHiddenCheckbox(element)) return null;
    const own = ops.box();
    if (own !== null && ownPointReachable(element, own)) return null;
    return labelFallback(element)?.label ?? null;
  };
  const contained = (style: CSSStyleDeclaration): boolean =>
    style.contain !== 'none' || (style.containerType ?? 'normal').split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');
  const bodyGivesOverflow = (rootStyle: CSSStyleDeclaration, bodyStyle: CSSStyleDeclaration): boolean =>
    rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible' && !contained(rootStyle) && !contained(bodyStyle);
  const holdsFixed = (style: CSSStyleDeclaration): boolean => {
    const changes = style.willChange.split(',').map((change) => change.trim());
    if ([style.filter, style.backdropFilter].some((value) => value !== 'none') || changes.some((change) => change === 'filter' || change === 'backdrop-filter')) return true;
    if (style.display === 'inline') return false;
    return [style.transform, style.translate, style.rotate, style.scale, style.perspective].some((value) => value !== 'none') ||
      /layout|paint|strict|content/.test(style.contain) ||
      changes.some((change) => ['transform', 'translate', 'rotate', 'scale', 'perspective'].includes(change)) ||
      style.contentVisibility !== 'visible';
  };
  const containsFrom = (position: string, style: CSSStyleDeclaration): boolean => (position === 'fixed' ? holdsFixed(style) : position !== 'absolute' || style.position !== 'static');
  const clippingAncestors = (target: Element): ReadonlyArray<readonly [Element, CSSStyleDeclaration]> => {
    const found: Array<readonly [Element, CSSStyleDeclaration]> = [];
    let position = getComputedStyle(target).position;
    for (let parent = inTopLayer(target) ? null : flatParent(target); parent !== null; parent = inTopLayer(parent) ? null : flatParent(parent)) {
      const style = getComputedStyle(parent);
      if (style.display === 'contents' || !containsFrom(position, style)) continue;
      position = style.position;
      found.push([parent, style]);
    }
    return found;
  };
  const clippedRect = (
    target: Element,
    box: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number },
    within?: Element | null,
    padded = false,
  ): { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number } => {
    const inView = within === undefined || within === null;
    let left = inView ? Math.max(0, box.left) : box.left;
    let top = inView ? Math.max(0, box.top) : box.top;
    let right = inView ? Math.min(viewWidth(), box.right) : box.right;
    let bottom = inView ? Math.min(viewHeight(), box.bottom) : box.bottom;
    const clip = (parent: Element, style: CSSStyleDeclaration, scroller = false): void => {
      const viewportOwned = parent === document.documentElement || (parent === document.body && !scroller);
      if (viewportOwned || style.overflow === 'visible' || style.display === 'inline') return;
      if (isSvgEl(parent) && parent.ownerSVGElement !== null && tagOf(parent) !== 'foreignObject') return;
      const inner = elRect(parent);
      const zoom = cssZoomOf(parent);
      const transform = transformOf(parent);
      const margin = style.getPropertyValue('overflow-clip-margin');
      const visualBox = /content-box|border-box/.exec(margin)?.[0];
      const outset = (Number(/(-?[\d.]+)px/.exec(margin)?.[1]) || 0) * zoom;
      const px = (value: string): number => Math.round((Number.parseFloat(value) || 0) * zoom * 64) / 64;
      const visualOutset = (border: number, padding: number): number => {
        if (visualBox === 'border-box') return border + outset;
        if (visualBox === 'content-box') return outset - padding;
        return outset;
      };
      const { offsetWidth, offsetHeight } = parent instanceof HTMLElement ? parent : { offsetWidth: 0, offsetHeight: 0 };
      const span = (low: number, size: number, offset: number, client: number, clientLow: number, overflow: string, edges: readonly string[], snap: readonly string[]): readonly [number, number] => {
        const [borderLow = 0, borderHigh = 0, paddingLow = 0, paddingHigh = 0] = edges.map(px);
        const scale = transform === 'scaled' && offset > 0 ? size / (offset * zoom) : 1;
        const rotated = transform === 'turned';
        const gutter = (offset - client) * zoom - borderLow - borderHigh;
        const lowGutter = clientLow * zoom - borderLow > zoom ? Math.min(gutter, clientLow * zoom - borderLow) : 0;
        const farGutter = gutter - lowGutter;
        const farInset = farGutter > zoom ? borderHigh + farGutter : borderHigh;
        const start = rotated ? low : low + (borderLow + lowGutter) * scale;
        const end = rotated ? low + size : low + size - farInset * scale;
        if (overflow === 'clip') return [start - visualOutset(borderLow, paddingLow) * scale, end + visualOutset(borderHigh, paddingHigh) * scale];
        if (!padded) return [start, end];
        const [snapLow = 0, snapHigh = 0] = snap.map((value) => (value.endsWith('%') ? ((end - start) * Number.parseFloat(value)) / 100 : px(value) * scale));
        return [start + snapLow, end - snapHigh];
      };
      if (style.overflowX !== 'visible') {
        const [start, end] = span(inner.left, inner.width, offsetWidth, parent.clientWidth, parent.clientLeft, style.overflowX, [style.borderLeftWidth, style.borderRightWidth, style.paddingLeft, style.paddingRight], [style.scrollPaddingLeft, style.scrollPaddingRight]);
        left = Math.max(left, start);
        right = Math.min(right, end);
      }
      if (style.overflowY !== 'visible') {
        const [start, end] = span(inner.top, inner.height, offsetHeight, parent.clientHeight, parent.clientTop, style.overflowY, [style.borderTopWidth, style.borderBottomWidth, style.paddingTop, style.paddingBottom], [style.scrollPaddingTop, style.scrollPaddingBottom]);
        top = Math.max(top, start);
        bottom = Math.min(bottom, end);
      }
    };
    if (within !== undefined) {
      if (within !== null) clip(within, getComputedStyle(within), true);
      return { left, top, right, bottom };
    }
    for (const [parent, style] of clippingAncestors(target)) clip(parent, style);
    return { left, top, right, bottom };
  };
  const scrollChain = (target: Element): Element[] => {
    const chain: Element[] = [];
    const doc = ownerDocOf(target);
    const root = doc.scrollingElement;
    let position = getComputedStyle(target).position;
    for (let parent = inTopLayer(target) ? null : flatParent(target); parent !== null; parent = inTopLayer(parent) ? null : flatParent(parent)) {
      if (parent === doc.documentElement) break;
      const style = getComputedStyle(parent);
      if (style.display === 'contents' || !containsFrom(position, style)) continue;
      position = style.position;
      if (parent === root || (parent === doc.body && bodyGivesOverflow(getComputedStyle(doc.documentElement), style))) continue;
      if ([style.overflowX, style.overflowY].some((overflow) => overflow !== 'visible' && overflow !== 'clip')) chain.push(parent);
    }
    return root === null ? chain : [...chain, root];
  };
  const intersection = (
    target: Element,
    box: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number; readonly width: number; readonly height: number } = elRect(target),
  ): { readonly intersects: boolean; readonly ratio: number } => {
    if (box.width <= 0 || box.height <= 0) return { intersects: false, ratio: 0 };
    const { left, top, right, bottom } = clippedRect(target, box);
    const inside = Math.max(0, right - left) * Math.max(0, bottom - top);
    const ratio = Math.min(1, inside / (box.width * box.height));
    return { intersects: inside > 0, ratio };
  };
  const inTopLayer = (element: Element): boolean => [':popover-open', ':modal', ':fullscreen'].some((selector) => {
    try {
      return elMatches(element, selector);
    } catch {
      return false;
    }
  });
  const visible = (element: Element): boolean => {
    const style = getComputedStyle(element);
    if (style.display === 'contents') {
      const doc = ownerDocOf(element);
      const hasVisibleIn = (container: Element | ShadowRoot, inheritedVisibility: string): boolean => {
        const assigned = container instanceof HTMLSlotElement ? container.assignedNodes() : [];
        const nodes: readonly Node[] = assigned.length > 0 ? assigned : Array.from(childNodesOf(container));
        for (const child of nodes) {
          if (child instanceof Element && visible(child)) return true;
          if (child.nodeType !== 3 || inheritedVisibility !== 'visible') continue;
          const range = doc.createRange();
          range.selectNode(child);
          const box = range.getBoundingClientRect();
          if (box.width > 0 && box.height > 0) return true;
        }
        return false;
      };
      const shadow = shadowOf(element);
      return shadow !== null ? hasVisibleIn(shadow, style.visibility) : hasVisibleIn(element, style.visibility);
    }
    if (!elCheckVisible(element)) return false;
    const box = elRect(element);
    return box.width > 0 && box.height > 0;
  };
  const scrollContainer = (start: Element, vertical: boolean, fromCenter: boolean): Element | null => {
    const doc = ownerDocOf(start);
    const view = doc.defaultView ?? window;
    const scrolling = doc.scrollingElement ?? doc.documentElement;
    const overflowOf = (style: CSSStyleDeclaration): string => (vertical ? style.overflowY : style.overflowX);

    const rootStyle = view.getComputedStyle(doc.documentElement);
    const bodyStyle = doc.body === null ? undefined : view.getComputedStyle(doc.body);
    const bodyGives = bodyStyle !== undefined && bodyGivesOverflow(rootStyle, bodyStyle);
    const viewportScrolls = (): boolean => {
      const overflow = overflowOf(bodyGives && bodyStyle !== undefined ? bodyStyle : rootStyle);
      return overflow !== 'hidden' && overflow !== 'clip';
    };
    const scrolls = (element: Element): boolean => {
      const room = vertical ? element.scrollHeight - element.clientHeight : element.scrollWidth - element.clientWidth;
      if (room < 1) return false;
      if (element === scrolling) return viewportScrolls();
      if (element === doc.body && bodyGives) return false;
      const overflow = overflowOf(view.getComputedStyle(element));
      return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
    };
    let from: Element | null = start;
    if (fromCenter && scrolls(scrolling)) return scrolling;
    if (fromCenter) from = deepAt(doc, viewWidth() / 2, viewHeight() / 2);
    for (let element = from; element !== null; element = flatParent(element)) {
      if (scrolls(element)) return element;
      if (element === scrolling) break;
    }
    return scrolls(scrolling) ? scrolling : null;
  };
  const smoothChain = (start: Element): boolean => {
    for (let at: Element | null = start; at !== null; at = flatParent(at)) if (getComputedStyle(at).scrollBehavior === 'smooth') return true;
    return false;
  };
  const scrollsSmoothly = (target: Element): boolean => {
    if (smoothChain(target)) return true;
    for (let view: Window = ownerDocOf(target).defaultView ?? window; view !== view.parent; view = view.parent) {
      const frame = view.frameElement;
      if (frame === null || smoothChain(frame)) return true;
    }
    return false;
  };
  let scrolled = false;
  const scroll = (target: Element, block: ScrollLogicalPosition, before = elRect(target), inline = block, container: 'all' | 'nearest' = 'all'): void => {
    const options: ScrollIntoViewOptions & { readonly container: 'all' | 'nearest' } = { block, inline, behavior: 'instant', container };
    rawScrollIntoView.call(target, options);
    const after = elRect(target);
    scrolled = before.left !== after.left || before.top !== after.top;
  };
  const aim = (
    box: NonNullable<ReturnType<NodeOps['box']>>,
    within?: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number },
  ): ActionableProbe => {
    const area = within ?? { left: 0, top: 0, right: viewWidth(), bottom: viewHeight() };
    const left = Math.max(area.left, box.x);
    const top = Math.max(area.top, box.y);
    const right = Math.min(area.right, box.x + box.width);
    const bottom = Math.min(area.bottom, box.y + box.height);
    if (right <= left || bottom <= top) return { ok: false, reason: 'it is outside the viewport', outside: true };
    const centre = { x: left + (right - left) / 2, y: top + (bottom - top) / 2 };
    const hit = ops.hitTest(centre.x, centre.y);
    const shown = !hit.ok && within === undefined ? clippedRect(live(), { left, top, right, bottom }) : null;
    if (shown !== null && shown.right > shown.left && shown.bottom > shown.top) {
      const inside = { x: shown.left + (shown.right - shown.left) / 2, y: shown.top + (shown.bottom - shown.top) / 2 };
      if (ops.hitTest(inside.x, inside.y).ok) return { ok: true, point: inside, ownBox: ops.box() };
    }
    if (!hit.ok) return { ok: false, reason: hit.reason, covered: true, ...(isSvgEl(live()) || turned(live()) ? { turned: { width: viewWidth(), height: viewHeight() } } : {}) };
    return { ok: true, point: centre, ownBox: ops.box() };
  };
  const turned = (element: Element): boolean => transformOf(element) === 'turned';
  const wheelAim = (aimed: ActionableProbe & { readonly ok: true }, box: NonNullable<ReturnType<NodeOps['box']>>, vertical: boolean): ActionableProbe => {
    const element = live();
    const scrollsAlong = (at: Element): boolean => {
      const range = vertical ? at.scrollHeight - at.clientHeight : at.scrollWidth - at.clientWidth;
      if (range < 1) return false;
      const style = getComputedStyle(at);
      return /auto|scroll|overlay/.test(vertical ? style.overflowY : style.overflowX);
    };
    const doc = ownerDocOf(element);
    if (element === doc.scrollingElement || !scrollsAlong(element)) return aimed;
    const reaches = (x: number, y: number): boolean => {
      if (!ops.hitTest(x, y).ok) return false;
      for (let at = deepAt(doc, x, y); at !== null && at !== element; at = flatParent(at)) {
        if (scrollsAlong(at)) return false;
      }
      return true;
    };
    if (reaches(aimed.point.x, aimed.point.y)) return aimed;
    const left = Math.max(0, box.x);
    const top = Math.max(0, box.y);
    const right = Math.min(viewWidth(), box.x + box.width);
    const bottom = Math.min(viewHeight(), box.y + box.height);
    const along = (low: number, high: number): number[] => {
      const span = high - low;
      const inset = Math.min(2, span / 2);
      return [...[0.5, 0.25, 0.75, 0.05, 0.95].map((share) => low + span * share), low + inset, high - 1 - inset].map(Math.floor);
    };
    const offCentre = (x: number, y: number): number =>
      Math.hypot((x - (left + right) / 2) / (right - left), (y - (top + bottom) / 2) / (bottom - top));
    const candidates = along(left, right).flatMap((x) => along(top, bottom).map((y) => ({ x, y })))
      .toSorted((a, b) => offCentre(a.x, a.y) - offCentre(b.x, b.y));
    for (const point of candidates) {
      if (reaches(point.x, point.y)) return { ...aimed, point };
    }
    return aimed;
  };
  const validateDirectValue = (
    element: HTMLInputElement,
    value: string,
  ): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string; readonly final?: true } => {
    const type = typeOf(element);
    if (!SET_VALUE_TYPES.has(type)) return { ok: false, reason: `Input of type ${JSON.stringify(type)} cannot be filled`, final: true };
    return { ok: true, value: value.trim() };
  };
  const ops: NodeOps = {
    followLabel() {
      const control = labelled();
      return control === owner ? null : control;
    },
    checkControlEnabled() {
      return isDisabled(labelled()) ? { ok: false, reason: 'the control its label names is disabled' } : { ok: true };
    },
    readCheckedAsLeft() {
      return owner !== null && isInput(owner) && (typeOf(owner) === 'checkbox' || typeOf(owner) === 'radio') ? checkedOf(owner) : null;
    },

    checkVisible() {
      const element = live();
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (!visible(element)) return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    checkConnected() {
      live();
      return { ok: true };
    },
    checkFrameOwner(inert) {
      const element = live();
      if (inert && isInert(element)) return { ok: false, reason: 'the frame it is in is inert (a modal or the app blocks it)' };
      if (!visible(element)) return { ok: false, reason: 'the frame it is in is not visible' };
      const style = getComputedStyle(element);
      const padX = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
      const padY = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
      if (element.clientWidth - padX <= 0 || element.clientHeight - padY <= 0) {
        return { ok: false, reason: 'the frame it is in is not visible' };
      }
      return { ok: true };
    },
    checkEnabled(enabled) {
      const element = live();
      if (enabled && isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      const style = getComputedStyle(element);
      if (style.visibility !== 'visible' && (style.display !== 'contents' || !visible(element))) return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    hitTest(x, y) {
      return hitTestFor(live(), x, y);
    },
    scrollIntoView(block = 'center') {
      const element = live();
      const subject = drawingLabel(element) ?? element;
      if (clientRectsOf(subject).length === 0 && getComputedStyle(subject).display === 'contents') {
        const first = firstRenderedContent(subject);
        if (first?.kind === 'text') {
          scrollBoxIntoView(subject, first.box, block, true);
          return;
        }
      }
      const target = laidOut(subject);
      scroll(target, block);
    },
    focus(resetSelection = false) {
      const target = live();
      const wasFocused = holdsFocus(target);
      const prevRoot = rootNodeOf(target);
      const prevActive = isDocument(prevRoot) || isShadowRoot(prevRoot) ? prevRoot.activeElement : ownerDocOf(target).activeElement;
      if (isEditableEl(target) && !wasFocused && prevActive !== null && isHtmlSvgOrMathEl(prevActive)) {
        prevActive.blur();
      }
      const hasCustomFocus = (globalThis as Record<symbol, ((el: Element) => boolean) | undefined>)[Symbol.for('e2e.hasCustomFocus')];
      if (isHtmlEl(target) && hasCustomFocus?.(target) === true) {
        return resetSelection && !wasFocused && isInput(target) ? 'customReset' : 'custom';
      }
      const caretToEnd = !resetSelection && !wasFocused;
      if (caretToEnd && (isInput(target) || isTextArea(target)) && target.selectionStart !== null) {
        const end = target.value.length;
        if (target.selectionStart !== end || target.selectionEnd !== end) target.setSelectionRange(end, end);
      }
      let took = false;
      const onFocus = (event: Event): void => {
        if (event.target === target) took = true;
      };
      prevRoot.addEventListener('focus', onFocus, true);
      if (isHtmlSvgOrMathEl(target)) {
        target.focus();
        target.focus();
      }
      prevRoot.removeEventListener('focus', onFocus, true);
      if (holdsFocus(target)) {
        focusFrameOf(target);
        if (resetSelection && !wasFocused && isInput(target)) {
          try {
            target.setSelectionRange(0, 0);
          } catch {
          }
        } else if (caretToEnd && isEditableEl(target) && !isInput(target) && !isTextArea(target)) {
          const doc = ownerDocOf(target);
          const selection = doc.getSelection();
          const anchor = selection?.anchorNode ?? null;
          if (selection === null || (!selection.isCollapsed && anchor !== null && target.contains(anchor))) return 'held';
          const walker = doc.createTreeWalker(target, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
            acceptNode: (at: Node) => {
              if (at.parentElement?.isContentEditable !== true) return NodeFilter.FILTER_REJECT;
              if (at.nodeType === Node.TEXT_NODE) return /\S/.test((at as Text).data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
              return tagOf(at as Element) === 'BR' || !isEditableEl(at as Element) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
            },
          });
          let last: Node | null = null;
          for (let at = walker.nextNode(); at !== null; at = walker.nextNode()) last = at;
          const parent = last?.parentNode ?? null;
          if (last === null || parent === null) {
            selection.selectAllChildren(target);
            selection.collapseToEnd();
          } else if (last.nodeType === Node.TEXT_NODE) {
            selection.collapse(last, (last as Text).data.length);
          } else {
            const index = [...childNodesOf(parent)].indexOf(last as ChildNode);
            selection.collapse(parent, tagOf(last as Element) === 'BR' ? index : index + 1);
          }
        }
        return 'held';
      }
      const root = rootNodeOf(target);
      const active = isDocument(root) || isShadowRoot(root) ? root.activeElement : null;
      if (took && active !== null && target.contains(active)) return 'held';
      return took ? 'moved' : 'none';
    },
    blur() {
      const target = live();
      if (isHtmlEl(target)) HTMLElement.prototype.blur.call(target);
      else if (isSvgEl(target)) SVGElement.prototype.blur.call(target);
      else if (isMathEl(target)) MathMLElement.prototype.blur.call(target);
    },
    checkEditable() {
      const element = labelled();
      const type = typeOf(element);
      const field = isTextArea(element) || (isInput(element) && (TEXT_INPUT_TYPES.has(type) || SET_VALUE_TYPES.has(type))) ? element : undefined;
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      const readOnly = (at: Element): boolean =>
        elGetAttr(at, 'aria-readonly')?.toLowerCase() === 'true' &&
        readSemanticsFunction(at, { testIdAttribute: '', secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'node' } }).states.readonly === true;
      if (field !== undefined ? readOnlyOf(field) : readOnly(element)) return { ok: false, reason: 'it is read-only' };
      if (!visible(element)) return { ok: false, reason: 'it is not visible' };
      if (isInput(element) && field === undefined) return { ok: false, reason: `Input of type ${JSON.stringify(type)} cannot be filled`, final: true };
      if (field === undefined && !isEditableEl(element)) return { ok: false, reason: 'Element is not an <input>, <textarea> or [contenteditable] element', final: true };
      return { ok: true };
    },
    selectContents(allowUnfocusable) {
      const target = live();
      const host = editingHost(target);
      const doc = ownerDocOf(target);
      const field = isInput(target) || isTextArea(target);
      let took = false;
      const onFocus = (): void => {
        took = true;
      };
      host.addEventListener('focus', onFocus, { once: true });
      if (isTextArea(target)) {
        target.selectionStart = 0;
        target.selectionEnd = textAreaValueOf(target).length;
      } else if (isInput(target)) {
        target.select();
      }
      if (isHtmlEl(host)) host.focus();
      host.removeEventListener('focus', onFocus);
      const swapped = !target.isConnected && doc.activeElement !== null && doc.activeElement !== doc.body;
      if (took && swapped) {
        if (host === target) return 'replaced';
        live();
      }
      live(false);
      const selectsUnfocused = allowUnfocusable && !field && !took && unfocusableHost(host);
      if (!focusInHost(host) && !selectsUnfocused) return 'lostFocus';
      if (field) return 'held';
      if (!focusInHost(host)) (doc.defaultView ?? window).focus();
      else focusFrameOf(host);
      const range = doc.createRange();
      range.selectNodeContents(target);
      const selection = doc.getSelection();
      selection?.setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset);
      return keepsInput(host) ? 'held' : 'lostFocus';
    },
    readChecked() {
      const target = live();
      if (isInput(target) && (typeOf(target) === 'checkbox' || typeOf(target) === 'radio')) return checkedOf(target);
      const role = explicitRole(target) || (isHtmlEl(target) && tagOf(target).toLowerCase() === 'option' ? 'option' : '');
      if (!CHECKED_ROLES.has(role)) return null;
      const aria = elGetAttr(target, 'aria-checked')?.toLowerCase();
      return aria === 'true';
    },
    checkSelect(wanted) {
      const matched = live();
      return selectReadiness(labelled(matched), wanted, visible(matched));
    },
    selectOption(wanted) {
      const element = labelled();
      const ready = selectReadiness(element, wanted, true);
      if (!ready.ok) return ready;
      if (!isSelect(element)) return { ok: false, reason: 'Element is not a <select> element', final: true };
      const found = findOption(element, wanted);
      if (!('option' in found)) return found;
      if (rawSetSelectedIndex !== undefined) rawSetSelectedIndex.call(element, -1);
      else element.selectedIndex = -1;
      if (rawSetOptionSelected !== undefined) rawSetOptionSelected.call(found.option, true);
      else found.option.selected = true;
      fire(element);
      return { ok: true };
    },
    fileInputKind() {
      const input = owner instanceof HTMLInputElement ? owner : null;
      return { directory: input?.webkitdirectory === true, multiple: input?.multiple === true };
    },
    clearFiles(inDocument = true) {
      const input = fileInput(inDocument);
      setFilesOf(input, new globalThis.DataTransfer().files);
      fire(input);
    },
    setFiles(files, inDocument = true, fireEvents = true) {
      const input = fileInput(inDocument);
      if (files.length > 1 && !input.multiple && !input.webkitdirectory) throw new Error('Non-multiple file input can only accept single file');
      const transfer = new globalThis.DataTransfer();
      const attached: AttachedFile[] = [];
      const stamped: File[] = [];
      for (const file of files) {
        const entry = new globalThis.File(
          [globalThis.Uint8Array.from(globalThis.atob(file.base64), (character) => character.charCodeAt(0))],
          file.name,
          { type: file.mimeType, ...(file.lastModified === undefined ? {} : { lastModified: file.lastModified }) },
        );
        if (fireEvents && file.relativePath !== undefined) {
          Object.defineProperty(entry, 'webkitRelativePath', { value: file.relativePath, enumerable: true, configurable: true });
          stamped.push(entry);
        }
        transfer.items.add(entry);
        attached.push({ name: entry.name, size: entry.size, type: entry.type, lastModified: entry.lastModified, relativePath: file.relativePath ?? '' });
      }
      const selection = transfer.files;
      setFilesOf(input, selection);
      if (!fireEvents) {
        pendingUploads().set(input, { files: selection, length: selection.length });
        return attached;
      }
      if (stamped.length > 0) retainedUploads().set(selection, stamped).set(input, selection);
      fire(input);
      return undefined;
    },
    fireInputEvents(inDocument = true) {
      const pending = pendingUploads();
      try {
        const input = fileInput(inDocument);
        const expected = pending.get(input);
        if (expected === undefined || input.files !== expected.files || expected.files.length !== expected.length) return false;
        fire(input);
        return true;
      } finally {
        if (owner instanceof HTMLInputElement) pending.delete(owner);
      }
    },
    isNativeRadio() {
      const target = live();
      return isInput(target) && typeOf(target) === 'radio';
    },
    viewportIntersection() {
      return intersection(live());
    },
    box() {
      return firstContentArea(live());
    },
    watchPointer() {
      const element = live();
      const watches = pointerWatches();
      watches.get(element)?.stop();
      const types = ['pointerover', 'pointermove'];
      const label = drawingLabel(element);
      const subjects = label === null ? [element] : [element, label];
      const watch = {
        reached: false,
        stop: () => {
          for (const subject of subjects) for (const type of types) EventTarget.prototype.removeEventListener.call(subject, type, record, true);
        },
      };
      const record = (event: Event): void => {
        if (!event.isTrusted) return;
        watch.reached = true;
        watch.stop();
      };
      for (const subject of subjects) for (const type of types) EventTarget.prototype.addEventListener.call(subject, type, record, true);
      watches.set(element, watch);
      return element;
    },
    pointerReached() {
      const watches = pointerWatches();
      const watch = owner === null ? undefined : watches.get(owner);
      watch?.stop();
      if (owner !== null) watches.delete(owner);
      const connected = owner?.isConnected === true;
      return { reached: watch?.reached === true, connected, box: connected ? ops.box() : null };
    },
    watchTouch() {
      const element = live();
      const watches = touchWatches();
      watches.get(element)?.stop();
      const view = ownerDocOf(element).defaultView ?? globalThis;
      const types = ['pointerdown', 'touchstart', 'pointerup', 'touchend', 'pointercancel', 'touchcancel', 'mousedown', 'mouseup', 'click'];
      const settles = ['pointerdown', 'touchstart', 'pointerup', 'touchend'];
      const started = new Set<string>();
      let at: { readonly clientX: number; readonly clientY: number } | undefined;
      let movedAside = false;
      const watch: { landing: TouchLanding; readonly stop: () => void } = {
        landing: 'unseen',
        stop: () => {
          for (const type of types) EventTarget.prototype.removeEventListener.call(view, type, record, true);
          for (const type of settles) EventTarget.prototype.removeEventListener.call(view, type, settled);
        },
      };
      const hits = (point: { readonly clientX: number; readonly clientY: number }): boolean => hitTestFor(element, point.clientX, point.clientY).ok;
      const block = (event: Event): void => {
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      const record = (event: Event): void => {
        if (!event.isTrusted) return;
        const { type } = event;
        if (type === 'pointerdown' || type === 'touchstart') {
          if (started.has(type)) {
            watch.stop();
            return;
          }
          started.add(type);
          if (watch.landing === 'unseen') {
            at = type === 'pointerdown' ? (event as PointerEvent) : (event as TouchEvent).touches[0];
            if (at !== undefined) watch.landing = hits(at) ? 'touched' : 'missed';
          }
          if (watch.landing === 'missed') block(event);
          return;
        }
        if (watch.landing === 'missed') {
          block(event);
          if (type === 'touchend' || type === 'touchcancel') watch.stop();
          return;
        }
        if (watch.landing !== 'touched' && watch.landing !== 'clickMissed') return;
        if (type === 'pointerup' && at !== undefined && !hits(at)) movedAside = true;
        if (type !== 'mousedown' && type !== 'mouseup' && type !== 'click') return;
        if (watch.landing === 'touched') watch.landing = hits(event as MouseEvent) ? 'clicked' : 'clickMissed';
        if (watch.landing !== 'clickMissed') {
          watch.stop();
          return;
        }
        block(event);
        if (type === 'click') watch.stop();
      };
      const settled = (event: Event): void => {
        if (!event.isTrusted || watch.landing !== 'touched' || at === undefined || movedAside) return;
        if (!hits(at)) watch.stop();
      };
      for (const type of types) EventTarget.prototype.addEventListener.call(view, type, record, { capture: true, passive: false });
      for (const type of settles) EventTarget.prototype.addEventListener.call(view, type, settled, { passive: false });
      watches.set(element, watch);
      return element;
    },
    touchLanded() {
      return (owner === null ? undefined : touchWatches().get(owner))?.landing ?? 'unseen';
    },
    unwatchTouch() {
      const watches = touchWatches();
      const watch = owner === null ? undefined : watches.get(owner);
      watch?.stop();
      if (owner !== null) watches.delete(owner);
      return watch?.landing ?? 'unseen';
    },
    guardPress() {
      const element = live();
      const view = ownerDocOf(element).defaultView ?? window;
      const guards = pressGuards();
      guards.get(element)?.stop();
      const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu'];
      const moves = ['pointermove', 'mousemove'];
      const readiness = (): Readiness => (isNativelyDisabled(labelled(element)) ? { ok: false, reason: 'it is disabled' } : ops.checkEnabled(false));
      let enabled = readiness();
      const guard: { verdict: Readiness | undefined; blocked: number; readonly stop: () => void } = {
        verdict: undefined,
        blocked: 0,
        stop: () => {
          for (const target of [view, element]) for (const type of moves) EventTarget.prototype.removeEventListener.call(target, type, approach);
          for (const type of types) EventTarget.prototype.removeEventListener.call(view, type, judge, true);
        },
      };
      const approach = (event: Event): void => {
        if (event.isTrusted && guard.verdict === undefined && element.isConnected) enabled = readiness();
      };
      const judge = (event: Event): void => {
        if (!event.isTrusted) return;
        if (guard.verdict === undefined) {
          const { clientX, clientY } = event as MouseEvent;
          const ready = element.isConnected ? enabled : { ok: false as const, reason: 'it left the document' };
          guard.verdict = ready.ok && !event.composedPath().includes(element) ? hitTestFor(element, clientX, clientY) : ready;
        }
        if (guard.verdict.ok) return;
        if (event.type === 'pointerdown' || event.type === 'pointerup') guard.blocked += 1;
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      for (const target of [view, element]) for (const type of moves) EventTarget.prototype.addEventListener.call(target, type, approach);
      for (const type of types) EventTarget.prototype.addEventListener.call(view, type, judge, true);
      guards.set(element, guard);
      return element;
    },
    pressGuarded() {
      const guards = pressGuards();
      const guard = owner === null ? undefined : guards.get(owner);
      guard?.stop();
      if (owner !== null) guards.delete(owner);
      return { ...(guard?.verdict ?? { ok: true }), blocked: guard?.blocked ?? 0 };
    },
    startsHtmlDrag(x, y) {
      const element = live();
      const doc = ownerDocOf(element);
      const hit = deepAt(doc, x, y) ?? element;
      for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
        const drag = getComputedStyle(at).getPropertyValue('-webkit-user-drag');
        if (drag === 'element' || (drag !== 'none' && (at as HTMLElement).draggable === true)) return true;
      }
      const selection = doc.getSelection();
      return selection !== null && !selection.isCollapsed && selection.containsNode(hit, true);
    },
    dragTargetPreview() {
      const element = live();
      const own = ops.box();
      if (own !== null) return { box: own, view: intersection(element) };
      const content = contentsBox(element);
      if (content === null) return { box: null, view: { intersects: false, ratio: 0 } };
      const rendered = firstRenderedContent(element);
      const anchor = rendered !== null && rendered.kind === 'element' ? rendered.element : element;
      return {
        box: content,
        view: intersection(anchor, {
          left: content.x,
          top: content.y,
          right: content.x + content.width,
          bottom: content.y + content.height,
          width: content.width,
          height: content.height,
        }),
      };
    },
    async stableBox(wait = true) {
      const element = live();
      const steady = elMatches(element, 'input, textarea, select') || isEditableEl(element)
        ? element
        : elClosest(element, 'button, [role=button], [role=checkbox], [role=radio]') ?? element;
      const read = () => {
        const ownBox = ops.box() ?? contentsBox(element);
        if (!isClippedHiddenCheckbox(element)) {
          if (ownBox === null) return null;
          const { left, top, width, height } = elRect(steady);
          return { own: ownBox, point: null, left, top, width, height };
        }
        if (ownBox !== null && ownPointReachable(element, ownBox)) {
          const { left, top, width, height } = elRect(element);
          return { own: ownBox, point: null, left, top, width, height };
        }
        const fallback = labelFallback(element);
        if (fallback !== null) {
          const { left, top, width, height } = elRect(fallback.label);
          return { own: null, point: fallback.point, left, top, width, height };
        }
        if (ownBox === null) return null;
        const { left, top, width, height } = elRect(element);
        return { own: ownBox, point: null, left, top, width, height };
      };
      const initial = read();
      if (initial === null) return { box: null, moving: false };
      const boxOf = (at: NonNullable<typeof initial>, moving: boolean): Awaited<ReturnType<NodeOps['stableBox']>> => {
        if (at.own !== null) return { box: at.own, moving };
        const aimX = at.point?.x ?? Math.round(at.left + at.width / 2);
        const aimY = at.point?.y ?? Math.round(at.top + at.height / 2);
        return { box: { x: aimX - 0.5, y: aimY - 0.5, width: 1, height: 1 }, moving };
      };
      if (!wait) return boxOf(initial, false);
      const animationsOf = (el: Element): readonly Animation[] => (rawGetAnimations !== undefined ? rawGetAnimations.call(el) : []);
      const animated = (now = false): boolean => {
        for (let at: Element | null = steady; at !== null; at = flatParent(at)) {
          if (animationsOf(at).some((animation) => (animation.pending || animation.playState === 'running') && mayAffectGeometry(animation, now))) return true;
        }
        return false;
      };
      const pendingAnimation = (): boolean => {
        if (document.visibilityState === 'hidden') return false;
        for (let at: Element | null = steady; at !== null; at = flatParent(at)) {
          if (animationsOf(at).some((animation) => animation.playState === 'running' && animation.pending && animation.timeline !== null && animation.timeline.currentTime !== null && mayAffectGeometry(animation))) return true;
        }
        return false;
      };
      const needsTwoFrames = scrolled || initial.own === null || animated();
      const scriptless = document.visibilityState !== 'hidden' && matchMedia('(scripting: none)').matches;
      const frame = async (): Promise<boolean> => {
        if (document.visibilityState === 'hidden' || scriptless) return false;
        const clock = Reflect.get(window, '__pwClock') as ClockHost['__pwClock'];
        const native = clock?.builtins ?? window;
        const rendered = await new Promise<boolean>((resolve) => {
          const timer = native.setTimeout(() => {
            native.cancelAnimationFrame(request);
            resolve(false);
          }, 100);
          const request = native.requestAnimationFrame(() => {
            native.clearTimeout(timer);
            resolve(true);
          });
        });
        if (performance.dispatchEvent(new Event(`${FRAME_CHANNEL}:frame`, { cancelable: true }))) return rendered;
        await new Promise<void>((resolve) => {
          const framed = `${FRAME_CHANNEL}:framed`;
          const waiting = Symbol.for('e2e.frameWaits');
          const world = globalThis as Record<symbol, number | undefined>;
          world[waiting] = (world[waiting] ?? 0) + 1;
          const finish = (): void => {
            native.clearTimeout(timer);
            performance.removeEventListener(framed, finish);
            world[waiting]! -= 1;
            resolve();
          };
          const timer = native.setTimeout(() => {
            finish();
            if (world[waiting] === 0) performance.dispatchEvent(new Event(`${FRAME_CHANNEL}:cancel`));
          }, 100);
          performance.addEventListener(framed, finish);
        });
        return rendered;
      };
      const changed = (before: ReturnType<typeof read>, after: ReturnType<typeof read>): boolean =>
        before === null || after === null ||
        before.left !== after.left ||
        before.top !== after.top ||
        before.width !== after.width ||
        before.height !== after.height ||
        steady === element && (
          ((before.width === 0 || before.height === 0) && (
            before.own?.x !== after.own?.x ||
            before.own?.y !== after.own?.y ||
            before.own?.width !== after.own?.width ||
            before.own?.height !== after.own?.height
          )) ||
          before.point?.x !== after.point?.x ||
          before.point?.y !== after.point?.y
        );
      await frame();
      let after = read();
      let moving = false;
      if (needsTwoFrames || changed(initial, after) || animated()) {
        const before = after;
        const hadPending = pendingAnimation();
        const rendered = await frame();
        after = read();
        moving = changed(before, after) || (rendered && (hadPending || pendingAnimation())) || (scriptless && animated(true));
      }
      if (after === null) return { box: null, moving: false };
      return boxOf(after, moving);
    },
    scrollIntoViewIfNeeded(label = false) {
      const element = live();
      const subject = (label ? drawingLabel(element) : null) ?? element;
      if (clientRectsOf(subject).length === 0 && getComputedStyle(subject).display === 'contents') {
        const first = firstRenderedContent(subject);
        if (first?.kind === 'text') {
          scrollBoxIntoView(subject, first.box, 'center');
          return true;
        }
      }
      const target = laidOut(subject);
      if (clientRectsOf(target).length === 0) return false;
      const rect = elRect(target);
      if (rawScrollIntoViewIfNeeded !== undefined && !scrollsSmoothly(target)) {
        rawScrollIntoViewIfNeeded.call(target, true);
        const after = elRect(target);
        scrolled = rect.left !== after.left || rect.top !== after.top;
      } else {
        const horizontal = getComputedStyle(target).writingMode.startsWith('horizontal');
        const aligns = (box: DOMRect, within?: Element | null): readonly [block: ScrollLogicalPosition, inline: ScrollLogicalPosition] => {
          const shown = clippedRect(target, box, within, true);
          const across = shown.right > shown.left;
          const down = shown.bottom > shown.top;
          const [block, inline] = horizontal ? [down, across] : [across, down];
          return [block ? 'nearest' : 'center', inline ? 'nearest' : 'center'];
        };
        const chain = scrollChain(target);
        const root = ownerDocOf(target).scrollingElement;
        const port = (at: Element | undefined): Element | null => at === undefined || at === root ? null : at;
        const [block, inline] = aligns(rect, port(chain[0]));
        scroll(target, block, rect, inline, 'nearest');
        const { scrollMarginTop, scrollMarginRight, scrollMarginBottom, scrollMarginLeft } = getComputedStyle(target);
        const marginX = Number.parseFloat(scrollMarginRight) - Number.parseFloat(scrollMarginLeft);
        const marginY = Number.parseFloat(scrollMarginBottom) - Number.parseFloat(scrollMarginTop);
        for (const [at, style] of clippingAncestors(target)) {
          if (at === root) break;
          if (!(at instanceof HTMLElement) || at.offsetWidth === 0 || at.offsetHeight === 0) continue;
          const outer = elRect(at);
          const pane = clippedRect(target, { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity }, at, true);
          const shown = elRect(target);
          const scaleX = outer.width / at.offsetWidth;
          const scaleY = outer.height / at.offsetHeight;
          const offset = (overflow: string, range: number, low: number, high: number, start: number, end: number, margin: number): number =>
            /hidden|auto|scroll|overlay/.test(overflow) && range > 0 && (high <= start || low >= end) ? (low + high + margin - start - end) / 2 : 0;
          const dx = offset(style.overflowX, at.scrollWidth - at.clientWidth, shown.left, shown.right, pane.left, pane.right, marginX * scaleX);
          const dy = offset(style.overflowY, at.scrollHeight - at.clientHeight, shown.top, shown.bottom, pane.top, pane.bottom, marginY * scaleY);
          if (dx !== 0 || dy !== 0) at.scrollBy({ left: dx / scaleX, top: dy / scaleY, behavior: 'instant' });
        }
        const settled = elRect(target);
        const [outerBlock, outerInline] = aligns(settled);
        const holds = chain.map((at) => {
          const shown = clippedRect(target, settled, port(at), true);
          return {
            x: shown.left <= settled.left && shown.right >= settled.right,
            y: shown.top <= settled.top && shown.bottom >= settled.bottom,
            left: at.scrollLeft,
            top: at.scrollTop,
          };
        });
        scroll(target, outerBlock, rect, outerInline);
        const placed = elRect(target);
        const extent = (): { readonly x: number; readonly y: number } => {
          const shown = clippedRect(target, elRect(target));
          return { x: Math.max(0, shown.right - shown.left), y: Math.max(0, shown.bottom - shown.top) };
        };
        const shownAt = extent();
        const offsets = chain.map((at) => ({ left: at.scrollLeft, top: at.scrollTop }));
        const restored = chain.findIndex((at, index) => {
          const hold = holds[index]!;
          return (hold.x && at.scrollLeft !== hold.left) || (hold.y && at.scrollTop !== hold.top);
        });
        if (restored !== -1) {
          chain.forEach((at, index) => {
            const hold = holds[index]!;
            if (hold.x || hold.y) at.scrollTo({ left: hold.x ? hold.left : at.scrollLeft, top: hold.y ? hold.top : at.scrollTop, behavior: 'instant' });
          });
          chain.slice(restored + 1).forEach((at, index) => {
            const hold = holds[restored + 1 + index]!;
            const now = elRect(target);
            const div = scrollScale(at, at === root ? null : elRect(at));
            at.scrollBy({ left: hold.x ? 0 : (now.left - placed.left) / div.x, top: hold.y ? 0 : (now.top - placed.top) / div.y, behavior: 'instant' });
          });
          const shown = extent();
          if (shown.x < shownAt.x - 1 || shown.y < shownAt.y - 1) chain.forEach((at, index) => at.scrollTo({ ...offsets[index]!, behavior: 'instant' }));
          const after = elRect(target);
          scrolled = rect.left !== after.left || rect.top !== after.top;
        }
      }
      return true;
    },
    selectAll() {
      const target = live();
      if (!ops.takesText(true) || ['IFRAME', 'FRAME', 'WEBVIEW'].includes(tagOf(target))) return false;
      if (isInput(target) || isTextArea(target)) {
        try {
          target.select();
        } catch {
        }
        return true;
      }
      const doc = ownerDocOf(target);
      const range = doc.createRange();
      range.selectNodeContents(target);
      const selection = doc.getSelection();
      selection?.setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset);
      return true;
    },
    findScrollContainer(edge, fromCenter = isDocument(node)) {
      const horizontal = edge === 'left' || edge === 'right';
      return scrollContainer(live(), !horizontal, fromCenter);
    },
    scrollToEdge(edge) {
      if (owner === null || !owner.isConnected) return Promise.resolve({ state: 'detached', from: 0, extent: 0 });
      const container = owner;
      const horizontal = edge === 'left' || edge === 'right';
      const containerDoc = ownerDocOf(container);
      const view = containerDoc.defaultView ?? window;
      const extentOf = (): number => (horizontal ? container.scrollWidth : container.scrollHeight);
      const clientSizeOf = (): number => (horizontal ? container.clientWidth : container.clientHeight);
      const offsetOf = (): number => (horizontal ? container.scrollLeft : container.scrollTop);
      const start = offsetOf();
      const far = extentOf();
      const toward = edge === 'top' || edge === 'left' ? -1 : 1;
      const past = toward * 2 * (far + 1);
      container.scrollTo(horizontal ? { left: past, behavior: 'instant' } : { top: past, behavior: 'instant' });
      const extent = extentOf();
      const clientSize = clientSizeOf();
      const landed = offsetOf();
      const read = (): { readonly state: 'settled' | 'moved' | 'detached'; readonly from: number; readonly extent: number } => {
        if (!container.isConnected) return { state: 'detached', from: far, extent: 0 };
        const afterExtent = extentOf();
        const afterClientSize = clientSizeOf();
        const afterOffset = offsetOf();
        const settled = Math.abs(landed - start) <= 1 && afterExtent === extent && afterClientSize === clientSize && Math.abs(afterOffset - landed) <= 1;
        return { state: settled ? 'settled' : 'moved', from: far, extent: afterExtent };
      };
      if (containerDoc.visibilityState === 'hidden' || view.matchMedia('(scripting: none)').matches) return Promise.resolve(read());
      return new Promise((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          resolve(read());
        };
        const clock = Reflect.get(view, '__pwClock') as ClockHost['__pwClock'];
        const timers = clock?.builtins ?? view;
        timers.requestAnimationFrame(() => timers.setTimeout(finish, 0));
        timers.setTimeout(finish, 100);
      });
    },
    takesText(replacing) {
      const active = live();
      const activeTag = tagOf(active);
      if (activeTag === 'IFRAME' || activeTag === 'WEBVIEW') return true;
      if (isEditableEl(active)) return true;
      if (isTextArea(active)) return !readOnlyOf(active) && !active.disabled;
      if (isInput(active) && (readOnlyOf(active) || active.disabled)) return false;
      const activeDoc = ownerDocOf(active);
      if (active === activeDoc.body || active === activeDoc.documentElement) return false;
      if (!replacing) return true;
      if (TYPEAHEAD_ROLES.has(explicitRole(active))) return true;
      if (isInput(active)) return TEXT_INPUT_TYPES.has(typeOf(active)) || TYPED_PICKER_TYPES.has(typeOf(active));
      return !(active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement || active instanceof SVGAElement);
    },
    async probeActionable(enabled, scrolls, align) {
      const ready = ops.checkEnabled(enabled);
      if (!ready.ok) return { ok: false, reason: ready.reason };
      if (align !== undefined) ops.scrollIntoView(align);
      else if (scrolls) ops.scrollIntoViewIfNeeded(true);
      const { box } = await ops.stableBox(false);
      if (box === null) return { ok: false, reason: 'it has no box on screen (hidden, or empty)' };
      modalState = undefined;
      const settledState = ops.checkEnabled(enabled);
      if (!settledState.ok) return { ok: false, reason: settledState.reason };
      const aimed = aim(box);
      return aimed.ok && turned(live()) && drawingLabel(live()) === null ? { ...aimed, turned: { width: viewWidth(), height: viewHeight() } } : aimed;
    },
    aimWithin(left, top, right, bottom, pageOnly) {
      const box = ops.box();
      if (box === null) return { ok: false, reason: 'it has no box on screen (hidden, or empty)' };
      if (pageOnly) return aim(box, { left, top, right, bottom });
      return aim(box, { left: Math.max(0, left), top: Math.max(0, top), right: Math.min(viewWidth(), right), bottom: Math.min(viewHeight(), bottom) });
    },
    swipeBox(vertical, align) {
      const ready = ops.checkEnabled(false);
      if (!ready.ok) return ready;
      if (align !== undefined) ops.scrollIntoView(align);
      else ops.scrollIntoViewIfNeeded();
      const box = ops.box();
      if (box !== null) {
        const aimed = aim(box);
        return aimed.ok ? wheelAim(aimed, box, vertical) : aimed;
      }
      return getComputedStyle(live()).display === 'contents'
        ? { ok: false, reason: 'it has no box on screen to swipe', final: true }
        : { ok: false, reason: 'it has no box on screen to swipe' };
    },
    async swipeArea(align) {
      const ready = ops.checkEnabled(false);
      if (!ready.ok) return ready;
      if (align !== undefined) ops.scrollIntoView(align);
      const { box, moving } = await ops.stableBox();
      if (box === null) return { ok: false, reason: 'it has no box on screen to swipe' };
      if (moving) return { ok: false, reason: 'it is still moving' };
      const element = live();
      const doc = ownerDocOf(element);
      const observed = (): Promise<Rect | null> => new Promise<Rect | null>((resolve) => {
        const clock = Reflect.get(window, '__pwClock') as ClockHost['__pwClock'];
        const native = clock?.builtins ?? window;
        const observer = new IntersectionObserver(([entry]) => {
          native.clearTimeout(timer);
          observer.disconnect();
          const rect = entry?.isIntersecting === true ? entry.intersectionRect : null;
          resolve(rect !== null && rect.width > 0 && rect.height > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null);
        });
        const timer = native.setTimeout(() => {
          observer.disconnect();
          resolve(null);
        }, 100);
        observer.observe(element);
      });
      const clipped = (): Rect | null => {
        const { left, top, right, bottom } = clippedRect(element, elRect(element));
        return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
      };
      let shown: Rect | null = null;
      if (doc.visibilityState !== 'hidden') shown = (doc.defaultView ?? window).matchMedia('(scripting: none)').matches ? clipped() : await observed();
      return shown === null ? { ok: false, reason: 'it is outside the viewport' } : { ok: true, box, shown };
    },
    commitSetValue(value) {
      const element = live();
      if (!isInput(element)) return { ok: false, reason: 'Element is not an <input>, <textarea> or [contenteditable] element', final: true };
      const ready = ops.checkEditable();
      if (!ready.ok) return ready;
      const checked = validateDirectValue(element, value);
      if (!checked.ok) return checked;
      element.focus();
      const doc = ownerDocOf(element);
      if (!element.isConnected && doc.activeElement !== null && doc.activeElement !== doc.body) return 'replaced';
      live(false);
      const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (nativeSet !== undefined) nativeSet.call(element, checked.value);
      else element.value = checked.value;
      fire(element);
      return { ok: true };
    },
    async fillValue(value) {
      const ready = ops.checkEditable();
      if (!ready.ok) return { kind: 'set', result: ready };
      const view = (owner?.ownerDocument ?? document).defaultView ?? window;
      const drainMicrotasks = (): Promise<void> =>
        view.matchMedia('(scripting: none)').matches ? Promise.resolve() : new Promise<void>((resolve) => {
          if (typeof MessageChannel === 'function') {
            const channel = new MessageChannel();
            channel.port1.addEventListener('message', () => resolve(), { once: true });
            channel.port1.start();
            channel.port2.postMessage(null);
            return;
          }
          const clock = Reflect.get(view, '__pwClock') as ClockHost['__pwClock'];
          (clock?.builtins ?? view).setTimeout(resolve, 0);
        });
      const initial = live();
      if (isInput(initial)) {
        const type = typeOf(initial);
        if (type === 'number' && value.trim() !== '' && Number.isNaN(Number(value))) {
          return { kind: 'set', result: { ok: false, reason: 'Cannot type text into input[type=number]' } };
        }
        if (SET_VALUE_TYPES.has(type)) {
          const checked = validateDirectValue(initial, value);
          if (!checked.ok) return { kind: 'set', result: checked };
          return { kind: 'applySet', value: checked.value };
        }
      }
      const whole = editingHost(initial) === initial;
      const selected = ops.selectContents(value !== '');
      if (selected !== 'held') return { kind: selected };
      await drainMicrotasks();
      modalState = undefined;
      const doc = ownerDocOf(initial);
      if (!initial.isConnected && doc.activeElement !== null && doc.activeElement !== doc.body) {
        if (whole) return { kind: 'replaced' };
        live();
      }
      const target = live(false);
      const host = editingHost(target);
      if (!(value === '' ? focusInHost(host) : keepsInput(host))) return { kind: 'lostFocus' };
      return { kind: 'insert' };
    },
    checkState(want) {
      const now = ops.readChecked();
      if (now === null) return { kind: 'none' };
      if (now === want) return { kind: 'already' };
      if (!want && ops.isNativeRadio()) return { kind: 'radio' };
      return { kind: 'toggle', native: ops.readCheckedAsLeft() !== null };
    },
    fileInputState(count) {
      const element = live();
      if (!(element instanceof HTMLInputElement) || element.type !== 'file') return { kind: 'chooser' };
      if (count > 1 && !element.multiple && !element.webkitdirectory) return { kind: 'invalid', reason: `the file input takes one file, not ${count}: it has no multiple attribute` };
      return { kind: 'ready' };
    },
  };
  const run = ops[name] as (...values: Parameters<NodeOps[K]>) => ReturnType<NodeOps[K]>;
  return run.apply(ops, args);
}

export function activeUnder(root: Node = document): Element | null {
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const rawShadow: ((this: Element) => ShadowRoot | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const nodeProto: unknown = Object.getPrototypeOf(Element.prototype);
  const rawNodeType: ((this: Node) => number) | undefined = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'nodeType')?.get : undefined;
  const isDocument = (rawNodeType !== undefined ? rawNodeType.call(root) : root.nodeType) === 9;
  let active = isDocument || root instanceof ShadowRoot ? (root as Document | ShadowRoot).activeElement : null;
  while (active !== null) {
    const open = rawShadow !== undefined ? rawShadow.call(active) : active.shadowRoot;
    const inner = (open ?? closed?.get(active) ?? null)?.activeElement ?? null;
    if (inner === null) break;
    active = inner;
  }
  return active;
}

export function mayAffectGeometry(animation: Animation, now = false): boolean {
  try {
    const effect = animation.effect;
    if (effect === null || effect === undefined || typeof (effect as KeyframeEffect).getKeyframes !== 'function') return true;
    const keyframes = (effect as KeyframeEffect).getKeyframes();
    if (!Array.isArray(keyframes) || keyframes.length === 0) return true;
    const progress = now ? effect.getComputedTiming().progress : 0;
    if (progress === null || progress === undefined) return false;
    const changesNow = (prop: string): boolean => {
      if (progress < 0 || progress > 1) return true;
      const frames = keyframes.filter((frame) => Object.prototype.hasOwnProperty.call(frame, prop));
      const next = frames.findIndex((frame) => frame.computedOffset > progress);
      const from = frames[next === -1 ? frames.length - 1 : next - 1];
      const to = next === -1 ? undefined : frames[next];
      if (from === undefined) return true;
      if (to === undefined) return from.computedOffset !== 1;
      return from[prop] !== to[prop] || from.composite !== to.composite;
    };
    const paintOnly: Record<string, 1> = Object.assign(Object.create(null) as Record<string, 1>, {
      color: 1,
      backgroundColor: 1, 'background-color': 1,
      backgroundPosition: 1, 'background-position': 1,
      backgroundPositionX: 1, 'background-position-x': 1,
      backgroundPositionY: 1, 'background-position-y': 1,
      backgroundSize: 1, 'background-size': 1,
      borderColor: 1, 'border-color': 1,
      borderTopColor: 1, 'border-top-color': 1,
      borderRightColor: 1, 'border-right-color': 1,
      borderBottomColor: 1, 'border-bottom-color': 1,
      borderLeftColor: 1, 'border-left-color': 1,
      borderBlockColor: 1, 'border-block-color': 1,
      borderInlineColor: 1, 'border-inline-color': 1,
      outlineColor: 1, 'outline-color': 1,
      boxShadow: 1, 'box-shadow': 1,
      textShadow: 1, 'text-shadow': 1,
      textDecorationColor: 1, 'text-decoration-color': 1,
      caretColor: 1, 'caret-color': 1,
      accentColor: 1, 'accent-color': 1,
      fillOpacity: 1, 'fill-opacity': 1,
      strokeOpacity: 1, 'stroke-opacity': 1,
      stopColor: 1, 'stop-color': 1,
      stopOpacity: 1, 'stop-opacity': 1,
    });
    let sawProp = false;
    for (const frame of keyframes) {
      if (frame === null || typeof frame !== 'object') return true;
      for (const prop of Object.getOwnPropertyNames(frame)) {
        if (prop === 'offset' || prop === 'computedOffset' || prop === 'easing' || prop === 'composite') continue;
        sawProp = true;
        if (!Object.prototype.hasOwnProperty.call(paintOnly, prop) && (!now || changesNow(prop))) return true;
      }
    }
    return !sawProp;
  } catch {
    return true;
  }
}

export function nextFrame(): Promise<void> {
  if (document.visibilityState === 'hidden' || matchMedia('(scripting: none)').matches) return Promise.resolve();
  const clock = Reflect.get(window, '__pwClock') as ClockHost['__pwClock'];
  const native = clock?.builtins ?? window;
  return new Promise((resolve) => {
    native.requestAnimationFrame(() => native.setTimeout(resolve, 0));
    native.setTimeout(resolve, 100);
  });
}

export function reportChecked(input: Node, binding: string, id: string, ms: number): (() => void) | null {
  if (!(input instanceof HTMLInputElement)) return null;
  const report: unknown = Reflect.get(globalThis, binding);
  if (typeof report !== 'function') throw new Error(`this world has no ${binding} binding to report through`);
  const root = input.getRootNode();
  const last = root instanceof ShadowRoot ? root : window;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = (): void => {
    clearTimeout(timer);
    last.removeEventListener('change', changed);
  };
  const changed = (event: Event): void => {
    if (!event.isTrusted || event.target !== input) return;
    Reflect.apply(report, undefined, [`${id}:${input.checked ? '1' : '0'}`]);
    cleanup();
  };
  last.addEventListener('change', changed);
  timer = setTimeout(cleanup, ms);
  return cleanup;
}

type QueryRoot = Document | Element | ShadowRoot;

export function querySelectorAllDeep(roots: QueryRoot | readonly QueryRoot[], selector: string, xpath: (root: QueryRoot, expression: string) => Element[]): Element[] {
  const rawTagName: ((this: Element) => string) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get;
  const rawFirstElementChild: ((this: Element) => Element | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'firstElementChild')?.get;
  const rawLocalName: ((this: Element) => string) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'localName')?.get;
  const rawNamespaceURI: ((this: Element) => string | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'namespaceURI')?.get;
  const rawNextElementSibling: ((this: Element) => Element | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'nextElementSibling')?.get;
  const rawPreviousElementSibling: ((this: Element) => Element | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'previousElementSibling')?.get;
  const rawShadowRoot: ((this: Element) => ShadowRoot | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawGetAttribute = Element.prototype.getAttribute;
  const rawHasAttribute = Element.prototype.hasAttribute;
  const rawGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  const rawCheckVisibility = typeof Element.prototype.checkVisibility === 'function' ? Element.prototype.checkVisibility : undefined;
  const rawClosest = Element.prototype.closest;
  const nodeProto: unknown = Object.getPrototypeOf(Element.prototype);
  const nodeDescriptor = (key: string): PropertyDescriptor | undefined => (nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, key) : undefined);
  const rawNodeType: ((this: Node) => number) | undefined = nodeDescriptor('nodeType')?.get;
  const rawNodeName: ((this: Node) => string) | undefined = nodeDescriptor('nodeName')?.get;
  const rawParentNode: ((this: Node) => ParentNode | null) | undefined = nodeDescriptor('parentNode')?.get;
  const rawParentElement: ((this: Node) => HTMLElement | null) | undefined = nodeDescriptor('parentElement')?.get;
  const rawFirstChild: ((this: Node) => ChildNode | null) | undefined = nodeDescriptor('firstChild')?.get;
  const rawNextSibling: ((this: Node) => ChildNode | null) | undefined = nodeDescriptor('nextSibling')?.get;
  const rawChildNodes: ((this: Node) => NodeListOf<ChildNode>) | undefined = nodeDescriptor('childNodes')?.get;
  const rawOwnerDocument: ((this: Node) => Document | null) | undefined = nodeDescriptor('ownerDocument')?.get;
  const rawTextContent: ((this: Node) => string | null) | undefined = nodeDescriptor('textContent')?.get;
  const rawGetRootNode = nodeDescriptor('getRootNode')?.value as ((this: Node) => Node) | undefined;
  const rawMatches = Element.prototype.matches;
  const rawQuerySelectorAll = Element.prototype.querySelectorAll;
  const rawChecked: ((this: HTMLInputElement) => boolean) | undefined = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.get;
  const rawSelected: ((this: HTMLOptionElement) => boolean) | undefined = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected')?.get;
  const rawInputValue: ((this: HTMLInputElement) => string) | undefined = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.get;
  const checkedOf = (input: HTMLInputElement): boolean => (rawChecked !== undefined ? rawChecked.call(input) : input.checked);
  const selectedOf = (option: HTMLOptionElement): boolean => (rawSelected !== undefined ? rawSelected.call(option) : option.selected);
  const inputValueOf = (input: HTMLInputElement): string => (rawInputValue !== undefined ? rawInputValue.call(input) : input.value);
  const nodeTypeOf = (node: Node): number => (rawNodeType !== undefined ? rawNodeType.call(node) : node.nodeType);
  const firstElChild = (node: QueryRoot | Element): Element | null => (nodeTypeOf(node) === 1 && rawFirstElementChild !== undefined ? rawFirstElementChild.call(node as Element) : node.firstElementChild);
  const nextElSibling = (el: Element): Element | null => (rawNextElementSibling !== undefined ? rawNextElementSibling.call(el) : el.nextElementSibling);
  const prevElSibling = (el: Element): Element | null => (rawPreviousElementSibling !== undefined ? rawPreviousElementSibling.call(el) : el.previousElementSibling);
  const tagOf = (el: Element): string => (rawTagName !== undefined ? rawTagName.call(el) : el.tagName);
  const localNameOf = (el: Element): string => (rawLocalName !== undefined ? rawLocalName.call(el) : el.localName);
  const namespaceOf = (el: Element): string | null => (rawNamespaceURI !== undefined ? rawNamespaceURI.call(el) : el.namespaceURI);
  const nodeNameOf = (node: Node): string => (rawNodeName !== undefined ? rawNodeName.call(node) : node.nodeName);
  const parentNodeOf = (node: Node): ParentNode | null => (rawParentNode !== undefined ? rawParentNode.call(node) : node.parentNode);
  const parentElOf = (node: Node): HTMLElement | null => (rawParentElement !== undefined ? rawParentElement.call(node) : node.parentElement);
  const firstChildOf = (node: Node): ChildNode | null => (rawFirstChild !== undefined ? rawFirstChild.call(node) : node.firstChild);
  const nextSiblingOf = (node: Node): ChildNode | null => (rawNextSibling !== undefined ? rawNextSibling.call(node) : node.nextSibling);
  const rawChildNodesOf = (node: Node): NodeListOf<ChildNode> => (rawChildNodes !== undefined ? rawChildNodes.call(node) : node.childNodes);
  const ownerDocOf = (node: Node): Document => {
    if (nodeTypeOf(node) === 9) return node as Document;
    const owner = rawOwnerDocument !== undefined ? rawOwnerDocument.call(node) : node.ownerDocument;
    return owner ?? document;
  };
  const textContentOf = (node: Node): string => (rawTextContent !== undefined ? rawTextContent.call(node) : node.textContent) ?? '';
  const getAttr = (el: Element, attr: string): string | null => rawGetAttribute.call(el, attr);
  const hasAttr = (el: Element, attr: string): boolean => rawHasAttribute.call(el, attr);
  const elRect = (el: Element): DOMRect => rawGetBoundingClientRect.call(el);
  const elCheckVisible = (el: Element): boolean => (rawCheckVisibility !== undefined ? rawCheckVisibility.call(el, { visibilityProperty: true }) : el.checkVisibility({ visibilityProperty: true }));
  const elClosest = (el: Element, sel: string): Element | null => rawClosest.call(el, sel);
  const rootNodeOf = (node: Node): Node => (typeof rawGetRootNode === 'function' ? rawGetRootNode.call(node) : node.getRootNode());
  const domParentOf = (node: Node): Element | null => (rawParentElement !== undefined ? (rawParentElement.call(node) as Element | null) : node.parentElement);
  const elMatches = (el: Element, sel: string): boolean => rawMatches.call(el, sel);
  const shadowOf = (element: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(element) : element.shadowRoot);
  const deep = (scope: QueryRoot): Element[] => {
    const out: Element[] = [];
    const visit = (parent: QueryRoot | Element, own: ShadowRoot | null): void => {
      const shadows: ShadowRoot[] = own === null ? [] : [own];
      const walkTree = (node: QueryRoot | Element): void => {
        for (let child = firstElChild(node); child !== null; child = nextElSibling(child)) {
          out.push(child);
          const shadow = shadowOf(child);
          if (shadow !== null) shadows.push(shadow);
          walkTree(child);
        }
      };
      walkTree(parent);
      for (const shadow of shadows) visit(shadow, null);
    };
    visit(scope, nodeTypeOf(scope) === 1 ? shadowOf(scope as Element) : null);
    return out;
  };
  const cssEscapeEnd = (source: string, start: number): number => {
    let cursor = start + 1;
    if (cursor >= source.length) return source.length;
    if (/[0-9a-fA-F]/.test(source[cursor]!)) {
      let digits = 0;
      while (cursor < source.length && digits < 6 && /[0-9a-fA-F]/.test(source[cursor]!)) {
        cursor += 1;
        digits += 1;
      }
      if (source[cursor] === '\r' && source[cursor + 1] === '\n') cursor += 2;
      else if (cursor < source.length && /[ \t\n\f\r]/.test(source[cursor]!)) cursor += 1;
      return cursor;
    }
    return cursor + 1;
  };
  const hasScopePseudo = (source: string, nested = false): boolean => {
    let quote = '';
    let bracketDepth = 0;
    let parenDepth = 0;
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index]!;
      if (char === '\\') {
        index = cssEscapeEnd(source, index) - 1;
        continue;
      }
      if (quote !== '') {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === '[') {
        bracketDepth += 1;
        continue;
      }
      if (char === ']') {
        if (bracketDepth > 0) bracketDepth -= 1;
        continue;
      }
      if (bracketDepth > 0) continue;
      if (char === '(' || char === ')') {
        parenDepth = Math.max(0, parenDepth + (char === '(' ? 1 : -1));
        continue;
      }
      if ((nested || parenDepth === 0) && source.slice(index, index + 6).toLowerCase() === ':scope' && !/[a-zA-Z0-9_-]/.test(source[index + 6] ?? '')) return true;
    }
    return false;
  };
  const replaceScopePseudo = (source: string): string => {
    let out = '';
    let quote = '';
    let bracketDepth = 0;
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index]!;
      if (char === '\\') {
        const end = cssEscapeEnd(source, index);
        out += source.slice(index, end);
        index = end - 1;
        continue;
      }
      if (quote !== '') {
        out += char;
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        out += char;
        continue;
      }
      if (char === '[') {
        bracketDepth += 1;
        out += char;
        continue;
      }
      if (char === ']') {
        if (bracketDepth > 0) bracketDepth -= 1;
        out += char;
        continue;
      }
      if (bracketDepth === 0 && source.slice(index, index + 6).toLowerCase() === ':scope' && !/[a-zA-Z0-9_-]/.test(source[index + 6] ?? '')) {
        out += ':is(*)';
        index += 5;
        continue;
      }
      out += char;
    }
    return out;
  };
  const deepDocOrder = (scope: QueryRoot): Element[] => {
    const out: Element[] = [];
    const visitDoc = (parent: QueryRoot): void => {
      for (let child = firstElChild(parent); child !== null; child = nextElSibling(child)) {
        out.push(child);
        visitDoc(child);
        const shadow = shadowOf(child);
        if (shadow !== null) visitDoc(shadow);
      }
    };
    if (nodeTypeOf(scope) === 1) {
      visitDoc(scope);
      const shadow = shadowOf(scope as Element);
      if (shadow !== null) visitDoc(shadow);
    } else {
      visitDoc(scope);
    }
    return out;
  };
  const stripLeadingComments = (source: string): string => {
    let cursor = 0;
    while (cursor < source.length) {
      if (/\s/.test(source[cursor]!)) {
        cursor += 1;
        continue;
      }
      if (source[cursor] === '/' && source[cursor + 1] === '*') {
        const end = source.indexOf('*/', cursor + 2);
        cursor = end === -1 ? source.length : end + 2;
        continue;
      }
      break;
    }
    return source.slice(cursor);
  };
  const shallow = (scope: QueryRoot): Element[] => {
    const out: Element[] = [];
    const walkLight = (parent: QueryRoot): void => {
      for (let child = firstElChild(parent); child !== null; child = nextElSibling(child)) {
        out.push(child);
        walkLight(child);
      }
    };
    walkLight(scope);
    return out;
  };
  const split = (text: string, at: (index: number) => number): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let quote = '';
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]!;
      if (char === '\\') {
        index = cssEscapeEnd(text, index) - 1;
        continue;
      }
      if (quote !== '') {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '/' && text[index + 1] === '*') {
        const end = text.indexOf('*/', index + 2);
        index = end === -1 ? text.length - 1 : end + 1;
        continue;
      }
      if (char === '"' || char === "'") {quote = char;}
      else if (char === '(' || char === '[') {depth += 1;}
      else if (char === ')' || char === ']') {depth -= 1;}
      else if (depth === 0) {
        const length = at(index);
        if (length > 0) {
          parts.push(text.slice(start, index));
          start = index + length;
          index += length - 1;
        }
      }
    }
    parts.push(text.slice(start));
    return parts;
  };
  const complex = (item: string): { readonly compounds: string[]; readonly combinators: string[] } => {
    const compounds: string[] = [];
    const combinators: string[] = [];
    let depth = 0;
    let quote = '';
    let current = '';
    let between: string | undefined;
    for (let index = 0; index < item.length; index += 1) {
      const char = item[index]!;
      if (quote === '' && char === '/' && item[index + 1] === '*') {
        const end = item.indexOf('*/', index + 2);
        index = end === -1 ? item.length - 1 : end + 1;
        continue;
      }
      const combinator = quote === '' && depth === 0 && (char === '>' || char === '+' || char === '~' || /\s/.test(char));
      if (combinator) {
        if (current !== '') {
          compounds.push(current);
          current = '';
          between = ' ';
        }
        if (between !== undefined && char.trim() !== '') {
          if (between !== ' ') throw new Error(`Invalid selector ${JSON.stringify(item)}`);
          between = char;
        }
        continue;
      }
      if (current === '' && between !== undefined) {
        combinators.push(between);
        between = undefined;
      }
      if (char === '\\') {
        const end = cssEscapeEnd(item, index);
        current += item.slice(index, end);
        index = end - 1;
        continue;
      }
      current += char;
      if (quote !== '') {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") {quote = char;}
      else if (char === '(' || char === '[') {depth += 1;}
      else if (char === ')' || char === ']') {depth -= 1;}
    }
    if (current !== '') compounds.push(current);
    else if (between !== undefined && between !== ' ') throw new Error(`Invalid selector ${JSON.stringify(item)}`);
    if (compounds.length === 0) throw new Error(`Invalid selector ${JSON.stringify(item)}`);
    return { compounds, combinators };
  };
  const parentOf = (element: Element): Element | null => {
    const parent = parentNodeOf(element);
    if (parent === null) return null;
    if (nodeTypeOf(parent) === 1) return parent as Element;
    return nodeTypeOf(parent) === 11 ? ((parent as Partial<ShadowRoot>).host ?? null) : null;
  };
  const isVisible = (element: Element): boolean => {
    const style = getComputedStyle(element);
    if (style.display === 'contents') {
      for (const child of rawChildNodesOf(element)) {
        if (nodeTypeOf(child) === 1 && isVisible(child as Element)) return true;
        if (nodeTypeOf(child) !== 3 || style.visibility !== 'visible') continue;
        const range = ownerDocOf(element).createRange();
        range.selectNode(child);
        const box = range.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) return true;
      }
      return false;
    }
    if (!elCheckVisible(element)) return false;
    const box = elRect(element);
    return box.width > 0 && box.height > 0;
  };
  const normalizeText = (raw: string): string => raw.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
  const textCache = new Map<Node, string>();
  const skipForText = (el: Element): boolean => {
    const name = nodeNameOf(el);
    const head = ownerDocOf(el).head;
    return name === 'SCRIPT' || name === 'NOSCRIPT' || name === 'STYLE' || (head !== null && head.contains(el));
  };
  const textOf = (root: Node): string => {
    const cached = textCache.get(root);
    if (cached !== undefined) return cached;
    let full = '';
    if (nodeTypeOf(root) === 1) {
      const el = root as Element;
      if (skipForText(el)) {
        textCache.set(root, full);
        return full;
      }
      if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')) {
        full = inputValueOf(el);
        textCache.set(root, full);
        return full;
      }
    }
    for (let child = firstChildOf(root); child !== null; child = nextSiblingOf(child)) {
      if (nodeTypeOf(child) === 3) full += child.nodeValue ?? '';
      else if (nodeTypeOf(child) === 1) full += textOf(child);
    }
    const rootShadow = nodeTypeOf(root) === 1 ? shadowOf(root as Element) : null;
    if (rootShadow !== null) full += textOf(rootShadow);
    textCache.set(root, full);
    return full;
  };
  const escapes = new Map([['n', '\n'], ['r', '\r'], ['t', '\t']]);
  const unquote = (raw: string, cssEscapes = false): string => {
    const body = raw.slice(1, -1);
    let out = '';
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!;
      const hex = cssEscapes && ch === '\\' ? /^[0-9a-fA-F]{1,6}/.exec(body.slice(i + 1, i + 7)) : null;
      if (hex !== null) {
        const code = Number.parseInt(hex[0], 16);
        out += String.fromCodePoint(code > 0x10ffff ? 0xfffd : code);
        i = cssEscapeEnd(body, i) - 1;
      } else if (cssEscapes && ch === '\\' && /[\n\f\r]/.test(body[i + 1] ?? '')) {
        i += body[i + 1] === '\r' && body[i + 2] === '\n' ? 2 : 1;
      } else if (ch === '\\' && i + 1 < body.length) {
        const next = body[i + 1]!;
        out += escapes.get(next) ?? next;
        i += 1;
      } else {
        out += ch;
      }
    }
    return out;
  };
  const immediateTextsOf = (node: Element | ShadowRoot): string[] => {
    if (nodeTypeOf(node) === 1) {
      const el = node as Element;
      if (skipForText(el)) return [];
      if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')) {
        return [inputValueOf(el)];
      }
    }
    const runs: string[] = [];
    let current = '';
    const flush = (): void => {
      if (current !== '') {
        runs.push(current);
        current = '';
      }
    };
    for (let child = firstChildOf(node); child !== null; child = nextSiblingOf(child)) {
      if (nodeTypeOf(child) === 3) current += child.nodeValue ?? '';
      else if (nodeTypeOf(child) === 1) flush();
    }
    flush();
    return runs;
  };
  const makeTextTest = (raw: string, mode: 'engine' | 'has-text' | 'text' | 'text-is' | 'text-matches'): ((node: Element | ShadowRoot) => boolean) => {
    const trimmed = raw.trim();
    const unquoteArg = (quoted: string): string => unquote(quoted, mode !== 'engine');
    if (mode === 'text-matches') {
      const args = split(trimmed, (index) => (trimmed[index] === ',' ? 1 : 0)).map((a) => a.trim());
      if (args.length < 1 || args.length > 2) throw new Error(`Invalid :text-matches(${raw})`);
      const patRaw = args[0]!;
      const pat = (patRaw.startsWith('"') && patRaw.endsWith('"')) || (patRaw.startsWith("'") && patRaw.endsWith("'")) ? unquoteArg(patRaw) : patRaw;
      const flagsRaw = args[1] ?? '';
      const flags = (flagsRaw.startsWith('"') && flagsRaw.endsWith('"')) || (flagsRaw.startsWith("'") && flagsRaw.endsWith("'")) ? unquoteArg(flagsRaw) : flagsRaw;
      const re = new RegExp(pat, flags);
      return (node) => {
        if (nodeTypeOf(node) === 1 && skipForText(node as Element)) return false;
        re.lastIndex = 0;
        return re.test(textOf(node));
      };
    }
    if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
      const last = trimmed.lastIndexOf('/');
      const re = new RegExp(trimmed.slice(1, last), trimmed.slice(last + 1));
      return (node) => {
        if (nodeTypeOf(node) === 1 && skipForText(node as Element)) return false;
        re.lastIndex = 0;
        return re.test(textOf(node));
      };
    }
    const quoted = trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")));
    const value = quoted ? unquoteArg(trimmed) : trimmed;
    const exact = mode === 'text-is' || (mode === 'engine' && quoted);
    if (exact) {
      const needle = normalizeText(value);
      return (node) => {
        if (nodeTypeOf(node) === 1 && skipForText(node as Element)) return false;
        const immediate = immediateTextsOf(node);
        if (needle === '' && immediate.length === 0) return true;
        return immediate.some((run) => normalizeText(run) === needle);
      };
    }
    const needle = normalizeText(value).toLowerCase();
    return (node) => !(nodeTypeOf(node) === 1 && skipForText(node as Element)) && normalizeText(textOf(node)).toLowerCase().includes(needle);
  };
  const hasMatchingChild = (el: Element, test: (node: Element | ShadowRoot) => boolean): boolean => {
    for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
      if (test(child)) return true;
    }
    const elShadow = shadowOf(el);
    if (elShadow !== null && test(elShadow)) return true;
    return false;
  };
  const layoutKinds = ['left-of', 'right-of', 'above', 'below', 'near'] as const;
  type LayoutKind = typeof layoutKinds[number];
  const isLayoutKind = (kind: string): kind is LayoutKind => layoutKinds.some((value) => value === kind);
  const boxScore = (kind: LayoutKind, box1: DOMRect, box2: DOMRect, maxDistance: number | undefined): number | undefined => {
    if (kind === 'right-of') {
      const d = box1.left - box2.right;
      if (d < 0 || (maxDistance !== undefined && d > maxDistance)) return undefined;
      return d + Math.max(box2.bottom - box1.bottom, 0) + Math.max(box1.top - box2.top, 0);
    }
    if (kind === 'left-of') {
      const d = box2.left - box1.right;
      if (d < 0 || (maxDistance !== undefined && d > maxDistance)) return undefined;
      return d + Math.max(box2.bottom - box1.bottom, 0) + Math.max(box1.top - box2.top, 0);
    }
    if (kind === 'above') {
      const d = box2.top - box1.bottom;
      if (d < 0 || (maxDistance !== undefined && d > maxDistance)) return undefined;
      return d + Math.max(box1.left - box2.left, 0) + Math.max(box2.right - box1.right, 0);
    }
    if (kind === 'below') {
      const d = box1.top - box2.bottom;
      if (d < 0 || (maxDistance !== undefined && d > maxDistance)) return undefined;
      return d + Math.max(box1.left - box2.left, 0) + Math.max(box2.right - box1.right, 0);
    }
    const threshold = maxDistance ?? 50;
    let score = 0;
    if (box1.left - box2.right >= 0) score += box1.left - box2.right;
    if (box2.left - box1.right >= 0) score += box2.left - box1.right;
    if (box2.top - box1.bottom >= 0) score += box2.top - box1.bottom;
    if (box1.top - box2.bottom >= 0) score += box1.top - box2.bottom;
    return score > threshold ? undefined : score;
  };
  const layoutScore = (kind: LayoutKind, element: Element, anchors: readonly Element[], maxDistance: number | undefined): number | undefined => {
    const box = elRect(element);
    let best: number | undefined;
    for (const anchor of anchors) {
      if (anchor === element) continue;
      const score = boxScore(kind, box, elRect(anchor), maxDistance);
      if (score === undefined) continue;
      if (best === undefined || score < best) best = score;
    }
    return best;
  };
  type PwPseudo =
    | { readonly kind: 'visible' }
    | { readonly kind: 'has-text' | 'text' | 'text-is' | 'text-matches'; readonly test: (el: Element | ShadowRoot) => boolean }
    | { readonly kind: 'has' | 'not' | 'is' | 'light'; readonly arg: string }
    | { readonly kind: 'nth-match'; readonly arg: string; readonly index: number }
    | { readonly kind: LayoutKind; readonly arg: string; readonly maxDistance: number | undefined };
  const isLayoutPseudo = (pseudo: PwPseudo): pseudo is Extract<PwPseudo, { kind: LayoutKind }> => isLayoutKind(pseudo.kind);
  const readBalancedParen = (source: string, openIndex: number): number => {
    let cursor = openIndex + 1;
    let innerDepth = 1;
    let innerQuote = '';
    while (cursor < source.length && innerDepth > 0) {
      const c = source[cursor]!;
      if (c === '\\') {
        cursor = cssEscapeEnd(source, cursor);
        continue;
      }
      if (innerQuote !== '') {
        if (c === innerQuote) innerQuote = '';
      } else if (c === '"' || c === "'") {
        innerQuote = c;
      } else if (c === '(') {
        innerDepth += 1;
      } else if (c === ')') {
        innerDepth -= 1;
      }
      cursor += 1;
    }
    return innerDepth === 0 ? cursor : -1;
  };
  const parseCompound = (compound: string): { readonly css: string; readonly pseudos: readonly PwPseudo[] } => {
    let cssText = '';
    const pseudos: PwPseudo[] = [];
    let quote = '';
    let depth = 0;
    for (let index = 0; index < compound.length; index += 1) {
      const char = compound[index]!;
      if (char === '\\') {
        const end = cssEscapeEnd(compound, index);
        cssText += compound.slice(index, end);
        index = end - 1;
        continue;
      }
      if (quote !== '') {
        cssText += char;
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        cssText += char;
        continue;
      }
      if (char === '(' || char === '[') {
        depth += 1;
        cssText += char;
        continue;
      }
      if (char === ')' || char === ']') {
        depth -= 1;
        cssText += char;
        continue;
      }
      if (depth === 0 && char === ':') {
        if (/^:visible(?![a-zA-Z0-9_-])/i.test(compound.slice(index))) {
          pseudos.push({ kind: 'visible' });
          index += 7;
          continue;
        }
        const fnMatch = /^:(has-text|text-is|text-matches|text|has|not|is|where|light|nth-match|left-of|right-of|above|below|near)\(/i.exec(compound.slice(index));
        if (fnMatch !== null) {
          const kind = fnMatch[1]!.toLowerCase() as 'has-text' | 'text' | 'text-is' | 'text-matches' | 'has' | 'not' | 'is' | 'where' | 'light' | 'nth-match' | LayoutKind;
          const end = readBalancedParen(compound, index + fnMatch[0].length - 1);
          if (end === -1) throw new Error(`Unterminated :${kind}() in selector ${JSON.stringify(compound)}`);
          const arg = compound.slice(index + fnMatch[0].length, end - 1);
          if (kind === 'has-text' || kind === 'text' || kind === 'text-is' || kind === 'text-matches') {
            pseudos.push({ kind, test: makeTextTest(arg, kind) });
            index = end - 1;
            continue;
          }
          if (kind === 'light') {
            if (arg.trim() === '') throw new Error(`Invalid :light() selector ${JSON.stringify(compound)}`);
            pseudos.push({ kind: 'light', arg });
            index = end - 1;
            continue;
          }
          if (kind === 'nth-match') {
            const commaParts = split(arg, (at) => (arg[at] === ',' ? 1 : 0));
            if (commaParts.length < 2) throw new Error(`Invalid :nth-match() selector ${JSON.stringify(compound)}`);
            const indexText = commaParts.at(-1)!.trim();
            if (!/^[1-9]\d*$/.test(indexText)) throw new Error(`Invalid :nth-match index ${JSON.stringify(indexText)}`);
            const innerSelector = commaParts.slice(0, -1).join(',').trim();
            if (innerSelector === '') throw new Error(`Invalid :nth-match() selector ${JSON.stringify(compound)}`);
            pseudos.push({ kind: 'nth-match', arg: innerSelector, index: Number(indexText) });
            index = end - 1;
            continue;
          }
          if (isLayoutKind(kind)) {
            const commaParts = split(arg, (at) => (arg[at] === ',' ? 1 : 0));
            let innerSelector = arg.trim();
            let maxDistance: number | undefined;
            const maybeDist = commaParts.length >= 2 ? commaParts.at(-1)!.trim() : '';
            if (/^\d+(?:\.\d+)?$/.test(maybeDist)) {
              maxDistance = Number(maybeDist);
              innerSelector = commaParts.slice(0, -1).join(',').trim();
            }
            if (innerSelector === '') throw new Error(`Invalid :${kind}() selector ${JSON.stringify(compound)}`);
            pseudos.push({ kind, arg: innerSelector, maxDistance });
            index = end - 1;
            continue;
          }
          pseudos.push({ kind: kind === 'where' ? 'is' : kind, arg });
          index = end - 1;
          continue;
        }
      }
      cssText += char;
    }
    return { css: cssText.trim() === '' ? '*' : cssText, pseudos };
  };
  const widenForScope = (root: QueryRoot): QueryRoot => (nodeTypeOf(root) === 1 ? (parentOf(root as Element) ?? root) : root);
  const matchesSelectorList = (
    element: Element,
    listText: string,
    scope: Element | null,
    limit: Element | null,
    expanded: boolean,
    queryRoot: QueryRoot,
    light = false,
  ): boolean => {
    const items = split(listText, (index) => (listText[index] === ',' ? 1 : 0)).map((item) => {
      const trimmedItem = stripLeadingComments(item).trim();
      if (trimmedItem === '') throw new Error(`Invalid selector ${JSON.stringify(listText)}`);
      const raw = complex(trimmedItem);
      const compounds = raw.compounds.map(parseCompound);
      for (const parsed of compounds) {
        document.createDocumentFragment().querySelector(replaceScopePseudo(parsed.css));
      }
      return { compounds, combinators: raw.combinators, scoped: hasScopePseudo(trimmedItem, true), widensRoot: compounds.some((parsed) => hasScopePseudo(parsed.css, true)) };
    });
    const queried = lightRoot;
    return items.some(({ compounds, combinators, scoped, widensRoot }) => queryingIn(queried, () =>
      matchesFrom(element, compounds, combinators, compounds.length - 1, scope, limit, expanded || scoped, expanded || widensRoot, widensRoot ? widenForScope(queryRoot) : queryRoot, light)));
  };
  const hasLeadingCombinator = (source: string): boolean => {
    let quote = '';
    let bracketDepth = 0;
    let atStart = true;
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index]!;
      if (char === '\\') {
        index = cssEscapeEnd(source, index) - 1;
        atStart = false;
        continue;
      }
      if (quote !== '') {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '/' && source[index + 1] === '*') {
        const end = source.indexOf('*/', index + 2);
        index = end === -1 ? source.length : end + 1;
        continue;
      }
      if (/[ \t\n\f\r]/.test(char)) continue;
      if (char === '"' || char === "'") {
        quote = char;
        atStart = false;
        continue;
      }
      if (char === '[') bracketDepth += 1;
      else if (char === ']' && bracketDepth > 0) bracketDepth -= 1;
      const combinator = char === '>' || char === '+' || char === '~';
      if (bracketDepth === 0 && atStart && combinator) return true;
      atStart = bracketDepth === 0 && (char === '(' || char === ',');
    }
    return false;
  };
  const bindsScopeCache = new Map<string, boolean>();
  const bindsScope = (innerSelector: string): boolean => {
    let binds = bindsScopeCache.get(innerSelector);
    if (binds === undefined) {
      binds = hasScopePseudo(innerSelector, true) || hasLeadingCombinator(innerSelector);
      bindsScopeCache.set(innerSelector, binds);
    }
    return binds;
  };
  const cacheFor = <T>(cache: WeakMap<QueryRoot, WeakMap<object, Map<string, T>>>, queryRoot: QueryRoot, bound: Element | null, innerSelector: string): Map<string, T> => {
    let byBound = cache.get(queryRoot);
    if (byBound === undefined) {
      byBound = new WeakMap();
      cache.set(queryRoot, byBound);
    }
    const boundKey = bound !== null && bindsScope(innerSelector) ? bound : queryRoot;
    let byKey = byBound.get(boundKey);
    if (byKey === undefined) {
      byKey = new Map();
      byBound.set(boundKey, byKey);
    }
    return byKey;
  };
  const anchorCache = new WeakMap<QueryRoot, WeakMap<object, Map<string, Element[]>>>();
  const layoutAnchors = (queryRoot: QueryRoot, bound: Element | null, innerSelector: string, light: boolean): Element[] => {
    const byKey = cacheFor(anchorCache, queryRoot, bound, innerSelector);
    const cacheKey = `${light ? 'L:' : 'D:'}${innerSelector}`;
    let cached = byKey.get(cacheKey);
    if (cached === undefined) {
      cached = css(queryRoot, innerSelector, light, bound);
      byKey.set(cacheKey, cached);
    }
    return cached;
  };
  const nthMatchCache = new WeakMap<QueryRoot, WeakMap<object, Map<string, Element | null>>>();
  const nthMatchPick = (queryRoot: QueryRoot, bound: Element | null, innerSelector: string, index: number, light: boolean): Element | null => {
    const byKey = cacheFor(nthMatchCache, queryRoot, bound, innerSelector);
    const key = `${light ? 'L' : 'D'}:${index}:${innerSelector}`;
    if (byKey.has(key)) return byKey.get(key)!;
    const picked = css(queryRoot, innerSelector, light, bound)[index - 1] ?? null;
    byKey.set(key, picked);
    return picked;
  };
  const nestedScopeCache = new WeakMap<Element, Map<string, ReadonlySet<Element>>>();
  const matchesBase = (element: Element, compound: string, scope: Element | null): boolean => {
    if (hasScopePseudo(compound)) return element === scope && elMatches(element, replaceScopePseudo(compound));
    if (!hasScopePseudo(compound, true)) return elMatches(element, compound);
    if (scope === null) return false;
    if (element === scope) return elMatches(element, compound);
    let byCompound = nestedScopeCache.get(scope);
    if (byCompound === undefined) {
      byCompound = new Map();
      nestedScopeCache.set(scope, byCompound);
    }
    let matched = byCompound.get(compound);
    if (matched === undefined) {
      matched = new Set(rawQuerySelectorAll.call(scope, compound));
      byCompound.set(compound, matched);
    }
    return matched.has(element);
  };
  let layoutScores: Map<Element, number> | undefined;
  let leadIs: { readonly pseudo: PwPseudo; readonly scores: Map<Element, number> | undefined } | undefined;
  const withLayoutScores = <T,>(scores: Map<Element, number> | undefined, run: () => T): T => {
    const outer = layoutScores;
    layoutScores = scores;
    const result = run();
    layoutScores = outer;
    return result;
  };
  let lightRoot: Node | undefined;
  const queryingIn = <T,>(root: Node | undefined, run: () => T): T => {
    const outer = lightRoot;
    lightRoot = root;
    const result = run();
    lightRoot = outer;
    return result;
  };
  const leadOf = (compound: { readonly css: string; readonly pseudos: readonly PwPseudo[] }): PwPseudo | undefined =>
    (compound.css === '*' ? compound.pseudos.find((p) => p.kind === 'is' || p.kind === 'light' || p.kind === 'nth-match') : undefined);
  const matchesCompound = (
    element: Element,
    parsed: { readonly css: string; readonly pseudos: readonly PwPseudo[] },
    scope: Element | null,
    limit: Element | null,
    expanded: boolean,
    queryRoot: QueryRoot,
    light = false,
  ): boolean => {
    const { css: compound, pseudos } = parsed;
    const queried = lightRoot;
    lightRoot = undefined;
    const lead = queried === undefined ? undefined : leadOf(parsed);
    if (lead?.kind === 'light' && rootNodeOf(element) !== queried) return false;
    if (!matchesBase(element, compound, scope)) return false;
    for (const pseudo of pseudos) {
      if (pseudo.kind === 'visible') {
        if (!isVisible(element)) return false;
      } else if (pseudo.kind === 'text-is') {
        if (!pseudo.test(element)) return false;
      } else if (pseudo.kind === 'text' || pseudo.kind === 'text-matches') {
        if (!pseudo.test(element) || hasMatchingChild(element, pseudo.test)) return false;
      } else if (pseudo.kind === 'has-text') {
        if (!pseudo.test(element)) return false;
      } else if (pseudo.kind === 'has') {
        if (css(element, pseudo.arg, light).length === 0) return false;
      } else if (pseudo.kind === 'not') {
        if (matchesSelectorList(element, pseudo.arg, scope, limit, expanded, queryRoot, light)) return false;
      } else if (pseudo.kind === 'is') {
        const matchesList = (): boolean => queryingIn(pseudo === lead ? queried : undefined, () => matchesSelectorList(element, pseudo.arg, scope, limit, expanded, queryRoot, light));
        if (!(pseudo === leadIs?.pseudo ? withLayoutScores(leadIs.scores, matchesList) : matchesList())) return false;
      } else if (pseudo.kind === 'light') {
        if (!matchesSelectorList(element, pseudo.arg, scope, limit, expanded, queryRoot, true)) return false;
      } else if (pseudo.kind === 'nth-match') {
        if (element !== nthMatchPick(queryRoot, scope, pseudo.arg, pseudo.index, light)) return false;
      } else if (isLayoutPseudo(pseudo)) {
        const score = layoutScore(pseudo.kind, element, layoutAnchors(queryRoot, scope, pseudo.arg, light), pseudo.maxDistance);
        if (score === undefined) return false;
        layoutScores?.set(element, score);
      }
    }
    return true;
  };
  const matchesFrom = (
    element: Element,
    compounds: readonly { readonly css: string; readonly pseudos: readonly PwPseudo[] }[],
    combinators: readonly string[],
    at: number,
    scope: Element | null,
    limit: Element | null,
    allowLimit: boolean,
    expanded: boolean,
    queryRoot: QueryRoot,
    light = false,
  ): boolean => {
    if (element === limit && !(at === compounds.length - 1 ? allowLimit : expanded)) return false;
    if (limit !== null && element === parentOf(limit)) return false;
    if (!matchesCompound(element, compounds[at]!, scope, limit, expanded, queryRoot, light)) return false;
    if (at === 0) return true;
    if (element === limit && (element !== scope || (combinators[at - 1] !== '+' && combinators[at - 1] !== '~'))) return false;
    switch (combinators[at - 1]) {
      case '>': {
        const parent = light ? parentElOf(element) : parentOf(element);
        return parent !== null && matchesFrom(parent, compounds, combinators, at - 1, scope, limit, allowLimit, expanded, queryRoot, light);
      }
      case '+': {
        const previous = prevElSibling(element);
        return previous !== null && matchesFrom(previous, compounds, combinators, at - 1, scope, limit, allowLimit, expanded, queryRoot, light);
      }
      case '~': {
        for (let previous = prevElSibling(element); previous !== null; previous = prevElSibling(previous)) {
          if (matchesFrom(previous, compounds, combinators, at - 1, scope, limit, allowLimit, expanded, queryRoot, light)) return true;
        }
        return false;
      }
      default: {
        for (let ancestor = light ? parentElOf(element) : parentOf(element); ancestor !== null; ancestor = light ? parentElOf(ancestor) : parentOf(ancestor)) {
          if (matchesFrom(ancestor, compounds, combinators, at - 1, scope, limit, allowLimit, expanded, queryRoot, light)) return true;
          if (ancestor === limit || (limit !== null && ancestor === parentOf(limit))) break;
        }
        return false;
      }
    }
  };
  let probeDiv: HTMLDivElement | undefined;
  const validationProbe = (): HTMLDivElement => {
    probeDiv ??= document.createElement('div');
    return probeDiv;
  };
  const validateItems = (items: readonly { readonly compounds: readonly { readonly css: string; readonly pseudos: readonly PwPseudo[] }[] }[]): void => {
    const probe = validationProbe();
    for (const item of items) {
      for (const compound of item.compounds) {
        const native = hasScopePseudo(compound.css) ? replaceScopePseudo(compound.css) : compound.css;
        elMatches(probe, native);
        for (const pseudo of compound.pseudos) {
          if ('arg' in pseudo) validateCssSyntax(pseudo.arg);
        }
      }
    }
  };
  const parseTopLevelNthMatch = (trimmed: string): { readonly inner: string; readonly indexText: string } | null => {
    if (trimmed.slice(0, 11).toLowerCase() !== ':nth-match(' || !trimmed.endsWith(')')) return null;
    let depth = 0;
    let quote = '';
    let lastComma = -1;
    for (let i = ':nth-match('.length; i < trimmed.length - 1; i += 1) {
      const c = trimmed[i]!;
      if (c === '\\') {
        i = cssEscapeEnd(trimmed, i) - 1;
        continue;
      }
      if (quote !== '') {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '(' || c === '[') {
        depth += 1;
      } else if (c === ')' || c === ']') {
        depth -= 1;
        if (depth < 0) return null;
      } else if (depth === 0 && c === ',') {
        lastComma = i;
      }
    }
    if (depth !== 0 || lastComma === -1) return null;
    return {
      inner: trimmed.slice(':nth-match('.length, lastComma).trim(),
      indexText: trimmed.slice(lastComma + 1, -1).trim(),
    };
  };
  const validateCssSyntax = (text: string): void => {
    const trimmed = text.trim();
    const topNth = parseTopLevelNthMatch(trimmed);
    if (topNth !== null) {
      if (topNth.inner !== '') validateCssSyntax(topNth.inner);
      return;
    }
    const rawItems = split(text, (index) => (text[index] === ',' ? 1 : 0));
    const parsed = rawItems.map((raw) => {
      let trimmedItem = stripLeadingComments(raw).trim();
      if (trimmedItem === '') throw new Error(`Invalid selector ${JSON.stringify(text)}`);
      if (/^[>+~]/.test(trimmedItem)) trimmedItem = `:scope ${trimmedItem}`;
      return { compounds: complex(trimmedItem).compounds.map(parseCompound) };
    });
    validateItems(parsed);
  };
  const leadIsOf = (compound: { readonly css: string; readonly pseudos: readonly PwPseudo[] }): (PwPseudo & { readonly arg: string }) | undefined => {
    const lead = leadOf(compound);
    return lead?.kind === 'is' ? lead : undefined;
  };
  const sortsInDocOrder = (compound: { readonly css: string; readonly pseudos: readonly PwPseudo[] }): boolean => {
    const lead = leadIsOf(compound);
    if (lead === undefined) return false;
    const args = split(lead.arg, (idx) => (lead.arg[idx] === ',' ? 1 : 0));
    if (args.length > 1) return true;
    const inner = complex(stripLeadingComments(args[0] ?? '').trim()).compounds.at(-1);
    return inner !== undefined && sortsInDocOrder(parseCompound(inner));
  };
  const css = (scope: QueryRoot, text: string, light = false, bound?: Element | null): Element[] => {
    const trimmed = text.trim();
    const topNth = parseTopLevelNthMatch(trimmed);
    if (topNth !== null) {
      if (!/^[1-9]\d*$/.test(topNth.indexText)) throw new Error(`Invalid :nth-match index ${JSON.stringify(topNth.indexText)}`);
      const picked = css(scope, topNth.inner, light, bound)[Number(topNth.indexText) - 1];
      return picked === undefined ? [] : [picked];
    }
    const items = split(text, (index) => (text[index] === ',' ? 1 : 0)).map((item) => {
      let trimmedItem = stripLeadingComments(item).trim();
      if (trimmedItem === '') throw new Error(`Invalid selector ${JSON.stringify(text)}`);
      if (/^[>+~]/.test(trimmedItem)) trimmedItem = `:scope ${trimmedItem}`;
      const raw = complex(trimmedItem);
      const compounds = raw.compounds.map(parseCompound);
      for (const parsed of compounds) {
        document.createDocumentFragment().querySelector(replaceScopePseudo(parsed.css));
      }
      const hasOuterScope = (parsedList: readonly { readonly css: string; readonly pseudos: readonly PwPseudo[] }[]): boolean =>
        parsedList.some((parsed) =>
          hasScopePseudo(parsed.css)
          || parsed.pseudos.some((p) => (p.kind === 'is' || p.kind === 'not' || p.kind === 'light')
            && split(p.arg, (idx) => (p.arg[idx] === ',' ? 1 : 0)).some((sub) => hasOuterScope(complex(stripLeadingComments(sub).trim()).compounds.map(parseCompound)))),
        );
      const compoundCanMatchScope = (parsed: { readonly css: string; readonly pseudos: readonly PwPseudo[] }): boolean =>
        hasScopePseudo(parsed.css)
        || parsed.pseudos.some((p) => (p.kind === 'is' || p.kind === 'light')
          && split(p.arg, (idx) => (p.arg[idx] === ',' ? 1 : 0)).some((sub) => {
            const subRaw = complex(stripLeadingComments(sub).trim());
            return subRaw.combinators.length === 0 && compoundCanMatchScope(parseCompound(subRaw.compounds[0]!));
          }));
      const reachesFollowingSibling = (
        parsedList: readonly { readonly css: string; readonly pseudos: readonly PwPseudo[] }[],
        combinatorsList: readonly string[],
      ): boolean => {
        for (let i = 0; i < combinatorsList.length; i += 1) {
          if ((combinatorsList[i] === '+' || combinatorsList[i] === '~') && compoundCanMatchScope(parsedList[i]!)) return true;
        }
        return parsedList.some((parsed) =>
          parsed.pseudos.some((p) => (p.kind === 'is' || p.kind === 'light')
            && split(p.arg, (idx) => (p.arg[idx] === ',' ? 1 : 0)).some((sub) => {
              const subRaw = complex(stripLeadingComments(sub).trim());
              return reachesFollowingSibling(subRaw.compounds.map(parseCompound), subRaw.combinators);
            })));
      };
      const leadingSibling = reachesFollowingSibling(compounds, raw.combinators);
      const widensRoot = compounds.some((parsed) => hasScopePseudo(parsed.css, true));
      return { compounds, combinators: raw.combinators, scoped: hasOuterScope(compounds), leadingSibling, widensRoot };
    });
    const scoped = items.some((item) => item.scoped);
    const isElementScope = nodeTypeOf(scope) === 1;
    const widenedRoot = widenForScope(scope);
    const scopeRootNode = isElementScope ? rootNodeOf(scope) : scope;
    const ownScope = isElementScope && (bound === undefined || bound === scope);
    const from = bound ?? (isElementScope ? (scope as Element) : ((scope as Partial<Document>).documentElement ?? null));
    if (scoped && from !== null && nodeTypeOf(rootNodeOf(from)) === 11 && (rootNodeOf(from) as ShadowRoot).mode === 'closed') return [];
    const limit = isElementScope ? (scope as Element) : null;
    const useDocOrder = !light && (items.length > 1 || items.some((item) => sortsInDocOrder(item.compounds.at(-1)!)));
    const candidates: Element[] = [];
    if (scoped && ownScope) candidates.push(scope as Element);
    const deepTraversal = useDocOrder ? deepDocOrder : deep;
    const traverse = light ? shallow : deepTraversal;
    for (const el of traverse(scope)) candidates.push(el);
    const siblingCandidates = new Set<Element>();
    if (ownScope && items.some((item) => item.leadingSibling)) {
      const lightFirst = !light && !useDocOrder;
      const shadows: ShadowRoot[] = [];
      const add = (el: Element): void => {
        candidates.push(el);
        siblingCandidates.add(el);
      };
      for (let sibling = nextElSibling(scope as Element); sibling !== null; sibling = nextElSibling(sibling)) {
        for (const el of [sibling, ...(lightFirst || light ? shallow(sibling) : deepDocOrder(sibling))]) {
          add(el);
          const shadow = lightFirst ? shadowOf(el) : null;
          if (shadow !== null) shadows.push(shadow);
        }
      }
      for (const shadow of shadows) {
        for (const el of deep(shadow)) add(el);
      }
    }
    const hasPseudo = items.some((item) => item.compounds.some((c) => c.pseudos.length > 0));
    if (candidates.length === 0 || hasPseudo) {
      validateItems(items);
      if (candidates.length === 0) return [];
    }
    if (!scoped && !hasPseudo && !hasScopePseudo(text, true) && items.every((item) => item.combinators.length === 0)) return candidates.filter((element) => elMatches(element, text));
    const scores = new Map<Element, number>();
    const leadScores = new Map<Element, number>();
    const soleTerminal = items.length === 1 ? items[0]!.compounds.at(-1) : undefined;
    const lead = soleTerminal === undefined ? undefined : leadIsOf(soleTerminal);
    const outerLead = leadIs;
    leadIs = soleTerminal === undefined || lead === undefined ? undefined : { pseudo: lead, scores: sortsInDocOrder(soleTerminal) ? undefined : leadScores };
    const matched = withLayoutScores(items.length === 1 ? scores : undefined, () => candidates.filter((element) => {
      const fromSibling = siblingCandidates.has(element);
      return items.some((item) => {
        if (fromSibling && !item.leadingSibling) return false;
        return queryingIn(light ? undefined : scopeRootNode, () =>
          matchesFrom(element, item.compounds, item.combinators, item.compounds.length - 1, from, limit, item.scoped, item.widensRoot, item.widensRoot ? widenedRoot : scope, light));
      });
    }));
    leadIs = outerLead;
    if (scores.size === 0 && leadScores.size === 0) return matched;
    const rank = (byElement: ReadonlyMap<Element, number>, el: Element): number => byElement.get(el) ?? Number.MAX_SAFE_INTEGER;
    return matched
      .map((el, at) => ({ el, at }))
      .toSorted((a, b) => rank(scores, a.el) - rank(scores, b.el) || rank(leadScores, a.el) - rank(leadScores, b.el) || a.at - b.at)
      .map(({ el }) => el);
  };
  const queryText = (scope: QueryRoot, body: string, light = false): Element[] => {
    const trimmed = body.trim();
    const exact = trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")));
    const test = makeTextTest(body, 'engine');
    const candidates: Element[] = [];
    if (nodeTypeOf(scope) === 1) candidates.push(scope as Element);
    for (const el of light ? shallow(scope) : deep(scope)) candidates.push(el);
    return candidates.filter((element) => test(element) && (exact || !hasMatchingChild(element, test)));
  };
  const queryRole = (scope: QueryRoot, body: string): Element[] => {
    const trimmed = body.trim();
    const roleMatch = /^([a-z][a-z0-9-]*)/i.exec(trimmed);
    if (roleMatch === null) throw new Error(`Invalid role selector ${JSON.stringify(body)}`);
    const wantedRole = roleMatch[1]!.toLowerCase();
    let cursor = roleMatch[0].length;
    let nameTest: ((name: string) => boolean) | undefined;
    let descTest: ((description: string) => boolean) | undefined;
    let wantedChecked: boolean | 'mixed' | undefined;
    let wantedPressed: boolean | 'mixed' | undefined;
    let wantedSelected: boolean | undefined;
    let wantedExpanded: boolean | undefined;
    let wantedDisabled: boolean | undefined;
    let wantedLevel: number | undefined;
    let includeHidden = false;
    const CHECKED_ROLES = new Set(['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem']);
    const PRESSED_ROLES = new Set(['button']);
    const SELECTED_ROLES = new Set(['gridcell', 'option', 'row', 'tab', 'rowheader', 'columnheader', 'treeitem']);
    const EXPANDED_ROLES = new Set([
      'application', 'button', 'checkbox', 'combobox', 'gridcell', 'link', 'listbox', 'menuitem',
      'row', 'rowheader', 'tab', 'treeitem', 'columnheader', 'menuitemcheckbox', 'menuitemradio', 'switch',
    ]);
    const LEVEL_ROLES = new Set(['heading', 'listitem', 'row', 'treeitem']);
    const ARIA_DISABLED_ROLES = new Set([
      'application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem', 'scrollbar',
      'separator', 'tab', 'checkbox', 'columnheader', 'combobox', 'grid', 'listbox', 'menu', 'menubar',
      'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'row', 'rowheader', 'searchbox',
      'select', 'slider', 'spinbutton', 'switch', 'tablist', 'textbox', 'toolbar', 'tree', 'treegrid', 'treeitem',
    ]);
    const requireAttrRole = (attrName: string, supported: ReadonlySet<string>): void => {
      if (!supported.has(wantedRole)) {
        const listed = [...supported].toSorted().map((r) => `"${r}"`).join(', ');
        throw new Error(`"${attrName}" attribute is only supported for roles: ${listed}`);
      }
    };
    const requireEqOp = (attrName: string, hasVal: boolean, operator: string): void => {
      if (hasVal && operator !== '=') throw new Error(`"${attrName}" does not support "${operator}" matcher`);
    };
    while (cursor < trimmed.length) {
      while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
      if (cursor >= trimmed.length) break;
      if (trimmed[cursor] !== '[') throw new Error(`Invalid role selector ${JSON.stringify(body)}`);
      cursor += 1;
      while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
      const attrMatch = /^([a-z][a-z-]*)/i.exec(trimmed.slice(cursor));
      if (attrMatch === null) throw new Error(`Invalid attribute in role selector ${JSON.stringify(body)}`);
      const attr = attrMatch[1]!.toLowerCase();
      cursor += attrMatch[0].length;
      while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
      let hasValue = false;
      let op = '=';
      let rawVal = '';
      const opMatch = /^([~^$*|]?=)/.exec(trimmed.slice(cursor));
      if (opMatch !== null) {
        hasValue = true;
        op = opMatch[1]!;
        cursor += op.length;
        while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
        const start = cursor;
        if (trimmed[cursor] === '"' || trimmed[cursor] === "'") {
          const q = trimmed[cursor]!;
          cursor += 1;
          while (cursor < trimmed.length && trimmed[cursor] !== q) {
            if (trimmed[cursor] === '\\') cursor += 1;
            cursor += 1;
          }
          if (cursor >= trimmed.length) throw new Error(`Unterminated string in role selector ${JSON.stringify(body)}`);
          cursor += 1;
          const afterQuote = cursor;
          while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
          const flag = trimmed[cursor];
          const isCaseFlag = flag === 'i' || flag === 's' || flag === 'I' || flag === 'S';
          if (cursor < trimmed.length && isCaseFlag) {
            cursor += 1;
          } else {
            cursor = afterQuote;
          }
        } else if (trimmed[cursor] === '/') {
          cursor += 1;
          let inClass = false;
          while (cursor < trimmed.length && (trimmed[cursor] !== '/' || inClass)) {
            if (trimmed[cursor] === '\\') cursor += 1;
            else if (trimmed[cursor] === '[') inClass = true;
            else if (trimmed[cursor] === ']') inClass = false;
            cursor += 1;
          }
          if (cursor >= trimmed.length) throw new Error(`Unterminated regex in role selector ${JSON.stringify(body)}`);
          cursor += 1;
          while (cursor < trimmed.length && /[a-z]/i.test(trimmed[cursor]!)) cursor += 1;
        } else {
          while (cursor < trimmed.length && trimmed[cursor] !== ']' && !/\s/.test(trimmed[cursor]!)) cursor += 1;
        }
        rawVal = trimmed.slice(start, cursor).trim();
        while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
      }
      if (trimmed[cursor] !== ']') throw new Error(`Expected "]" in role selector ${JSON.stringify(body)}`);
      cursor += 1;
      const parseBool = (val: string): boolean => {
        if (!hasValue || val === 'true') return true;
        if (val === 'false') return false;
        throw new Error(`Invalid boolean value ${JSON.stringify(val)} for [${attr}] in role selector`);
      };
      const parseTri = (val: string): boolean | 'mixed' => {
        if (val === 'mixed' || val === '"mixed"' || val === "'mixed'") return 'mixed';
        return parseBool(val);
      };
      const compileTextAttr = (): ((value: string) => boolean) => {
        if (!hasValue) throw new Error(`role selector [${attr}] requires a value`);
        if (rawVal.startsWith('/') && rawVal.lastIndexOf('/') > 0) {
          const last = rawVal.lastIndexOf('/');
          const re = new RegExp(rawVal.slice(1, last), rawVal.slice(last + 1));
          return (value) => {
            re.lastIndex = 0;
            return re.test(value);
          };
        }
        let flag = '';
        let val = rawVal;
        const flagMatch = /^((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))\s*([isIS])?$/.exec(val);
        const quoted = flagMatch !== null;
        if (flagMatch !== null) {
          val = flagMatch[1]!;
          flag = (flagMatch[2] ?? '').toLowerCase();
        }
        const text = quoted ? unquote(val) : val;
        const caseInsensitive = flag === 'i';
        const normNeedle = caseInsensitive ? normalizeText(text).toLowerCase() : normalizeText(text);
        const normVal = (value: string): string => (caseInsensitive ? normalizeText(value).toLowerCase() : normalizeText(value));
        if (op === '^=') return (value) => normVal(value).startsWith(normNeedle);
        if (op === '$=') return (value) => normVal(value).endsWith(normNeedle);
        if (op === '*=') return (value) => normVal(value).includes(normNeedle);
        if (op === '~=') return (value) => normVal(value).split(/\s+/).includes(normNeedle);
        if (op === '|=') {
          return (value) => {
            const candidate = normVal(value);
            return candidate === normNeedle || candidate.startsWith(`${normNeedle}-`);
          };
        }
        return (value) => normVal(value) === normNeedle;
      };
      switch (attr) {
        case 'name':
          nameTest = compileTextAttr();
          break;
        case 'description':
          descTest = compileTextAttr();
          break;
        case 'checked':
          requireAttrRole(attr, CHECKED_ROLES);
          requireEqOp(attr, hasValue, op);
          wantedChecked = parseTri(rawVal);
          break;
        case 'pressed':
          requireAttrRole(attr, PRESSED_ROLES);
          requireEqOp(attr, hasValue, op);
          wantedPressed = parseTri(rawVal);
          break;
        case 'selected':
          requireAttrRole(attr, SELECTED_ROLES);
          requireEqOp(attr, hasValue, op);
          wantedSelected = parseBool(rawVal);
          break;
        case 'expanded':
          requireAttrRole(attr, EXPANDED_ROLES);
          requireEqOp(attr, hasValue, op);
          wantedExpanded = parseBool(rawVal);
          break;
        case 'disabled':
          requireEqOp(attr, hasValue, op);
          wantedDisabled = parseBool(rawVal);
          break;
        case 'level': {
          requireAttrRole(attr, LEVEL_ROLES);
          if (!hasValue || op !== '=') throw new Error('"level" attribute must be compared to a number');
          const parsedLevel = Number(rawVal);
          if (!Number.isInteger(parsedLevel) || parsedLevel < 1) throw new Error(`Invalid [level=${rawVal}] in role selector`);
          wantedLevel = parsedLevel;
          break;
        }
        case 'include-hidden':
          requireEqOp(attr, hasValue, op);
          includeHidden = parseBool(rawVal);
          break;
        default:
          throw new Error(`Unsupported attribute [${attr}] in role selector`);
      }
    }
    const VALID_ARIA_ROLES = new Set([
      'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption', 'cell', 'checkbox',
      'code', 'columnheader', 'combobox', 'complementary', 'contentinfo', 'definition', 'deletion', 'dialog', 'directory',
      'document', 'emphasis', 'feed', 'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
      'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'mark', 'marquee', 'math', 'menu', 'menubar',
      'menuitem', 'menuitemcheckbox', 'menuitemradio', 'meter', 'navigation', 'none', 'note', 'option', 'paragraph',
      'presentation', 'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar',
      'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript', 'superscript', 'switch',
      'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid',
      'treeitem',
    ]);
    const SECTIONING_TAGS = new Set(['article', 'aside', 'main', 'nav', 'section']);
    const SECTIONING_ROLES = new Set(['article', 'complementary', 'main', 'navigation', 'region']);
    const focusableControls = new Set(['button', 'input', 'select', 'textarea', 'summary']);
    const tableRoles = new Set(['rowgroup', 'row', 'cell', 'gridcell', 'columnheader', 'rowheader']);
    const tablePresentationParents = new Map([
      ['td', ['tr']], ['th', ['tr']], ['tr', ['thead', 'tbody', 'tfoot', 'table']],
      ['thead', ['table']], ['tbody', ['table']], ['tfoot', ['table']],
    ]);
    const globalAriaAttributes = [
      'aria-atomic', 'aria-busy', 'aria-controls', 'aria-current', 'aria-describedby', 'aria-details', 'aria-dropeffect',
      'aria-flowto', 'aria-grabbed', 'aria-hidden', 'aria-keyshortcuts', 'aria-label', 'aria-labelledby', 'aria-live',
      'aria-owns', 'aria-relevant', 'aria-roledescription',
    ];
    const hasGlobalAriaOrFocus = (el: Element): boolean => {
      if (globalAriaAttributes.some((name) => hasAttr(el, name))) return true;
      const tabindex = getAttr(el, 'tabindex');
      if (tabindex !== null && tabindex.trim() !== '') return true;
      const tag = tagOf(el).toLowerCase();
      if (focusableControls.has(tag)) return !hasAttr(el, 'disabled');
      if ((tag === 'a' || tag === 'area') && hasAttr(el, 'href')) return true;
      return false;
    };
    const nativeRoles = new Map([
      ['button', 'button'], ['textarea', 'textbox'], ['option', 'option'],
      ['fieldset', 'group'], ['details', 'group'], ['optgroup', 'group'],
      ['figure', 'figure'], ['meter', 'meter'], ['svg', 'img'],
      ['h1', 'heading'], ['h2', 'heading'], ['h3', 'heading'], ['h4', 'heading'], ['h5', 'heading'], ['h6', 'heading'],
      ['ul', 'list'], ['ol', 'list'], ['menu', 'list'], ['li', 'listitem'],
      ['nav', 'navigation'], ['main', 'main'], ['aside', 'complementary'], ['article', 'article'],
      ['table', 'table'], ['thead', 'rowgroup'], ['tbody', 'rowgroup'], ['tfoot', 'rowgroup'], ['tr', 'row'],
      ['dialog', 'dialog'], ['progress', 'progressbar'], ['hr', 'separator'], ['output', 'status'],
      ['p', 'paragraph'], ['strong', 'strong'], ['em', 'emphasis'], ['code', 'code'], ['blockquote', 'blockquote'],
      ['caption', 'caption'], ['datalist', 'listbox'], ['dd', 'definition'], ['del', 'deletion'], ['s', 'deletion'],
      ['ins', 'insertion'], ['mark', 'mark'], ['math', 'math'], ['sub', 'subscript'], ['sup', 'superscript'],
      ['dfn', 'term'], ['dt', 'term'], ['time', 'time'], ['search', 'search'],
    ]);
    const tableHeaderRole = (el: Element): string | null => {
      const scopeAttr = getAttr(el, 'scope')?.toLowerCase();
      if (scopeAttr === 'row' || scopeAttr === 'rowgroup') return 'rowheader';
      if (scopeAttr === 'col' || scopeAttr === 'colgroup') return 'columnheader';
      const previous = prevElSibling(el);
      const next = nextElSibling(el);
      if (previous === null && next === null) {
        const tr = parentElOf(el);
        const table = tr !== null && tagOf(tr).toLowerCase() === 'tr' ? elClosest(tr, 'table') : null;
        return table !== null && (table as HTMLTableElement).rows.length <= 1 ? null : 'columnheader';
      }
      if (previous !== null && tagOf(previous).toLowerCase() === 'th' && next !== null && tagOf(next).toLowerCase() === 'th') return 'columnheader';
      const hasDataNeighbor = [previous, next].some((cell) =>
        cell !== null && tagOf(cell).toLowerCase() === 'td' && (textContentOf(cell).trim() !== '' || cell.children.length > 0));
      return hasDataNeighbor ? 'rowheader' : 'columnheader';
    };
    const inputRole = (input: HTMLInputElement): string | null => {
      const type = (input.type || 'text').toLowerCase();
      if (input.list !== null && ['text', 'search', 'tel', 'url', 'email'].includes(type)) return 'combobox';
      if (['button', 'submit', 'reset', 'image', 'file'].includes(type)) return 'button';
      if (type === 'checkbox' || type === 'radio') return type;
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      return type === 'hidden' ? null : 'textbox';
    };
    const rawAriaLabelledByElements: ((this: Element) => readonly Element[] | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'ariaLabelledByElements')?.get;
    const hasLandmarkName = (el: Element): boolean => {
      if (hasAttr(el, 'aria-label') || hasAttr(el, 'aria-labelledby')) return true;
      const labelledBy = rawAriaLabelledByElements?.call(el);
      return (labelledBy?.length ?? 0) > 0;
    };
    const nativeRoleOf = (el: Element): string | null => {
      const tag = tagOf(el).toLowerCase();
      switch (tag) {
        case 'html':
          return el === ownerDocOf(el).documentElement ? 'document' : null;
        case 'a':
        case 'area':
          return hasAttr(el, 'href') ? 'link' : null;
        case 'input':
          return inputRole(el as HTMLInputElement);
        case 'select':
          return hasAttr(el, 'multiple') || (el as HTMLSelectElement).size > 1 ? 'listbox' : 'combobox';
        case 'img':
          if (getAttr(el, 'alt') === '' && !hasAttr(el, 'title') && !hasGlobalAriaOrFocus(el)) return 'presentation';
          return 'img';
        case 'header':
        case 'footer': {
          for (let at = parentOf(el); at !== null; at = parentOf(at)) {
            const atRole = explicitRoleOf(at);
            if (atRole !== null ? SECTIONING_ROLES.has(atRole) : SECTIONING_TAGS.has(tagOf(at).toLowerCase())) return null;
          }
          return tag === 'header' ? 'banner' : 'contentinfo';
        }
        case 'form':
          return hasLandmarkName(el) ? 'form' : null;
        case 'section':
          return hasLandmarkName(el) ? 'region' : null;
        case 'td': {
          const table = elClosest(el, 'table');
          const tableRole = table?.getAttribute('role')?.trim().split(/\s+/).find((tok) => VALID_ARIA_ROLES.has(tok.toLowerCase()))?.toLowerCase();
          return tableRole === 'grid' || tableRole === 'treegrid' ? 'gridcell' : 'cell';
        }
        case 'th':
          return tableHeaderRole(el);
        default:
          return nativeRoles.get(tag) ?? null;
      }
    };
    const explicitRoleOf = (el: Element): string | null => {
      const roleAttr = getAttr(el, 'role');
      if (roleAttr !== null && roleAttr.trim() !== '') {
        for (const token of roleAttr.trim().split(/\s+/)) {
          const lower = token.toLowerCase();
          if (!VALID_ARIA_ROLES.has(lower)) continue;
          if ((lower === 'presentation' || lower === 'none') && hasGlobalAriaOrFocus(el)) break;
          return lower;
        }
      }
      return null;
    };
    const isPresentationalRole = (role: string | null): boolean => role === 'presentation' || role === 'none';
    const inheritsPresentation = (el: Element, nativeRole: string): boolean => {
      if (hasGlobalAriaOrFocus(el)) return false;
      if (nativeRole === 'listitem') {
        const list = parentElOf(el);
        if (list !== null && (tagOf(list) === 'UL' || tagOf(list) === 'OL' || tagOf(list) === 'MENU')) {
          return isPresentationalRole(explicitRoleOf(list));
        }
        return false;
      }
      if (tagOf(el) === 'DT' || tagOf(el) === 'DD') {
        let parent = parentElOf(el);
        if (parent !== null && tagOf(parent) === 'DIV') {
          if (isPresentationalRole(explicitRoleOf(parent))) return true;
          parent = parentElOf(parent);
        }
        return parent !== null && tagOf(parent) === 'DL' && isPresentationalRole(explicitRoleOf(parent));
      }
      if (tableRoles.has(nativeRole)) {
        for (let at = el, parent = parentElOf(el); parent !== null; at = parent, parent = parentElOf(parent)) {
          if (!tablePresentationParents.get(tagOf(at).toLowerCase())?.includes(tagOf(parent).toLowerCase())) return false;
          if (isPresentationalRole(explicitRoleOf(parent))) return true;
        }
      }
      return false;
    };
    const implicitRoleOf = (el: Element): string | null => {
      const explicit = explicitRoleOf(el);
      if (explicit !== null) return explicit;
      const native = nativeRoleOf(el);
      if (native !== null && inheritsPresentation(el, native)) return 'presentation';
      return native;
    };
    const contentRoles = new Set([
      'button', 'cell', 'checkbox', 'columnheader', 'gridcell', 'heading', 'link', 'menuitem',
      'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'row', 'rowheader', 'switch', 'tab', 'tooltip', 'treeitem',
    ]);
    const CONTENT_DESCENDANT_ROLES = new Set([
      'caption', 'code', 'contentinfo', 'definition', 'deletion', 'emphasis', 'insertion', 'list', 'listitem',
      'mark', 'none', 'paragraph', 'presentation', 'region', 'row', 'rowgroup', 'section', 'strong',
      'subscript', 'superscript', 'table', 'term', 'time',
    ]);
    const EMBEDDED_CONTROL_ROLES = new Set([
      'textbox', 'searchbox', 'combobox', 'listbox', 'progressbar', 'scrollbar', 'slider', 'spinbutton', 'meter',
    ]);
    const addsContentToName = (role: string | null): boolean =>
      role === null || contentRoles.has(role) || CONTENT_DESCENDANT_ROLES.has(role);
    const isAriaHidden = (el: Element): boolean => {
      for (let at: Element | null = el; at !== null; at = parentOf(at)) {
        if (getAttr(at, 'aria-hidden')?.toLowerCase() === 'true') return true;
      }
      if (el instanceof HTMLOptionElement || el instanceof HTMLOptGroupElement) {
        if (el.hidden) return true;
        const ownStyle = getComputedStyle(el);
        if (ownStyle.display === 'none') return true;
        if (el instanceof HTMLOptionElement) {
          const group = parentElOf(el);
          if (group instanceof HTMLOptGroupElement && getComputedStyle(group).display === 'none') return true;
        }
        const select = elClosest(el, 'select');
        if (select !== null) return isAriaHidden(select);
        return ownStyle.visibility === 'hidden' || !elCheckVisible(el);
      }
      const style = getComputedStyle(el);
      if (style.display === 'contents') {
        const assigned = el instanceof HTMLSlotElement ? el.assignedNodes() : [];
        for (const child of assigned.length > 0 ? assigned : Array.from(rawChildNodesOf(el))) {
          if (nodeTypeOf(child) === 1 && !isAriaHidden(child as Element)) return false;
          if (nodeTypeOf(child) === 3) {
            const range = ownerDocOf(el).createRange();
            range.selectNode(child);
            const box = range.getBoundingClientRect();
            if (box.width > 0 && box.height > 0) return false;
          }
        }
        return true;
      }
      return !elCheckVisible(el);
    };
    const cssContentTextOf = (el: Element, style: CSSStyleDeclaration, pseudo: boolean): string | null => {
      if (style.display === 'none' || style.visibility === 'hidden') return null;
      const value = style.content;
      if (value === '' || value === 'none' || value === 'normal') return null;
      const tokens: string[] = [];
      const token = /\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[-\w]+\((?:[^()"']|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*\)|\/|[-\w]+)/gy;
      let match: RegExpExecArray | null;
      let end = 0;
      while ((match = token.exec(value)) !== null) {
        tokens.push(match[1]!);
        end = token.lastIndex;
      }
      if (value.slice(end).trim() !== '' || (!pseudo && !tokens.includes('/'))) return null;
      let text = '';
      for (const part of tokens.slice(tokens.lastIndexOf('/') + 1)) {
        const attribute = /^attr\(\s*([-\w]+)\s*\)$/.exec(part);
        if (attribute !== null) text += getAttr(el, attribute[1]!) ?? '';
        else if (part.startsWith('"') || part.startsWith("'")) text += unquote(part, true);
        else return null;
      }
      return text;
    };
    const pseudoContentOf = (el: Element, pseudo: '::before' | '::after'): string => {
      const style = getComputedStyle(el, pseudo);
      const text = cssContentTextOf(el, style, true);
      if (text === null) return '';
      return style.display === 'inline' ? text : ` ${text} `;
    };
    const RANGE_ROLES = new Set(['progressbar', 'scrollbar', 'slider', 'spinbutton', 'meter']);
    const embeddedControlValueOf = (el: Element, visited: Set<Element>, inReference: boolean, hiddenAllowed: boolean): string | null => {
      const role = implicitRoleOf(el);
      if (role === null) return null;
      if (el instanceof HTMLInputElement && el.type === 'password') return '';
      if (role === 'textbox' || role === 'searchbox') {
        return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (textContentOf(el) ?? '');
      }
      if (role === 'combobox' || role === 'listbox') {
        let selected: Element[];
        if (el instanceof HTMLSelectElement) {
          selected = Array.from(el.selectedOptions);
          if (selected.length === 0 && el.options.length > 0) selected.push(el.options[0]!);
        } else {
          const listbox = role === 'combobox' ? ariaOwnedOf(el).find((owned) => implicitRoleOf(owned) === 'listbox') : el;
          selected = listbox === undefined
            ? []
            : ariaOwnedOf(listbox).filter((owned) => getAttr(owned, 'aria-selected')?.toLowerCase() === 'true' && implicitRoleOf(owned) === 'option');
        }
        if (selected.length === 0 && el instanceof HTMLInputElement) return el.value;
        return selected
          .map((opt) => {
            if (hiddenAllowed || !isAriaHidden(opt)) return rawAccTextOf(opt, visited, inReference, hiddenAllowed, true);
            visited.add(opt);
            return '';
          })
          .join(' ');
      }
      if (RANGE_ROLES.has(role)) {
        if (hasAttr(el, 'aria-valuetext')) return getAttr(el, 'aria-valuetext') ?? '';
        if (hasAttr(el, 'aria-valuenow')) return getAttr(el, 'aria-valuenow') ?? '';
        return getAttr(el, 'value') ?? '';
      }
      return null;
    };
    const ariaOwnedOf = (el: Element): Element[] => {
      const owned: Element[] = [];
      const collect = (parent: Element): void => {
        for (let child = firstElChild(parent); child !== null; child = nextElSibling(child)) {
          owned.push(child);
          collect(child);
        }
      };
      collect(el);
      const owns = getAttr(el, 'aria-owns');
      if (owns !== null && owns.trim() !== '') {
        const root = rootNodeOf(el) as Document | ShadowRoot;
        for (const id of owns.trim().split(/\s+/)) {
          const target = 'getElementById' in root ? root.getElementById(id) : ownerDocOf(el).getElementById(id);
          if (target === null) continue;
          owned.push(target);
          collect(target);
        }
      }
      return owned;
    };
    const labelledByTargetsOf = (el: Element): readonly Element[] => {
      const reflected = rawAriaLabelledByElements?.call(el);
      if (reflected !== undefined && reflected !== null && reflected.length > 0) return Array.from(reflected);
      const labelledBy = getAttr(el, 'aria-labelledby');
      if (!labelledBy) return [];
      const root = rootNodeOf(el) as Document | ShadowRoot;
      return labelledBy
        .trim()
        .split(/\s+/)
        .map((id): Element | null => ('getElementById' in root ? root.getElementById(id) : ownerDocOf(el).getElementById(id)))
        .filter((node): node is Element => node !== null);
    };
    const namingTags = new Map([['fieldset', 'legend'], ['figure', 'figcaption'], ['table', 'caption']]);
    const svgTitleOf = (el: Element): string | null => {
      if (namespaceOf(el) !== 'http://www.w3.org/2000/svg') return null;
      for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
        if (namespaceOf(child) === 'http://www.w3.org/2000/svg' && tagOf(child).toLowerCase() === 'title') {
          return rawAccTextOf(child, new Set(), true, includeHidden || isAriaHidden(child), false);
        }
      }
      return null;
    };
    const namingChild = (el: Element, tag: string): Element | undefined => {
      const namingTag = namingTags.get(tag);
      if (namingTag === undefined) return undefined;
      for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
        if (tagOf(child).toLowerCase() === namingTag) return child;
      }
      return undefined;
    };
    const visibilityHidesFromName = (element: Element, style: CSSStyleDeclaration): boolean =>
      style.display !== 'contents' && style.visibility !== 'visible' && !(element instanceof HTMLOptionElement && elClosest(element, 'select') !== null);
    const hiddenFromName = (element: Element, style: CSSStyleDeclaration): boolean =>
      getAttr(element, 'aria-hidden')?.toLowerCase() === 'true'
      || style.display === 'none'
      || visibilityHidesFromName(element, style)
      || (style.display === 'contents' && !(element instanceof HTMLSlotElement) && shadowOf(element) === null && isAriaHidden(element));
    const ownedHiddenFromName = (element: Element, style: CSSStyleDeclaration): boolean => hiddenFromName(element, style) || isAriaHidden(element);
    const rawAccTextOf = (el: Element, visited: Set<Element>, inReference = false, hiddenAllowed = false, embedded = false, fromContent = false, inDescription?: boolean): string => {
      if (skipForText(el) || visited.has(el)) return '';
      if (!inReference) {
        const refTargets = labelledByTargetsOf(el);
        if (refTargets.length > 0) {
          const refParts = refTargets
            .map((node) => rawAccTextOf(node, visited, true, hiddenAllowed || (node !== el && isAriaHidden(node)), false, false).trim())
            .filter(Boolean);
          if (refParts.length > 0) return refParts.join(' ');
        }
      }
      visited.add(el);
      if ((embedded || inReference) && !labelledByTargetsOf(el).includes(el)) {
        const embeddedVal = embeddedControlValueOf(el, visited, inReference, hiddenAllowed);
        if (embeddedVal !== null) return embeddedVal;
      }
      const ariaLabel = getAttr(el, 'aria-label');
      if (ariaLabel !== null && ariaLabel.trim() !== '') return ariaLabel;
      const tag = tagOf(el).toLowerCase();
      if (tag === 'br') return ' ';
      const presentational = isPresentationalRole(implicitRoleOf(el));
      if (!presentational && (tag === 'img' || (el instanceof HTMLInputElement && el.type === 'image'))) {
        const labels = inReference ? [] : labelsOf(el);
        if (labels.length > 0) {
          return labels.map((label) => normalizeText(rawAccTextOf(label, visited, false, includeHidden || isAriaHidden(label), false))).filter(Boolean).join(' ');
        }
        return getAttr(el, 'alt') ?? getAttr(el, 'title') ?? '';
      }
      const buttonInput = buttonInputTextOf(el);
      if (buttonInput !== null) return buttonInput;
      const figcaption = figcaptionTextOf(el, presentational, visited, inReference, hiddenAllowed, inDescription);
      if (figcaption !== null) return figcaption;
      const controlText = controlTextOf(el, presentational, visited, embedded, inDescription === true);
      if (controlText !== null) return controlText;
      const svgTitle = presentational ? null : svgTitleOf(el);
      if (svgTitle !== null) return svgTitle;
      if (el instanceof HTMLOptionElement || el instanceof HTMLOptGroupElement) {
        const optionLabel = getAttr(el, 'label');
        if (optionLabel !== null && optionLabel.trim() !== '') return optionLabel;
      }
      const parts: string[] = [];
      const before = pseudoContentOf(el, '::before');
      if (before !== '') parts.push(before);
      const ownContent = cssContentTextOf(el, getComputedStyle(el), false);
      if (ownContent !== null) parts.push(ownContent);
      const childNodesOf = (node: Element): ChildNode[] => {
        if (ownContent !== null) return [];
        if (node instanceof HTMLSlotElement) {
          const assigned = node.assignedNodes();
          if (assigned.length > 0) return assigned as ChildNode[];
        }
        const nodeShadow = shadowOf(node);
        if (nodeShadow !== null) {
          const shadowChildren = Array.from(rawChildNodesOf(nodeShadow));
          if (!hiddenAllowed) return shadowChildren;
          const unassignedLight = Array.from(rawChildNodesOf(node)).filter((child) => {
            if (nodeTypeOf(child) === 1) return (child as Element).assignedSlot === null;
            if (nodeTypeOf(child) === 3) return (child as Text).assignedSlot === null;
            return false;
          });
          return [...unassignedLight, ...shadowChildren];
        }
        const children = Array.from(rawChildNodesOf(node));
        if (hiddenAllowed || !(node instanceof HTMLDetailsElement) || node.open) return children;
        const summary = children.find((child) => nodeTypeOf(child) === 1 && tagOf(child as Element).toLowerCase() === 'summary');
        return summary === undefined ? [] : [summary];
      };
      const appendDescendant = (childEl: Element, childStyle: CSSStyleDeclaration): void => {
        const childRole = implicitRoleOf(childEl);
        const childTag = tagOf(childEl).toLowerCase();
        const isTableOrNonContent = fromContent && (
          (childTag === 'table' && childRole !== 'presentation' && childRole !== 'none')
          || (childRole !== null && !addsContentToName(childRole) && !EMBEDDED_CONTROL_ROLES.has(childRole))
        );
        if (isTableOrNonContent) {
          if (visited.has(childEl)) return;
          let childLabel: string | null = null;
          const refTargets = inReference ? [] : labelledByTargetsOf(childEl);
          if (refTargets.length > 0) {
            const named = refTargets
              .filter((node) => !visited.has(node))
              .map((node) => normalizeText(rawAccTextOf(node, visited, true, hiddenAllowed || (node !== childEl && isAriaHidden(node)), false, false)))
              .filter(Boolean)
              .join(' ');
            if (named !== '') childLabel = named;
          }
          visited.add(childEl);
          if (childLabel === null) {
            const childAriaLabel = getAttr(childEl, 'aria-label');
            if (childAriaLabel !== null && childAriaLabel.trim() !== '') childLabel = childAriaLabel;
          }
          if (childLabel === null) {
            const child = namingChild(childEl, childTag);
            if (child !== undefined) {
              const caption = normalizeText(rawAccTextOf(child, visited, inReference, hiddenAllowed || isAriaHidden(child), false, false));
              if (caption !== '') childLabel = caption;
            } else if (childTag === 'table') {
              const summary = getAttr(childEl, 'summary');
              if (summary !== null && summary !== '') childLabel = summary;
            }
          }
          if (childLabel === null && !(childTag === 'table' && addsContentToName(childRole))) {
            const childSvgTitle = svgTitleOf(childEl);
            const candidates = childRole === 'img'
              ? [getAttr(childEl, 'alt'), childSvgTitle, getAttr(childEl, 'title')]
              : [childSvgTitle, getAttr(childEl, 'title')];
            for (const candidate of candidates) {
              if (candidate !== null && candidate.trim() !== '') {
                childLabel = candidate;
                break;
              }
            }
          }
          if (childLabel === null && childTag === 'table' && addsContentToName(childRole)) {
            visited.delete(childEl);
          } else {
            const trimmedLabel = childLabel === null ? '' : normalizeText(childLabel);
            const inline = childStyle.display === 'inline';
            if (!inline) parts.push(' ');
            if (trimmedLabel !== '') parts.push(trimmedLabel);
            if (!inline) parts.push(' ');
            return;
          }
        }
        const sub = rawAccTextOf(childEl, visited, inReference, hiddenAllowed, !inDescription, fromContent, inDescription);
        const inline = tagOf(childEl) !== 'BR' && childStyle.display === 'inline';
        if (!inline) parts.push(' ');
        if (sub !== '') parts.push(sub);
        if (!inline) parts.push(' ');
      };
      for (const child of childNodesOf(el)) {
        if (nodeTypeOf(child) === 3) {
          const v = child.nodeValue ?? '';
          if (v !== '') parts.push(v);
        } else if (nodeTypeOf(child) === 1) {
          const childEl = child as Element;
          if (!hiddenAllowed && (childEl instanceof SVGTitleElement || childEl instanceof SVGDescElement)) continue;
          const childStyle = getComputedStyle(childEl);
          if (!hiddenAllowed && hiddenFromName(childEl, childStyle)) {
            visited.add(childEl);
            continue;
          }
          appendDescendant(childEl, childStyle);
        }
      }
      const owns = ownContent === null ? getAttr(el, 'aria-owns') : null;
      if (owns !== null && owns.trim() !== '') {
        const root = rootNodeOf(el) as Document | ShadowRoot;
        for (const id of owns.trim().split(/\s+/)) {
          const owned = 'getElementById' in root ? root.getElementById(id) : ownerDocOf(el).getElementById(id);
          if (owned === null || visited.has(owned)) continue;
          const ownedStyle = getComputedStyle(owned);
          if (!hiddenAllowed && ownedHiddenFromName(owned, ownedStyle)) continue;
          appendDescendant(owned, ownedStyle);
        }
      }
      const after = pseudoContentOf(el, '::after');
      if (after !== '') parts.push(after);
      const joined = parts.join('');
      if (joined !== '' || presentational) return joined;
      const title = getAttr(el, 'title');
      return title === null ? '' : title.trim();
    };
    const labelsByRoot = new Map<Node, Map<Element, HTMLLabelElement[]>>();
    const labelsOf = (el: Element): readonly HTMLLabelElement[] => {
      const root = rootNodeOf(el) as Document | ShadowRoot;
      let byControl = labelsByRoot.get(root);
      if (byControl === undefined) {
        byControl = new Map();
        labelsByRoot.set(root, byControl);
        const controlOf = Object.getOwnPropertyDescriptor(HTMLLabelElement.prototype, 'control')?.get;
        if (controlOf !== undefined && typeof root.querySelectorAll === 'function') {
          for (const label of Array.from(root.querySelectorAll('label'))) {
            if (label.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
            const control = controlOf.call(label) as Element | null;
            if (control === null) continue;
            const labels = byControl.get(control);
            if (labels === undefined) byControl.set(control, [label]);
            else labels.push(label);
          }
        }
      }
      return byControl.get(el) ?? [];
    };
    const NAME_PROHIBITED_ROLES = new Set([
      'caption', 'code', 'definition', 'deletion', 'emphasis', 'generic', 'insertion', 'mark', 'none', 'paragraph', 'presentation', 'strong', 'subscript', 'superscript', 'term', 'time',
    ]);
    const PLACEHOLDER_INPUT_TYPES = new Set(['text', 'password', 'number', 'search', 'tel', 'email', 'url']);
    const NATIVE_CONTROL_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'METER', 'PROGRESS']);
    const outputTextOf = (el: Element, presentational: boolean, visited: Set<Element>): string | null => {
      if (presentational || tagOf(el) !== 'OUTPUT' || labelledByTargetsOf(el).length > 0) return null;
      const labels = labelsOf(el);
      if (labels.length === 0) return getAttr(el, 'title') ?? '';
      return labels.map((label) => normalizeText(rawAccTextOf(label, visited, false, includeHidden || isAriaHidden(label), false))).filter(Boolean).join(' ');
    };
    const buttonInputTextOf = (el: Element): string | null => {
      if (!(el instanceof HTMLInputElement && (el.type === 'button' || el.type === 'submit' || el.type === 'reset'))) return null;
      const value = inputValueOf(el).trim();
      if (value !== '') return value;
      if (el.type === 'submit') return 'Submit';
      if (el.type === 'reset') return 'Reset';
      const btnTitle = getAttr(el, 'title');
      return btnTitle === null ? '' : btnTitle.trim();
    };
    const figcaptionTextOf = (el: Element, presentational: boolean, visited: Set<Element>, inReference: boolean, hiddenAllowed: boolean, inDescription: boolean | undefined): string | null => {
      const caption = !presentational && tagOf(el) === 'FIGURE' && labelledByTargetsOf(el).length === 0 ? namingChild(el, 'figure') : undefined;
      return caption === undefined ? null : rawAccTextOf(caption, visited, inReference, hiddenAllowed || isAriaHidden(caption), false, false, inDescription);
    };
    const nativeControlTextOf = (el: Element, visited: Set<Element>): string | null => {
      if (isPresentationalRole(implicitRoleOf(el))) return null;
      const labels = labelsOf(el);
      if (labels.length > 0) {
        return labels.map((label) => normalizeText(rawAccTextOf(label, visited, false, includeHidden || isAriaHidden(label), false))).filter(Boolean).join(' ');
      }
      if (namespaceOf(el) !== 'http://www.w3.org/1999/xhtml' || !NATIVE_CONTROL_TAGS.has(tagOf(el))) return null;
      if (el instanceof HTMLInputElement && el.type === 'file') return 'Choose File';
      const title = (getAttr(el, 'title') ?? '').trim();
      const placeholderNamed = tagOf(el) === 'TEXTAREA' || (el instanceof HTMLInputElement && PLACEHOLDER_INPUT_TYPES.has(el.type));
      if (title !== '' || !placeholderNamed) return title;
      return (getAttr(el, 'placeholder') ?? '').trim();
    };
    const controlTextOf = (el: Element, presentational: boolean, visited: Set<Element>, embedded: boolean, inDescription: boolean): string | null => {
      const native = embedded || (inDescription && labelledByTargetsOf(el).length === 0);
      return outputTextOf(el, presentational, visited) ?? (native ? nativeControlTextOf(el, visited) : null);
    };
    const accTextOf = (el: Element, inReference = false, fromContent = false): string => normalizeText(rawAccTextOf(el, new Set(), inReference, includeHidden, false, fromContent));
    const nameOf = (el: Element, role: string): string => {
      if (NAME_PROHIBITED_ROLES.has(role)) return '';
      const labelledByTargets = labelledByTargetsOf(el);
      if (labelledByTargets.length > 0) {
        const visited = new Set<Element>();
        const parts = labelledByTargets
          .map((node) => normalizeText(rawAccTextOf(node, visited, true, includeHidden || isAriaHidden(node), false)))
          .filter(Boolean);
        if (parts.length > 0) return parts.join(' ');
      }
      const ariaLabel = getAttr(el, 'aria-label');
      if (ariaLabel !== null && ariaLabel.trim() !== '') return normalizeText(ariaLabel);
      const isHtmlNs = namespaceOf(el) === 'http://www.w3.org/1999/xhtml';
      const local = localNameOf(el);
      const tag = tagOf(el).toLowerCase();
      if (isHtmlNs && local === 'input') {
        const input = el as Partial<HTMLInputElement>;
        if (input.type === 'button' || input.type === 'submit' || input.type === 'reset') {
          const value = inputValueOf(el as HTMLInputElement);
          if (value.trim() !== '') return normalizeText(value);
          if (input.type === 'submit') return 'Submit';
          if (input.type === 'reset') return 'Reset';
          const btnTitle = getAttr(el, 'title');
          if (btnTitle !== null && btnTitle.trim() !== '') return normalizeText(btnTitle);
        }
      }
      const labels = labelsOf(el);
      if (labels.length > 0) {
        const joined = labels
          .filter((label) => !labels.some((outer) => outer !== label && outer.contains(label)))
          .map((label) => normalizeText(rawAccTextOf(label, new Set([el]), false, includeHidden || isAriaHidden(label), false)))
          .filter(Boolean)
          .join(' ');
        if (joined !== '') return joined;
      }
      if (isHtmlNs && local === 'input' && (el as Partial<HTMLInputElement>).type === 'file') return 'Choose File';
      const captionElement = tag === 'table' || labelledByTargets.length === 0 ? namingChild(el, tag) : undefined;
      if (captionElement !== undefined) {
        const caption = normalizeText(rawAccTextOf(captionElement, new Set([el]), false, includeHidden || isAriaHidden(captionElement), false));
        if (caption !== '' || (tag === 'table' && !isAriaHidden(captionElement))) return caption;
      } else if (tag === 'table') {
        const summary = getAttr(el, 'summary');
        if (summary !== null && summary !== '') return normalizeText(summary);
      }
      const alt = getAttr(el, 'alt');
      if (alt !== null && alt.trim() !== '') return normalizeText(alt);
      const svgTitle = svgTitleOf(el);
      if (svgTitle !== null) return normalizeText(svgTitle);
      if (el instanceof HTMLOptionElement || el instanceof HTMLOptGroupElement) {
        const optionLabel = getAttr(el, 'label');
        if (optionLabel !== null && optionLabel.trim() !== '') return normalizeText(optionLabel);
      }
      if (contentRoles.has(role)) {
        const text = accTextOf(el, false, true);
        if (text !== '') return text;
      }
      const title = getAttr(el, 'title');
      if (title !== null && title.trim() !== '') return normalizeText(title);
      if (isHtmlNs && local === 'input' && (el as Partial<HTMLInputElement>).type === 'image') return 'Submit';
      if (isHtmlNs && (local === 'textarea' || (local === 'input' && PLACEHOLDER_INPUT_TYPES.has(((el as Partial<HTMLInputElement>).type || 'text').toLowerCase())))) {
        const placeholder = getAttr(el, 'placeholder');
        if (placeholder !== null && placeholder.trim() !== '') return normalizeText(placeholder);
      }
      return '';
    };
    const descriptionOf = (el: Element): string => {
      const describedBy = getAttr(el, 'aria-describedby');
      if (describedBy !== null) {
        const root = rootNodeOf(el) as Document | ShadowRoot;
        const targets = new Set(describedBy
          .trim()
          .split(/\s+/)
          .map((id): Element | null => ('getElementById' in root ? root.getElementById(id) : ownerDocOf(el).getElementById(id)))
          .filter((node): node is Element => node !== null));
        return Array.from(targets)
          .map((node) => normalizeText(rawAccTextOf(node, new Set(), false, includeHidden || isAriaHidden(node), false, false, true)))
          .filter(Boolean)
          .join(' ');
      }
      return normalizeText(getAttr(el, 'aria-description') ?? getAttr(el, 'title') ?? '');
    };
    const firstLegendCache = new Map<HTMLFieldSetElement, HTMLLegendElement | null>();
    const firstLegendOf = (fieldset: HTMLFieldSetElement): HTMLLegendElement | null => {
      const cached = firstLegendCache.get(fieldset);
      if (cached !== undefined) return cached;
      let found: HTMLLegendElement | null = null;
      for (let c = fieldset.firstElementChild; c !== null; c = c.nextElementSibling) {
        if (c instanceof HTMLLegendElement) {
          found = c;
          break;
        }
      }
      firstLegendCache.set(fieldset, found);
      return found;
    };
    const isDisabledEl = (el: Element, role: string): boolean => {
      if (el instanceof HTMLOptionElement || el instanceof HTMLOptGroupElement) {
        const directParent = domParentOf(el);
        if (el.disabled || (el instanceof HTMLOptionElement && directParent instanceof HTMLOptGroupElement && directParent.disabled)) return true;
        for (let at: Element | null = directParent; at !== null; at = domParentOf(at)) {
          if (at instanceof HTMLFieldSetElement && at.disabled) {
            const firstLegend = firstLegendOf(at);
            if (firstLegend === null || !firstLegend.contains(el)) return true;
          }
        }
      } else if (!(el instanceof HTMLFieldSetElement) && elMatches(el, ':disabled')) {
        return true;
      }
      if (!ARIA_DISABLED_ROLES.has(role)) return false;
      for (let at: Element | null = el; at !== null; at = parentOf(at)) {
        const aria = getAttr(at, 'aria-disabled')?.toLowerCase();
        if (aria === 'true') return true;
        if (aria === 'false') return false;
      }
      return false;
    };
    const levelOfEl = (el: Element): number => {
      const m = /^h([1-6])$/i.exec(tagOf(el));
      if (m !== null) return Number(m[1]);
      const aria = Number(getAttr(el, 'aria-level'));
      return Number.isInteger(aria) && aria >= 1 ? aria : 0;
    };
    const checkedState = (el: Element): boolean | 'mixed' => {
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        return el.indeterminate ? 'mixed' : checkedOf(el);
      }
      const aria = getAttr(el, 'aria-checked')?.toLowerCase();
      return aria === 'mixed' ? 'mixed' : aria === 'true';
    };
    const expandedState = (el: Element): boolean | undefined => {
      if (tagOf(el).toLowerCase() === 'details') return (el as HTMLDetailsElement).open;
      const aria = getAttr(el, 'aria-expanded')?.toLowerCase();
      if (aria === 'true' || aria === 'false') return aria === 'true';
      return undefined;
    };
    return deep(scope).filter((el) => {
      if (!includeHidden && isAriaHidden(el)) return false;
      const role = implicitRoleOf(el);
      if (role !== wantedRole) return false;
      if (nameTest !== undefined && !nameTest(nameOf(el, role))) return false;
      if (descTest !== undefined && !descTest(descriptionOf(el))) return false;
      if (wantedDisabled !== undefined && isDisabledEl(el, role) !== wantedDisabled) return false;
      if (wantedChecked !== undefined && checkedState(el) !== wantedChecked) return false;
      if (wantedPressed !== undefined) {
        const aria = getAttr(el, 'aria-pressed')?.toLowerCase();
        const state: boolean | 'mixed' = aria === 'mixed' ? 'mixed' : aria === 'true';
        if (state !== wantedPressed) return false;
      }
      if (wantedSelected !== undefined) {
        const state = el instanceof HTMLOptionElement ? selectedOf(el) : getAttr(el, 'aria-selected')?.toLowerCase() === 'true';
        if (state !== wantedSelected) return false;
      }
      if (wantedExpanded !== undefined && expandedState(el) !== wantedExpanded) return false;
      if (wantedLevel !== undefined && levelOfEl(el) !== wantedLevel) return false;
      return true;
    });
  };
  const attribute = (name: string, value: string): string => `[${name}=${JSON.stringify(value)}]`;
  const queryPart = (scope: QueryRoot, part: string): Element[] => {
    const named = /^([a-z][a-z-]*(?::light)?)=([\s\S]*)$/.exec(part);
    const engine = named?.[1];
    const body = named?.[2] ?? part;
    switch (engine) {
      case 'css':
        return css(scope, body, false);
      case 'css:light':
        return css(scope, body, true);
      case 'xpath':
        return xpath(scope, body);
      case 'text':
        return queryText(scope, body, false);
      case 'text:light':
        return queryText(scope, body, true);
      case 'role':
        return queryRole(scope, body);
      case 'id':
      case 'data-testid':
      case 'data-test-id':
      case 'data-test':
        return css(scope, attribute(engine, body));
      case undefined:
        if (/^(["'])[\s\S]*\1$/.test(part)) return queryText(scope, part);
        return part.startsWith('//') || part.startsWith('..') || /^\(+\s*\//.test(part) ? xpath(scope, part) : css(scope, part);
      default:
        throw new Error(`"${engine}=" is not a selector engine the page can run`);
    }
  };
  const splitChain = (raw: string): string[] => {
    const out: string[] = [];
    let index = 0;
    const len = raw.length;
    while (index <= len) {
      while (index < len && /\s/.test(raw[index]!)) index += 1;
      const partStart = index;
      const prefix = /^\*?([a-z][a-z-]*(?::light)?)=/.exec(raw.slice(index));
      const engine = prefix?.[1];
      if (engine === 'text' || engine === 'text:light') {
        index += prefix![0].length;
        let bodyStart = index;
        while (bodyStart < len && /\s/.test(raw[bodyStart]!)) bodyStart += 1;
        const first = raw[bodyStart];
        if (first === '"' || first === "'") {
          index = bodyStart + 1;
          while (index < len && raw[index] !== first) {
            if (raw[index] === '\\') index += 2;
            else index += 1;
          }
          if (index < len) index += 1;
          while (index < len && !raw.startsWith('>>', index)) index += 1;
        } else if (first === '/') {
          index = bodyStart + 1;
          let inClass = false;
          while (index < len && (raw[index] !== '/' || inClass)) {
            if (raw[index] === '\\') {
              index += 2;
              continue;
            }
            if (raw[index] === '[') inClass = true;
            else if (raw[index] === ']') inClass = false;
            index += 1;
          }
          if (index < len) index += 1;
          while (index < len && !raw.startsWith('>>', index)) index += 1;
        } else {
          while (index < len) {
            if (raw[index] === '\\') {
              index += 2;
              continue;
            }
            if (raw.startsWith('>>', index)) break;
            index += 1;
          }
        }
        out.push(raw.slice(partStart, index).trim());
        if (raw.startsWith('>>', index)) {
          index += 2;
          continue;
        }
        break;
      }
      const isCss = engine === 'css' || engine === 'css:light' || (
        engine === undefined
        && !raw.startsWith('//', index)
        && !raw.startsWith('..', index)
        && !/^\(+\s*\//.test(raw.slice(index))
        && raw[index] !== '"'
        && raw[index] !== "'"
      );
      let depth = 0;
      let quote = '';
      while (index < len) {
        const ch = raw[index]!;
        if (ch === '\\') {
          index = cssEscapeEnd(raw, index);
          continue;
        }
        if (quote !== '') {
          if (ch === quote) quote = '';
          index += 1;
          continue;
        }
        if (isCss && ch === '/' && raw[index + 1] === '*') {
          const end = raw.indexOf('*/', index + 2);
          index = end === -1 ? len : end + 2;
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '(' || ch === '[') depth += 1;
        else if (ch === ')' || ch === ']') depth -= 1;
        else if (depth === 0 && raw.startsWith('>>', index)) break;
        index += 1;
      }
      out.push(raw.slice(partStart, index).trim());
      if (raw.startsWith('>>', index)) {
        index += 2;
        continue;
      }
      break;
    }
    return out;
  };
  let scopes: (QueryRoot | Element)[] = Array.isArray(roots) ? [...(roots as readonly QueryRoot[])] : [roots as QueryRoot];
  const KNOWN_ENGINES = new Set(['css', 'css:light', 'xpath', 'text', 'text:light', 'role', 'id', 'data-testid', 'data-test-id', 'data-test']);
  const parts = splitChain(selector);
  for (const [index, written] of parts.entries()) {
    if (written === '') throw new Error(`${JSON.stringify(selector)} has an empty part`);
    const captures = /^\*[a-z][a-z-]*(?::light)?=/.test(written);
    if (captures && index < parts.length - 1) throw new Error('a selector that captures with * (*css=article >> text=Hello) is not supported: use filter({ has }) instead');
    const part = captures ? written.slice(1) : written;
    if (index > 0 && (/^nth=(-?\d+)$/.test(part) || /^visible=(true|false)$/.test(part))) continue;
    const named = /^([a-z][a-z-]*(?::light)?)=([\s\S]*)$/.exec(part);
    if (named !== null) {
      if (named[1] === 'nth') {
        throw new Error(index === 0 ? '"nth=" can only follow another selector part with >>' : `"nth=" takes an integer index, got ${JSON.stringify(named[2]!)}`);
      }
      if (named[1] === 'visible') {
        throw new Error(index === 0 ? '"visible=" can only follow another selector part with >>' : `"visible=" takes "true" or "false", got ${JSON.stringify(named[2]!)}`);
      }
      if (!KNOWN_ENGINES.has(named[1]!)) {
        throw new Error(`"${named[1]!}=" is not a selector engine the page can run`);
      }
    }
  }
  for (const [index, written] of parts.entries()) {
    const captures = /^\*[a-z][a-z-]*(?::light)?=/.test(written);
    const part = captures ? written.slice(1) : written;
    const nth = /^nth=(-?\d+)$/.exec(part);
    if (nth !== null && index > 0) {
      const at = Number(nth[1]);
      const picked = scopes.at(at);
      scopes = picked === undefined ? [] : [picked];
      continue;
    }
    const visible = /^visible=(true|false)$/.exec(part);
    if (visible !== null && index > 0) {
      const wanted = visible[1] === 'true';
      scopes = scopes.filter((scope) => nodeTypeOf(scope) === 1 && isVisible(scope as Element) === wanted);
      continue;
    }
    const found = new Set<Element>();
    if (scopes.length === 0) {
      const named = /^([a-z][a-z-]*(?::light)?)=([\s\S]*)$/.exec(part);
      const engine = named?.[1];
      const body = named?.[2] ?? part;
      const isCssPart = engine === 'css' || engine === 'css:light' || (
        engine === undefined
        && !/^(["'])[\s\S]*\1$/.test(part)
        && !part.startsWith('//')
        && !part.startsWith('..')
        && !/^\(+\s*\//.test(part)
      );
      if (isCssPart) validateCssSyntax(body);
    } else {
      for (const scope of scopes) for (const element of queryPart(scope, part)) found.add(element);
    }
    scopes = [...found];
  }
  return scopes.filter((scope): scope is Element => nodeTypeOf(scope) === 1);
}

export function queryXPath(root: QueryRoot, expression: string): Element[] {
  const nodeProto: unknown = Object.getPrototypeOf(Element.prototype);
  const rawOwnerDocument: ((this: Node) => Document | null) | undefined = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'ownerDocument')?.get : undefined;
  const rawNodeType: ((this: Node) => number) | undefined = nodeProto !== null && typeof nodeProto === 'object' ? Object.getOwnPropertyDescriptor(nodeProto, 'nodeType')?.get : undefined;
  const found = new Set<Element>();
  const evaluate = (start: Document | Element, path: string): void => {
    const ownerOf = (el: Element): Document => (rawOwnerDocument !== undefined ? rawOwnerDocument.call(el) : el.ownerDocument) as Document;
    const isDocument = (rawNodeType !== undefined ? rawNodeType.call(start) : start.nodeType) === 9;
    const doc = isDocument ? (start as Document) : ownerOf(start as Element);
    const result = doc.evaluate(path, start, null, XPathResult.ORDERED_NODE_ITERATOR_TYPE);
    for (let item = result.iterateNext(); item !== null; item = result.iterateNext()) if (item instanceof Element) found.add(item);
  };
  if (root instanceof ShadowRoot) {
    for (const child of root.children) {
      const path = expression.replace(/^\.?\/\//, 'descendant-or-self::').replace(/^\.?\//, 'self::');
      evaluate(child, path);
    }
  } else {
    evaluate(root, root instanceof Element && expression.startsWith('/') ? `.${expression}` : expression);
  }
  return [...found];
}
