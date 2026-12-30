import type { AllCandidateFilter, FrameInset, RawNodeData, RawObservation, RawObservedNode, SemanticMode, SemanticResult } from '../read-node.ts';

/**
 * Serialized into the page by the engine. Must stay self-contained: no outer
 * captures beyond its two arguments.
 *
 * `mode.kind === 'node'` reads exactly one element for locator reads, in
 * the selector engine's task that found it (`read-selector.ts`,
 * `label-selector.ts`), so the element is always in its document.
 * `mode.kind === 'hidden'` answers that one element's `states.hidden` alone.
 * `mode.kind === 'tree'` walks the subtree for one agent observation and
 * returns live element handles aligned with the flattened node list.
 * `mode.kind === 'all'` walks every element under it, hidden ones too, with
 * the single-node projection, for locator resolution. The modes project
 * nodes differently; those differences are data (see `projection` below),
 * not scattered branches.
 *
 * `registry` is for an engine that holds no element handles and addresses a
 * node by its id: it names the `Symbol.for` key of a registry on the page's
 * global. The read then returns no elements: it keeps each one in that
 * registry, where the engine's node operations resolve ids, and an iframe
 * node carries its `contentWindow`, where its document's viewport sits, and
 * a selector that reaches it through shadow roots.
 */
export const readSemanticsFunction = <Mode extends SemanticMode, Registry extends string | undefined = undefined>(
  element: Element,
  options: {
    testIdAttribute: string;
    secureFieldSelector: string;
    mode: Mode;
    registry?: Registry;
    /** Elements an `all` read lists though the walk does not read them, set by a caller already in the page: the ones a selector matched. */
    keep?: ReadonlySet<Element>;
  },
): SemanticResult<Mode, Registry> => {
  const hasAttribute = Element.prototype.hasAttribute;
  const rawGetAttribute = Element.prototype.getAttribute;
  const rawGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  const rawGetClientRects = Element.prototype.getClientRects;
  const rawClosest = Element.prototype.closest;
  const elementGetter = (name: string): PropertyDescriptor['get'] => Object.getOwnPropertyDescriptor(Element.prototype, name)?.get;
  const rawShadowRoot: ((this: Element) => ShadowRoot | null) | undefined = elementGetter('shadowRoot');
  const rawAssignedSlot: ((this: Element) => HTMLSlotElement | null) | undefined = elementGetter('assignedSlot');
  const rawFirstElementChild: ((this: Element) => Element | null) | undefined = elementGetter('firstElementChild');
  const rawNextElementSibling: ((this: Element) => Element | null) | undefined = elementGetter('nextElementSibling');
  const rawAttributes: ((this: Element) => NamedNodeMap) | undefined = elementGetter('attributes');
  const rawCurrentCSSZoom: ((this: Element) => unknown) | undefined = elementGetter('currentCSSZoom');
  const rawTagName: ((this: Element) => string) | undefined = elementGetter('tagName');
  const rawLocalName: ((this: Element) => string) | undefined = elementGetter('localName');
  const rawNamespaceURI: ((this: Element) => string | null) | undefined = elementGetter('namespaceURI');
  const nodeProto: unknown = Object.getPrototypeOf(Element.prototype);
  const nodeProtoObject = nodeProto !== null && typeof nodeProto === 'object' ? nodeProto : undefined;
  const nodeGetter = (name: string): PropertyDescriptor['get'] =>
    nodeProtoObject === undefined ? undefined : Object.getOwnPropertyDescriptor(nodeProtoObject, name)?.get;
  const rawNodeName: ((this: Node) => string) | undefined = nodeGetter('nodeName');
  const rawParentElement: ((this: Node) => HTMLElement | null) | undefined = nodeGetter('parentElement');
  const rawFirstChild: ((this: Node) => ChildNode | null) | undefined = nodeGetter('firstChild');
  const rawNextSibling: ((this: Node) => ChildNode | null) | undefined = nodeGetter('nextSibling');
  const rawChildNodes: ((this: Node) => NodeListOf<ChildNode>) | undefined = nodeGetter('childNodes');
  const rawTextContent: ((this: Node) => string | null) | undefined = nodeGetter('textContent');
  const rawOwnerDocument: ((this: Node) => Document | null) | undefined = nodeGetter('ownerDocument');
  const rawGetRootNode = nodeProtoObject === undefined
    ? undefined
    : (Object.getOwnPropertyDescriptor(nodeProtoObject, 'getRootNode')?.value as ((this: Node) => Node) | undefined);
  const rawMatches = Element.prototype.matches;
  const rawGetScreenCTM = typeof SVGGraphicsElement === 'function' ? SVGGraphicsElement.prototype.getScreenCTM : undefined;
  const rawInnerText = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText')?.get;
  const rawIsContentEditable: ((this: HTMLElement) => boolean) | undefined = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'isContentEditable')?.get;
  const rawGetCTM = typeof SVGGraphicsElement === 'function' ? SVGGraphicsElement.prototype.getCTM : undefined;
  const rawGetBBox = typeof SVGGraphicsElement === 'function' ? SVGGraphicsElement.prototype.getBBox : undefined;
  const rawComputedStyleMap = typeof Element.prototype.computedStyleMap === 'function' ? Element.prototype.computedStyleMap : undefined;
  const rawGetBoxQuads = (Element.prototype as { readonly getBoxQuads?: (this: Element) => DOMQuad[] }).getBoxQuads;
  const rawCheckVisibility = typeof Element.prototype.checkVisibility === 'function' ? Element.prototype.checkVisibility : undefined;
  const valueGetter = (prototype: object): ((this: Element) => string) | undefined => Object.getOwnPropertyDescriptor(prototype, 'value')?.get;
  const rawValues = new Map([
    ['input', valueGetter(HTMLInputElement.prototype)],
    ['textarea', valueGetter(HTMLTextAreaElement.prototype)],
    ['select', valueGetter(HTMLSelectElement.prototype)],
    ['option', valueGetter(HTMLOptionElement.prototype)],
  ]);
  const rawChecked: ((this: HTMLInputElement) => boolean) | undefined = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.get;
  const rawSelected: ((this: HTMLOptionElement) => boolean) | undefined = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected')?.get;
  const tagOf = (el: Element): string => (rawTagName !== undefined ? rawTagName.call(el) : el.tagName).toUpperCase();
  const localOf = (el: Element): string => (rawLocalName !== undefined ? rawLocalName.call(el) : el.localName);
  const namespaceOf = (el: Element): string | null => (rawNamespaceURI !== undefined ? rawNamespaceURI.call(el) : el.namespaceURI);
  const nodeNameOf = (node: Node): string => (rawNodeName !== undefined ? rawNodeName.call(node) : node.nodeName);
  const ownTagOf = (proto: object): unknown => Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag)?.value;
  const isA = <T>(value: unknown, type: abstract new (...args: never[]) => T): value is T => {
    if (value instanceof type) return true;
    if (value === null || typeof value !== 'object' || nodeProtoObject?.isPrototypeOf(value) === true) return false;
    const tag = ownTagOf(type.prototype as object);
    for (let proto: unknown = Object.getPrototypeOf(value); proto !== null && typeof proto === 'object'; proto = Object.getPrototypeOf(proto)) {
      if (ownTagOf(proto) === tag) return true;
    }
    return false;
  };
  const isTreeRoot = (node: Node): node is Document | DocumentFragment => {
    const type = (nodeGetter('nodeType')?.call(node) as number | undefined) ?? node.nodeType;
    return type === 9 || type === 11;
  };
  const parentElOf = (node: Node): HTMLElement | null => (rawParentElement !== undefined ? rawParentElement.call(node) : node.parentElement);
  const assignedSlotOf = (el: Element): HTMLSlotElement | null => (rawAssignedSlot !== undefined ? rawAssignedSlot.call(el) : el.assignedSlot);
  const firstElChild = (el: Element): Element | null => (rawFirstElementChild !== undefined ? rawFirstElementChild.call(el) : el.firstElementChild);
  const nextElSibling = (el: Element): Element | null => (rawNextElementSibling !== undefined ? rawNextElementSibling.call(el) : el.nextElementSibling);
  const firstChildOf = (node: Node): ChildNode | null => (rawFirstChild !== undefined ? rawFirstChild.call(node) : node.firstChild);
  const nextSiblingOf = (node: Node): ChildNode | null => (rawNextSibling !== undefined ? rawNextSibling.call(node) : node.nextSibling);
  const childNodesOf = (node: Node): NodeListOf<ChildNode> => (rawChildNodes !== undefined ? rawChildNodes.call(node) : node.childNodes);
  const attributesOf = (el: Element): NamedNodeMap => (rawAttributes !== undefined ? rawAttributes.call(el) : el.attributes);
  const clientRectsOf = (el: Element): DOMRectList => {
    layOutSkippedContent();
    return rawGetClientRects.call(el);
  };
  const cssZoomOf = (el: Element): number => {
    const value: unknown = rawCurrentCSSZoom !== undefined
      ? rawCurrentCSSZoom.call(el)
      : (el as Element & { readonly currentCSSZoom?: number }).currentCSSZoom;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1;
  };
  const elClosest = (el: Element, selector: string): Element | null => rawClosest.call(el, selector);
  const textContentOf = (node: Node): string => (rawTextContent !== undefined ? rawTextContent.call(node) : node.textContent) ?? '';
  const ownerDocOf = (node: Element | Text): Document => ((rawOwnerDocument !== undefined ? rawOwnerDocument.call(node) : node.ownerDocument) as Document);
  const openShadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot);
  const getAttr = (el: Element, name: string): string | null => rawGetAttribute.call(el, name);
  const rootNodeOf = (node: Node): Node => (typeof rawGetRootNode === 'function' ? rawGetRootNode.call(node) : node.getRootNode());
  const elMatches = (el: Element, selector: string): boolean => rawMatches.call(el, selector);
  const valueOf = (el: Element & { readonly value: string }): string => {
    const read = rawValues.get(localOf(el));
    return read !== undefined ? read.call(el) : el.value;
  };
  const checkedOf = (el: HTMLInputElement): boolean => (rawChecked !== undefined ? rawChecked.call(el) : el.checked);
  const selectedOf = (el: HTMLOptionElement): boolean => (rawSelected !== undefined ? rawSelected.call(el) : el.selected);
  const SKIP_TAGS = [
    'script',
    'style',
    'noscript',
    'template',
    'head',
    'meta',
    'link',
    'title',
    'base',
    'param',
    'source',
    'track',
    'col',
    'colgroup',
    'frame',
    'frameset',
    'object',
    'embed',
    'next-route-announcer',
  ];
  const OPAQUE_TAGS = ['svg', 'math', 'canvas', 'video', 'audio'];
  const SVG_LISTED = `a, text, foreignObject, [role], [tabindex], [aria-label], [aria-labelledby], [${CSS.escape(options.testIdAttribute)}]`;
  const NON_HOST_TAGS = [...OPAQUE_TAGS, 'iframe', 'img', 'hr', 'br', 'wbr', 'area', 'a', 'button', 'input', 'textarea', 'select'];
  const MAX_SELECT_OPTIONS = 60;
  const PLACEHOLDER_NAMED_INPUT_TYPES = ['text', 'password', 'number', 'search', 'tel', 'email', 'url'];

  const projection: {
    attributes: readonly string[] | null;
    textLimit: number | null;
    nameLimit: number | null;
    redactHref: boolean;
    lineText: boolean;
    documentRoot: boolean;
    checkableValue: boolean;
    optionValue: boolean;
    followLabel: boolean;
    emptyState: boolean;
    widgetValue: boolean;
    contentNames: boolean;
    accnameInputs: boolean;
    hiddenLabels: boolean;
    hiddenNames: boolean;
    placeholderNames: boolean;
    prohibitedNames: boolean;
  } =
    options.mode.kind === 'tree'
      ? {
          attributes: ['type', 'autocomplete', 'href', 'role', 'placeholder'],
          textLimit: options.mode.textLimit,
          nameLimit: options.mode.nameLimit,
          redactHref: true,
          lineText: true,
          documentRoot: true,
          checkableValue: false,
          optionValue: true,
          followLabel: false,
          emptyState: false,
          widgetValue: false,
          contentNames: true,
          accnameInputs: false,
          hiddenLabels: false,
          hiddenNames: true,
          placeholderNames: true,
          prohibitedNames: true,
        }
      : {
          attributes: null,
          textLimit: null,
          nameLimit: null,
          redactHref: false,
          lineText: false,
          documentRoot: false,
          checkableValue: true,
          optionValue: false,
          followLabel: true,
          emptyState: true,
          widgetValue: true,
          contentNames: false,
          accnameInputs: true,
          hiddenLabels: true,
          hiddenNames: false,
          placeholderNames: false,
          prohibitedNames: false,
        };

  const memoized = <T,>(compute: (el: Element) => T): ((el: Element) => T) => {
    const cache = new Map<Element, T>();
    return (el) => {
      if (cache.has(el)) return cache.get(el) as T;
      const value = compute(el);
      cache.set(el, value);
      return value;
    };
  };

  const memoizedUp = <T,>(parentOf: (el: Element) => Element | null, compute: (el: Element) => T): ((el: Element) => T) => {
    const cache = new Map<Element, T>();
    return (el) => {
      if (cache.has(el)) return cache.get(el) as T;
      const chain = [el];
      for (let up = parentOf(el); up !== null && !cache.has(up); up = parentOf(up)) chain.push(up);
      for (let index = chain.length - 1; index >= 0; index -= 1) cache.set(chain[index]!, compute(chain[index]!));
      return cache.get(el) as T;
    };
  };

  const ARIA_ROLES = [
    'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption',
    'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary', 'contentinfo', 'definition',
    'deletion', 'dialog', 'directory', 'document', 'emphasis', 'feed', 'figure', 'form',
    'generic', 'grid', 'gridcell', 'group', 'heading', 'img', 'insertion', 'link',
    'list', 'listbox', 'listitem', 'log', 'main', 'mark', 'marquee', 'math',
    'meter', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'navigation', 'none',
    'note', 'option', 'paragraph', 'presentation', 'progressbar', 'radio', 'radiogroup', 'region',
    'row', 'rowgroup', 'rowheader', 'scrollbar', 'search', 'searchbox', 'separator', 'slider',
    'spinbutton', 'status', 'strong', 'subscript', 'superscript', 'switch', 'tab', 'table',
    'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer', 'toolbar', 'tooltip',
    'tree', 'treegrid', 'treeitem',
  ];
  const ariaBoolean = (el: Element, attribute: string): boolean | null => {
    const value = getAttr(el, attribute);
    return value === null ? null : value.toLowerCase() === 'true';
  };

  const ARIA_CHECKED_ROLES = ['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem'];

  const isMixed = (el: Element, role: string | null): boolean => {
    if (role === 'button') return (getAttr(el, 'aria-pressed') ?? '').toLowerCase() === 'mixed';
    if (role === null || ARIA_CHECKED_ROLES.indexOf(role) === -1) return false;
    if (isA(el, HTMLInputElement) && (el.type === 'checkbox' || el.type === 'radio')) return el.indeterminate;
    return (getAttr(el, 'aria-checked') ?? '').toLowerCase() === 'mixed';
  };

  const explicitRole = memoized((el: Element): string | null => {
    for (const token of (getAttr(el, 'role') ?? '').split(/[ \t\n\f\r]+/)) {
      const role = token.toLowerCase();
      if (ARIA_ROLES.indexOf(role) !== -1) return role;
    }
    return null;
  });

  const labelledByElementsOf = (el: Element): readonly Element[] | null => {
    const reflected = (el as Element & { ariaLabelledByElements?: readonly Element[] | null }).ariaLabelledByElements;
    return reflected !== undefined && reflected !== null && reflected.length > 0 ? Array.from(reflected) : null;
  };

  const hasOwnName = (el: Element): boolean =>
    labelledByElementsOf(el) !== null
    || ['aria-label', 'aria-labelledby', 'title'].some((attribute) => (getAttr(el, attribute) ?? '').trim() !== '');

  const hasLandmarkName = (el: Element): boolean =>
    hasAttribute.call(el, 'aria-label') || hasAttribute.call(el, 'aria-labelledby') || hasOwnName(el);

  const SECTIONING_TAGS = ['article', 'aside', 'main', 'nav', 'section'];
  const SECTIONING_ROLES = ['article', 'complementary', 'main', 'navigation', 'region'];

  const isSectioning = (el: Element): boolean => {
    const role = explicitRole(el);
    return role !== null ? SECTIONING_ROLES.indexOf(role) !== -1 : SECTIONING_TAGS.indexOf(tagOf(el).toLowerCase()) !== -1;
  };

  const isPageLevel = (el: Element): boolean => {
    for (let candidate: Element | null = el; candidate !== null;) {
      if (isSectioning(candidate)) return false;
      const parent = parentElOf(candidate);
      if (parent !== null) {
        candidate = parent;
        continue;
      }
      const root = rootNodeOf(candidate);
      candidate = isA(root, ShadowRoot) ? root.host : null;
    }
    return true;
  };

  const isEditable = (el: Element): boolean =>
    isHtml(el) && (rawIsContentEditable !== undefined ? rawIsContentEditable.call(el) : el.isContentEditable);

  const isEditingHost = (el: Element): boolean => {
    if (!isEditable(el) || NON_HOST_TAGS.indexOf(tagOf(el).toLowerCase()) !== -1) return false;
    const parent = parentElOf(el);
    return parent === null || !isEditable(parent);
  };

  const NAME_PROHIBITED_ROLES = [
    'caption', 'code', 'deletion', 'emphasis', 'generic', 'insertion', 'paragraph', 'presentation', 'strong',
    'subscript', 'superscript',
  ];
  const GLOBAL_ARIA_ATTRIBUTES: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['aria-atomic', []],
    ['aria-busy', []],
    ['aria-controls', []],
    ['aria-current', []],
    ['aria-describedby', []],
    ['aria-details', []],
    ['aria-dropeffect', []],
    ['aria-flowto', []],
    ['aria-grabbed', []],
    ['aria-hidden', []],
    ['aria-keyshortcuts', []],
    ['aria-label', NAME_PROHIBITED_ROLES],
    ['aria-labelledby', NAME_PROHIBITED_ROLES],
    ['aria-live', []],
    ['aria-owns', []],
    ['aria-relevant', []],
    ['aria-roledescription', ['generic']],
  ];

  const NAME_PROHIBITED_TAG_ROLES: Readonly<Record<string, string>> = {
    caption: 'caption', code: 'code', del: 'deletion', em: 'emphasis', ins: 'insertion', p: 'paragraph',
    s: 'deletion', strong: 'strong', sub: 'subscript', sup: 'superscript',
  };

  const hasGlobalAriaAttribute = (el: Element, role: string | null): boolean =>
    GLOBAL_ARIA_ATTRIBUTES.some(([name, prohibited]) =>
      (role === null || prohibited.indexOf(role) === -1) && hasAttribute.call(el, name));

  const hasTabIndex = (el: Element): boolean => !Number.isNaN(Number(String(getAttr(el, 'tabindex'))));

  const isFocusable = (el: Element): boolean => {
    const tag = tagOf(el).toLowerCase();
    if (['button', 'input', 'select', 'textarea', 'option', 'optgroup'].indexOf(tag) !== -1 && elMatches(el, ':disabled')) {
      return false;
    }
    if (hasTabIndex(el) || ['button', 'details', 'select', 'textarea'].indexOf(tag) !== -1) return true;
    if (tag === 'a' || tag === 'area') return hasAttribute.call(el, 'href');
    return tag === 'input' && !(el as HTMLInputElement).hidden;
  };

  const hasPresentationConflict = (el: Element, role: string | null): boolean => isFocusable(el) || hasGlobalAriaAttribute(el, role);

  const PRESENTATION_INHERITANCE_PARENTS: ReadonlyMap<string, readonly string[]> = new Map([
    ['dd', ['dl', 'div']],
    ['div', ['dl']],
    ['dt', ['dl', 'div']],
    ['li', ['ol', 'ul']],
    ['thead', ['table']],
    ['tbody', ['table']],
    ['tfoot', ['table']],
    ['tr', ['thead', 'tbody', 'tfoot', 'table']],
    ['td', ['tr']],
    ['th', ['tr']],
  ]);

  const inheritedPresentationRole = (el: Element): string | null => {
    for (let current = el; ; ) {
      const parent = parentElOf(current);
      const parents = PRESENTATION_INHERITANCE_PARENTS.get(tagOf(current).toLowerCase());
      if (parent === null || parents === undefined || parents.indexOf(tagOf(parent).toLowerCase()) === -1) return null;
      const role = explicitRole(parent);
      if ((role === 'presentation' || role === 'none') && !hasPresentationConflict(parent, role)) return role;
      current = parent;
    }
  };

  const tableHeaderRole = (el: Element): string | null => {
    const scope = (getAttr(el, 'scope') ?? '').toLowerCase();
    if (scope === 'row' || scope === 'rowgroup') return 'rowheader';
    if (scope === 'col' || scope === 'colgroup') return 'columnheader';
    const previous = el.previousElementSibling;
    const next = el.nextElementSibling;
    if (previous === null && next === null) {
      const row = parentElOf(el);
      const table = row !== null && tagOf(row).toLowerCase() === 'tr' ? elClosest(row, 'table') : null;
      return table !== null && (table as HTMLTableElement).rows.length <= 1 ? null : 'columnheader';
    }
    if (previous !== null && tagOf(previous).toLowerCase() === 'th' && next !== null && tagOf(next).toLowerCase() === 'th') return 'columnheader';
    const hasDataNeighbor = [previous, next].some((cell) =>
      cell !== null && tagOf(cell).toLowerCase() === 'td' && (textContentOf(cell).trim() !== '' || cell.children.length > 0));
    return hasDataNeighbor ? 'rowheader' : 'columnheader';
  };

  const inputRole = (el: HTMLInputElement): string | null => {
    const type = (getAttr(el, 'type') ?? '').toLowerCase();
    if (el.list !== null && ['text', 'search', 'tel', 'url', 'email'].indexOf(el.type) !== -1) return 'combobox';
    switch (type) {
      case 'button':
      case 'submit':
      case 'reset':
      case 'image':
      case 'file':
        return 'button';
      case 'checkbox':
        return 'checkbox';
      case 'radio':
        return 'radio';
      case 'range':
        return 'slider';
      case 'number':
        return 'spinbutton';
      case 'search':
        return 'searchbox';
      case 'hidden':
        return null;
      default:
        return 'textbox';
    }
  };

  const tagRole = (el: Element): string | null => {
    const tag = tagOf(el).toLowerCase();
    switch (tag) {
      case 'a':
      case 'area':
        return hasAttribute.call(el, 'href') ? 'link' : null;
      case 'button':
        return 'button';
      case 'datalist':
        return 'listbox';
      case 'select':
        return hasAttribute.call(el, 'multiple') || (el as HTMLSelectElement).size > 1 ? 'listbox' : 'combobox';
      case 'textarea':
        return 'textbox';
      case 'img':
        return getAttr(el, 'alt') === '' && !getAttr(el, 'title') && !hasGlobalAriaAttribute(el, null) && !hasTabIndex(el)
          ? 'presentation'
          : 'image';
      case 'svg':
        return 'image';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'aside':
        return 'complementary';
      case 'header':
        return isPageLevel(el) ? 'banner' : null;
      case 'footer':
        return isPageLevel(el) ? 'contentinfo' : null;
      case 'section':
        return hasLandmarkName(el) ? 'region' : null;
      case 'form':
        return hasLandmarkName(el) ? 'form' : null;
      case 'article':
        return 'article';
      case 'figure':
        return 'figure';
      case 'hr':
        return 'separator';
      case 'progress':
        return 'progressbar';
      case 'meter':
        return 'meter';
      case 'menu':
        return 'list';
      case 'fieldset':
      case 'details':
      case 'optgroup':
      case 'address':
        return 'group';
      case 'option':
        return 'option';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'li':
        return 'listitem';
      case 'ul':
      case 'ol':
        return 'list';
      case 'table':
        return 'table';
      case 'thead':
      case 'tbody':
      case 'tfoot':
        return 'rowgroup';
      case 'tr':
        return 'row';
      case 'td': {
        const table = elClosest(el, 'table');
        const tableRole = table === null ? null : explicitRole(table);
        return tableRole === 'grid' || tableRole === 'treegrid' ? 'gridcell' : 'cell';
      }
      case 'th':
        return tableHeaderRole(el);
      case 'dialog':
        return 'dialog';
      case 'output':
        return 'status';
      case 'input':
        return inputRole(el as HTMLInputElement);
      default:
        return null;
    }
  };

  const ariaTagRole = (el: Element): string | null => {
    const tag = tagOf(el).toLowerCase();
    switch (tag) {
      case 'html':
        return el === ownerDocOf(el).documentElement ? 'document' : null;
      case 'address':
        return null;
      case 'blockquote':
        return 'blockquote';
      case 'caption':
        return 'caption';
      case 'code':
        return 'code';
      case 'dd':
        return 'definition';
      case 'del':
      case 's':
        return 'deletion';
      case 'dfn':
      case 'dt':
        return 'term';
      case 'em':
        return 'emphasis';
      case 'ins':
        return 'insertion';
      case 'mark':
        return 'mark';
      case 'math':
        return 'math';
      case 'p':
        return 'paragraph';
      case 'search':
        return 'search';
      case 'strong':
        return 'strong';
      case 'sub':
        return 'subscript';
      case 'sup':
        return 'superscript';
      case 'time':
        return 'time';
      default:
        return tagRole(el);
    }
  };

  const computeRole = (el: Element, editorHostIsTextbox: boolean): string | null => {
    const explicit = explicitRole(el);
    const tag = tagOf(el).toLowerCase();
    if (
      explicit !== null &&
      !((explicit === 'presentation' || explicit === 'none') && hasPresentationConflict(el, NAME_PROHIBITED_TAG_ROLES[tag] ?? null))
    ) {
      return explicit === 'img' ? 'image' : explicit;
    }
    if (editorHostIsTextbox && isEditingHost(el)) return 'textbox';
    const role = editorHostIsTextbox ? tagRole(el) : ariaTagRole(el);
    return role === null ? null : inheritedPresentationRole(el) ?? role;
  };

  const implicitRole = memoized((el: Element): string | null => computeRole(el, true));
  const ariaRoleOf = memoized((el: Element): string | null => computeRole(el, false));

  const UNPAINTED_TEXT_TAGS = ['script', 'style', 'noscript', 'template'];

  const paintableTextOf = (el: Element): string => {
    let text = '';
    const walk = (node: Node): void => {
      for (let child = firstChildOf(node); child !== null; child = nextSiblingOf(child)) {
        if (child.nodeType === 3 || child.nodeType === 4) text += (child as CharacterData).data;
        else if (child.nodeType === 1 && UNPAINTED_TEXT_TAGS.indexOf(localOf(child as Element)) === -1) walk(child);
      }
    };
    walk(el);
    return text;
  };

  const holdsWalkedText = memoized((el: Element): boolean => {
    if (openShadowOf(el) !== null || dropsOptionText(el)) return true;
    for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
      if (holdsWalkedText(child)) return true;
    }
    return false;
  });

  const isUndisplayed = memoizedUp((el) => flatParentOf(el), (el: Element): boolean => {
    const style = styleOf(el);
    if (style === undefined || style.display === 'none') return true;
    const parent = parentElOf(el);
    if (parent !== null && shadowRootOf(parent) !== null && slotOf(el) === null) return true;
    const above = flatParentOf(el);
    return above !== null && isUndisplayed(above);
  });

  const drawsBox = (node: Text): boolean => {
    const range = ownerDocOf(node).createRange();
    range.selectNodeContents(node);
    return Array.from(range.getClientRects()).some((rect) => rect.width > 0 || rect.height > 0);
  };

  const isUnrendered = (el: Element): boolean => isUndisplayed(el) || isSkippedContent(el) || isInClosedDetails(el);

  const textOf = (el: Element): string => {
    if (!isHtml(el)) return textContentOf(el);
    layOutSkippedContent();
    return rawInnerText !== undefined ? (rawInnerText.call(el) as string) : el.innerText;
  };

  const optionTextOf = (el: HTMLSelectElement): string => Array.from(el.options, (option) => option.text).filter((text) => text !== '').join('\n');

  const listsOptions = (el: Element): boolean => {
    for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
      if (localOf(child) === 'option' || localOf(child) === 'optgroup') return true;
    }
    return false;
  };

  const dropsOptionText = memoized((el: Element): boolean =>
    isA(el, HTMLSelectElement) && !isUnrendered(el) && styleOf(el)?.visibility === 'visible' && textOf(el) === '' && optionTextOf(el) !== '');

  const wordSegmenters = new Map<string | undefined, Intl.Segmenter | null>();
  const wordSegmenterOf = (lang: string | undefined): Intl.Segmenter | null => {
    let segmenter = wordSegmenters.get(lang);
    if (segmenter !== undefined) return segmenter;
    const Segmenter = typeof Intl === 'object' ? (Intl as Partial<typeof Intl>).Segmenter : undefined;
    const make = (locale: string | undefined): Intl.Segmenter | null => {
      if (typeof Segmenter !== 'function') return null;
      try {
        return new Segmenter(locale, { granularity: 'word' });
      } catch {
        return null;
      }
    };
    segmenter = make(lang) ?? make(undefined);
    wordSegmenters.set(lang, segmenter);
    return segmenter;
  };

  const casedText = (data: string, transform: string, parent: Element, before: string): string => {
    if (transform !== 'uppercase' && transform !== 'lowercase' && transform !== 'capitalize') return data;
    let lang: string | undefined;
    for (let at: Element | null = parent; at !== null && lang === undefined; at = flatParentOf(at)) lang = at.getAttribute('lang') ?? undefined;
    const upper = (text: string): string => {
      try {
        return text.toLocaleUpperCase(lang);
      } catch {
        return text.toUpperCase();
      }
    };
    if (transform === 'uppercase') return upper(data);
    if (transform === 'capitalize') {
      const segmenter = wordSegmenterOf(lang);
      if (segmenter === null) {
        const inWord = /[\p{L}\p{N}']$/u.test(before);
        return data.replace(/(^|[^\p{L}\p{N}'])(\p{L})/gu, (_all, gap: string, letter: string, at: number) =>
          gap + (at === 0 && gap === '' && inWord ? letter : upper(letter)));
      }
      const dutch = lang !== undefined && /^nl(?:[-_]|$)/i.test(lang);
      const previous = /\p{L}$/u.test(before) ? 'a' : ' ';
      let cased = '';
      let from = 0;
      for (const { segment, index } of segmenter.segment(`${previous}${data}`.replace(/\u00a0/g, ' '))) {
        const first = /[\p{L}\p{N}]/u.exec(segment);
        const at = first === null ? -1 : index - previous.length + first.index;
        if (at < 0) continue;
        const letter = dutch && /^[iI][jJ]/.test(data.slice(at, at + 2)) ? data.slice(at, at + 2) : String.fromCodePoint(data.codePointAt(at)!);
        cased += data.slice(from, at) + upper(letter);
        from = at + letter.length;
      }
      return cased + data.slice(from);
    }
    try {
      return data.toLocaleLowerCase(lang);
    } catch {
      return data.toLowerCase();
    }
  };

  const SVG_METADATA_TAGS: ReadonlySet<string> = new Set(['title', 'desc', 'metadata']);

  const TEXT_SECURITY_MASKS = new Map([['disc', '\u2022'], ['circle', '\u25e6'], ['square', '\u25a0']]);

  const securedText = (data: string, style: CSSStyleDeclaration): string => {
    const mask = TEXT_SECURITY_MASKS.get(style.getPropertyValue('-webkit-text-security'));
    if (mask === undefined) return data;
    const Segmenter = typeof Intl === 'object' ? (Intl as Partial<typeof Intl>).Segmenter : undefined;
    const glyphs = typeof Segmenter === 'function' ? Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(data)) : Array.from(data);
    return mask.repeat(glyphs.length);
  };

  const maskedTextOf = (node: Text, parent: Element, before: string): string => {
    const data = node.data;
    const style = styleOf(parent);
    const masked = style !== undefined && TEXT_SECURITY_MASKS.has(style.getPropertyValue('-webkit-text-security')) && !isUnrendered(parent) && (data.trim() !== '' || drawsBox(node));
    return masked ? securedText(casedText(data, style.textTransform, parent, before), style) : data;
  };

  const firstLineOf = memoized((el: Element): { readonly transform: string; readonly middle: number } | null => {
    let block = el;
    let style = styleOf(el);
    const own = style?.textTransform;
    while (style !== undefined && /^(inline|contents)$/.test(style.display)) {
      const above = flatParentOf(block);
      if (above === null) return null;
      block = above;
      style = styleOf(block);
      if (style?.textTransform !== own) return null;
    }
    if (style === undefined || !/^(block|inline-block|flow-root|table-cell|table-caption)$/.test(style.display)) return null;
    const transform = ownerDocOf(block).defaultView?.getComputedStyle(block, '::first-line').textTransform;
    if (transform === undefined || transform === own) return null;
    const range = ownerDocOf(block).createRange();
    const flatChildrenOf = (node: Node): readonly Node[] => {
      const shadow = node.nodeType === 1 ? openShadowOf(node as Element) : null;
      if (isA(node, HTMLSlotElement) && node.assignedNodes().length > 0) return node.assignedNodes();
      const kids: Node[] = [];
      for (let child = firstChildOf(shadow ?? node); child !== null; child = nextSiblingOf(child)) kids.push(child);
      return kids;
    };
    const outOfFlow = (child: Element): boolean => {
      const childStyle = styleOf(child);
      return childStyle !== undefined && childStyle.display !== 'contents' && /^(absolute|fixed)$/.test(childStyle.position);
    };
    const firstGlyph = (node: Node): number | null => {
      for (const child of flatChildrenOf(node)) {
        if (child.nodeType === 3) {
          const at = (child as Text).data.search(/\S/);
          if (at < 0) continue;
          range.setStart(child, at);
          range.setEnd(child, at + 1);
          const rect = range.getBoundingClientRect();
          if (rect.height > 0) return rect.top + rect.height / 2;
        } else if (child.nodeType === 1 && UNPAINTED_TEXT_TAGS.indexOf(localOf(child as Element)) === -1 && !outOfFlow(child as Element)) {
          const middle = firstGlyph(child);
          if (middle !== null) return middle;
        }
      }
      return null;
    };
    const middle = firstGlyph(block);
    return middle === null ? null : { transform, middle };
  });

  const lineCasedText = (node: Text, transform: string, parent: Element, before: string, from = 0): string => {
    const data = node.data;
    const first = firstLineOf(parent);
    if (first === null) return casedText(data.slice(from), transform, parent, before);
    const range = ownerDocOf(parent).createRange();
    const onFirstLine = (end: number): boolean => {
      range.setStart(node, 0);
      range.setEnd(node, end);
      return Array.from(range.getClientRects()).every((rect) => rect.top < first.middle);
    };
    let low = from;
    let high = data.length;
    if (onFirstLine(high)) low = high;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (onFirstLine(mid)) low = mid;
      else high = mid;
    }
    const head = casedText(data.slice(from, low), first.transform, parent, before);
    return head + casedText(data.slice(low), transform, parent, before + head);
  };

  const foreignTextOf = (node: Element, inRun: boolean, before: string): string => {
    if (isUnrendered(node)) return '';
    if (isA(node, HTMLElement)) return isInlineLevel(styleOf(node)!) ? shadowTextOf(node) : `\n${shadowTextOf(node)}\n`;
    const svg = node.namespaceURI === 'http://www.w3.org/2000/svg';
    if (svg && SVG_METADATA_TAGS.has(localOf(node))) return '';
    const style = styleOf(node);
    const shown = style?.visibility === 'visible';
    const starts = svg ? !inRun && localOf(node) === 'text' : shown && !isInlineLevel(style) && style.display !== 'math';
    const run = inRun || starts || !svg;
    let out = '';
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      const preceding = out === '' && !starts ? before : out.slice(-2);
      if (child.nodeType === 3 && run && shown) out += casedText((child as Text).data, style.textTransform, node, preceding);
      else if (isA(child, Element) && (!svg || localOf(node) !== 'switch' || rawGetClientRects.call(child).length > 0)) out += foreignTextOf(child, run, preceding);
    }
    return starts && shown ? `\n${out}\n` : out;
  };

  const checksVisible = (el: Element, check?: CheckVisibilityOptions): boolean => {
    try {
      return rawCheckVisibility === undefined || rawCheckVisibility.call(el, check);
    } catch {
      return true;
    }
  };

  const isInSkippedAutoContent = (el: Element): boolean => !checksVisible(el, { contentVisibilityAuto: true }) && checksVisible(el);

  const holdsSkippedAutoContent = memoized((el: Element): boolean => {
    let drawsChild = false;
    for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
      if (isInSkippedAutoContent(child) || holdsSkippedAutoContent(child)) return true;
      drawsChild ||= checksVisible(child, { contentVisibilityAuto: true });
    }
    return !drawsChild && styleOf(el)?.getPropertyValue('content-visibility') === 'auto';
  });

  const isBlockLevel = (style: CSSStyleDeclaration): boolean =>
    !isInlineLevel(style) && (!style.display.startsWith('table-') || style.display === 'table-caption');

  const nextBoxOf = (node: Element): string | undefined => {
    for (let next = nextSiblingOf(node); next !== null; next = nextSiblingOf(next)) {
      if (next.nodeType === 3) {
        if ((next as Text).data.trim() === '') continue;
        return undefined;
      }
      if (isA(next, Element) && !isUnrendered(next)) return styleOf(next)?.display;
    }
    return undefined;
  };

  const TABLE_ROW_GROUP = /^table-(row|header|footer)-group$/;

  const precedesRow = (row: Element): boolean => {
    if (nextBoxOf(row) === 'table-row') return true;
    const group = parentElOf(row);
    return group !== null && TABLE_ROW_GROUP.test(styleOf(group)?.display ?? '') && TABLE_ROW_GROUP.test(nextBoxOf(group) ?? '');
  };

  const edgeBreakOf = (node: Node, last: boolean): boolean | null => {
    if (node.nodeType === 3) {
      const parent = parentElOf(node);
      return (node as Text).data.trim() === '' || parent === null || styleOf(parent)?.visibility !== 'visible' ? null : false;
    }
    if (!isA(node, Element) || isUnrendered(node) || UNPAINTED_TEXT_TAGS.indexOf(localOf(node)) !== -1) return null;
    const style = styleOf(node);
    if (style === undefined || skipsContents(node, style)) return null;
    if (localOf(node) === 'br') return style.visibility === 'visible' ? false : null;
    if (isBlockLevel(style) && style.visibility === 'visible') return true;
    const children = Array.from(childNodesOf(node));
    if (last) children.reverse();
    for (const child of children) {
      const edge = edgeBreakOf(child, last);
      if (edge !== null) return edge;
    }
    return null;
  };

  const FIRST_LETTER = /^[\s\p{Ps}\p{Pe}\p{Pi}\p{Pf}\p{Po}]*[\p{L}\p{N}]/u;

  const leadsWithBefore = (view: Window, el: Element): boolean => {
    const before = view.getComputedStyle(el, '::before');
    const inFlow = before.float === 'none' && before.position !== 'absolute' && before.position !== 'fixed';
    return inFlow && !/^(none|normal|"\s*")$/.test(before.content);
  };

  const firstLetterTransformOf = (el: Element, inherited: string | undefined): string | undefined => {
    const style = styleOf(el);
    const view = ownerDocOf(el).defaultView;
    if (style === undefined || view === null) return undefined;
    const boxed = /^(block|inline-block|list-item|flow-root|table-cell|table-caption)$/.test(style.display);
    const transform = boxed ? view.getComputedStyle(el, '::first-letter').textTransform : style.textTransform;
    const own = transform === style.textTransform ? inherited : transform;
    return own === undefined || leadsWithBefore(view, el) ? undefined : own;
  };

  const inheritsFirstLetter = (style: CSSStyleDeclaration): boolean =>
    /^(inline|contents|ruby|block|list-item|flow-root)$/.test(style.display) && style.float === 'none' && style.position !== 'absolute' && style.position !== 'fixed';

  const walkedTextWith = (el: Element, inherited: string | undefined): { readonly text: string; readonly shadow: boolean } => {
    if (!isA(el, HTMLElement) || isUnrendered(el)) return { text: textOf(el), shadow: false };
    if (dropsOptionText(el)) return { text: optionTextOf(el as HTMLSelectElement), shadow: true };
    const skipped = isInSkippedAutoContent(el) || holdsSkippedAutoContent(el);
    if (!skipped && !holdsWalkedText(el)) return { text: textOf(el), shadow: false };
    layOutSkippedContent();
    let text = '';
    let shadow = false;
    let drawn = false;
    let firstLetter = firstLetterTransformOf(el, inherited);
    const add = (piece: string, draws = piece !== ''): void => {
      text += piece;
      drawn ||= draws;
      if (piece.trim() !== '') firstLetter = undefined;
    };
    const read = (node: Node): void => {
      if (node.nodeType === 3) {
        const slot = node.parentNode === el && openShadowOf(el) !== null ? (node as Text).assignedSlot : el;
        if (slot === null || (slot !== el && isUnrendered(slot))) return;
        const style = styleOf(slot);
        if (style?.visibility !== 'visible' || skipsContents(slot, style)) return;
        if (localOf(slot) === 'details' && isHtml(slot) && foldsBody(slot)) return;
        const data = (node as Text).data;
        const draws = data.trim() !== '' || drawsBox(node as Text);
        const head = firstLetter === undefined ? '' : (FIRST_LETTER.exec(data)?.[0] ?? '');
        const lead = head === '' ? '' : casedText(head, firstLetter!, slot, text);
        const cased = lead + lineCasedText(node as Text, style.textTransform, slot, text + lead, head.length);
        add(draws ? securedText(cased, style) : cased, draws);
        return;
      }
      if (!isA(node, Element) || isUnrendered(node) || (localOf(node) === 'noscript' && clientRectsOf(node).length === 0)) return;
      if (!isA(node, HTMLElement)) {
        const style = styleOf(node);
        const block = localOf(node) === 'svg' && style?.visibility === 'visible' && !isInlineLevel(style);
        const foreign = foreignTextOf(node, false, block ? '' : text.slice(-2));
        add(block ? `\n${foreign}\n` : foreign, foreign.trim() !== '');
        return;
      }
      if (isA(node, HTMLSlotElement) && node.assignedNodes().length > 0) return;
      const style = styleOf(node)!;
      if (localOf(node) === 'br') {
        firstLetter = undefined;
        add(style.visibility === 'visible' ? '\n' : '');
        return;
      }
      if (localOf(node) === 'select' && style.visibility !== 'visible') return;
      const inner = firstLetter !== undefined && inheritsFirstLetter(style) ? walkedTextWith(node, firstLetter) : walkedTextOf(node);
      shadow ||= inner.shadow;
      const block = (localOf(node) === 'select' ? listsOptions(node) : isBlockLevel(style)) && style.visibility === 'visible' && !skipsContents(node, style);
      if (block || (!inner.shadow && edgeBreakOf(node, false))) text += '\n';
      add(inner.text);
      if (style.display === 'table-cell' && nextBoxOf(node) === 'table-cell') text += '\t';
      if (style.display === 'table-row' && precedesRow(node)) text += '\n';
      if (block || (!inner.shadow && edgeBreakOf(node, true))) text += '\n';
    };
    childNodesOf(el).forEach(read);
    drawn = false;
    const root = openShadowOf(el);
    if (root !== null) childNodesOf(root).forEach(read);
    shadow ||= drawn;
    return shadow || skipped ? { text, shadow } : { text: textOf(el), shadow };
  };

  const walkedTextOf = memoized((el: Element) => walkedTextWith(el, undefined));

  const shadowTextOf = (el: Element): string => walkedTextOf(el).text;

  interface NameWalk {
    readonly inReference: boolean;
    readonly hiddenAllowed: boolean;
    readonly visited: Set<Element>;
    readonly accessible: boolean;
    readonly fromContent: boolean;
  }

  const styleOf = memoized((el: Element): CSSStyleDeclaration | undefined => {
    const style = ownerDocOf(el).defaultView?.getComputedStyle(el);
    if (style !== undefined) noteSkippedContent(el, style);
    return style;
  });

  const rectOf = memoized((el: Element): DOMRect => {
    layOutSkippedContent();
    return rawGetBoundingClientRect.call(el);
  });

  const unlaidTrees = new Set<Node>();
  const laidOutTrees = new Set<Node>();
  const noteSkippedContent = (el: Element, style: CSSStyleDeclaration): void => {
    if (options.mode.kind === 'hidden') return;
    if (style.display === 'none' || style.display === 'contents') return;
    const tree = rootNodeOf(el);
    if (laidOutTrees.has(tree) || unlaidTrees.has(tree)) return;
    if (rawCheckVisibility === undefined) return;
    try {
      if (rawCheckVisibility.call(el, { contentVisibilityAuto: true })) return;
    } catch {
      return;
    }
    const above = flatParentOf(el);
    if (above === null || !isUndisplayed(above)) unlaidTrees.add(tree);
  };
  const layOutSkippedContent = (): void => {
    if (unlaidTrees.size === 0) return;
    for (const tree of unlaidTrees) {
      laidOutTrees.add(tree);
      try {
        const range = ownerDocOf(element).createRange();
        range.selectNodeContents(tree === rootNodeOf(element) ? element : tree);
        range.getBoundingClientRect();
      } catch {}
    }
    unlaidTrees.clear();
  };

  type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  type Affine = readonly [a: number, b: number, c: number, d: number, e: number, f: number];
  type Point = readonly [x: number, y: number];
  const PATH_TOKEN = /[MmZzLlHhVvCcSsQqTtAa]|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;
  const pathTokensOf = (data: string): string[] => Array.from(data.matchAll(PATH_TOKEN), ([token]) => token);
  const pathDataOf = (el: Element, style: CSSStyleDeclaration): string => {
    const attribute = getAttr(el, 'd') ?? '';
    const computed = style.getPropertyValue('d');
    if (computed === '') return attribute;
    const data = /^path\(["'](.*)["']\)$/s.exec(computed)?.[1] ?? '';
    const [ours, theirs] = [pathTokensOf(attribute), pathTokensOf(data)];
    const rounded = ours.length === theirs.length && ours.every((token, k) => token === theirs[k] || Number(Math.fround(Number(token)).toPrecision(6)) === Number(theirs[k]));
    return rounded ? attribute : data;
  };
  const pathShapeOf = (el: Element, style: CSSStyleDeclaration): string =>
    Array.from(pathDataOf(el, style).matchAll(PATH_TOKEN), ([token]) => (/^[A-Za-z]$/.test(token) ? token.toUpperCase() : 'n')).join('');
  const affineOf = (matrix: DOMMatrix): Affine => [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f];
  const inverseOf = ([a, b, c, d, e, f]: Affine): Affine | null => {
    const det = a * d - b * c;
    return det === 0 ? null : [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
  };
  const productOf = ([a, b, c, d, e, f]: Affine, [a2, b2, c2, d2, e2, f2]: Affine): Affine =>
    [a * a2 + c * b2, b * a2 + d * b2, a * c2 + c * d2, b * c2 + d * d2, a * e2 + c * f2 + e, b * e2 + d * f2 + f];
  const mappedPoint = ([a, b, c, d, e, f]: Affine, [x, y]: Point): Point => [a * x + c * y + e, b * x + d * y + f];
  const boxAround = (points: readonly Point[]): Box => {
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of points) {
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
  const mappedBox = (matrix: Affine, box: Box, grow: number): Box => {
    const xs = [box.x - grow, box.x + box.width + grow];
    const ys = [box.y - grow, box.y + box.height + grow];
    return boxAround(xs.flatMap((x) => ys.map((y) => mappedPoint(matrix, [x, y]))));
  };
  const arcPointsOf = (from: Point, args: readonly number[], to: Point): Point[] => {
    const f = Math.fround;
    const [x0, y0, x1, y1] = [f(from[0]), f(from[1]), f(to[0]), f(to[1])];
    const [rx = 0, ry = 0, angle = 0, large = 0, sweep = 0] = args.map(f);
    if (rx === 0 || ry === 0 || (x0 === x1 && y0 === y1)) return [];
    const snap = (value: number): number => (Math.abs(value) <= 1 / 4096 ? 0 : f(value));
    const turn = f(angle * f(f(Math.PI) / 180));
    const [cos, sin] = [snap(Math.cos(turn)), snap(Math.sin(turn))];
    const [mx, my] = [f(f(x0 - x1) * 0.5), f(f(y0 - y1) * 0.5)];
    const [tx, ty] = [f(f(cos * mx) + f(sin * my)), f(f(-sin * mx) + f(cos * my))];
    const fit = f(f(f(tx * tx) / f(rx * rx)) + f(f(ty * ty) / f(ry * ry)));
    const grow = fit > 1 ? f(Math.sqrt(fit)) : 1;
    const [sx, sy] = [f(Math.abs(rx) * grow), f(Math.abs(ry) * grow)];
    const [a, b, c, d] = [f(f(1 / sx) * cos), f(f(1 / sx) * sin), f(f(1 / sy) * -sin), f(f(1 / sy) * cos)];
    const unit = (x: number, y: number): Point => [f(f(x * a) + f(y * b)), f(f(x * c) + f(y * d))];
    const back = ([x, y]: Point): Point => [cos * sx * x - sin * sy * y, sin * sx * x + cos * sy * y];
    const [u1, u2] = [unit(x0, y0), unit(x1, y1)];
    const [dx, dy] = [f(u2[0] - u1[0]), f(u2[1] - u1[1])];
    const root = f(Math.sqrt(Math.max(f(f(1 / f(f(dx * dx) + f(dy * dy))) - 0.25), 0)));
    const scale = sweep === large ? -root : root;
    const [cx, cy] = [f(f(f(u1[0] + u2[0]) * 0.5) - f(dy * scale)), f(f(f(u1[1] + u2[1]) * 0.5) + f(dx * scale))];
    const start = f(Math.atan2(f(u1[1] - cy), f(u1[0] - cx)));
    const full = 2 * f(Math.PI);
    let sweepAngle = f(f(Math.atan2(f(u2[1] - cy), f(u2[0] - cx))) - start);
    if (sweepAngle < 0 && sweep === 1) sweepAngle = f(sweepAngle + full);
    else if (sweepAngle > 0 && sweep === 0) sweepAngle = f(sweepAngle - full);
    if (Math.abs(sweepAngle) < Math.PI / 1e6) return [];
    const isChromium = globalThis.CSS.supports('-webkit-app-region', 'drag');
    const segmentsPerTurn = isChromium ? 3 : 360;
    const segments = Math.ceil(Math.abs(f(sweepAngle / f(full / segmentsPerTurn))));
    const step = sweepAngle / segments;
    const t = Math.tan(step / 2);
    const points: Point[] = [];
    for (let k = 1; k <= segments; k++) {
      const [ex, ey] = [Math.cos(start + k * step), Math.sin(start + k * step)];
      points.push(back([cx + ex + t * ey, cy + ey - t * ex]));
      if (k < segments) points.push(back([cx + ex, cy + ey]));
    }
    return points;
  };
  const PATH_ARITY: Readonly<Record<string, number>> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
  const pathPointsOf = (data: string): Point[] | null => {
    const tokens = pathTokensOf(data);
    const points: Point[] = [];
    let at: Point = [0, 0];
    let start: Point = at;
    let command = '';
    let previous = '';
    let lastControl: Point = at;
    const reflected = (kinds: string): Point => (previous !== '' && kinds.includes(previous) ? [2 * at[0] - lastControl[0], 2 * at[1] - lastControl[1]] : at);
    for (let i = 0; i < tokens.length; ) {
      const letter = /^[A-Za-z]$/.test(tokens[i]!);
      if (letter) command = tokens[i++]!;
      const kind = command.toUpperCase();
      const arity = PATH_ARITY[kind];
      if (arity === undefined || (arity === 0 && !letter)) break;
      if (kind === 'A' && !tokens.slice(i + 3, i + 5).every((flag) => flag === '0' || flag === '1')) return null;
      const args = tokens.slice(i, i + arity).map(Number);
      if (args.length < arity || args.some(Number.isNaN)) break;
      i += arity;
      const [ox, oy] = command === kind ? [0, 0] : at;
      const point = (k: number): Point => [ox + args[k]!, oy + args[k + 1]!];
      if (kind !== 'M') points.push(at);
      if (kind === 'C' || kind === 'S') {
        points.push(kind === 'C' ? point(0) : reflected('CS'));
        lastControl = point(arity - 4);
        points.push(lastControl);
      } else if (kind === 'Q' || kind === 'T') {
        lastControl = kind === 'Q' ? point(0) : reflected('QT');
        points.push(lastControl);
      } else if (kind === 'A') {
        points.push(...arcPointsOf(at, args, point(5)));
      }
      if (kind === 'Z') at = start;
      else if (kind === 'H') at = [ox + args[0]!, at[1]];
      else if (kind === 'V') at = [at[0], oy + args[0]!];
      else at = point(arity - 2);
      if (kind === 'M') {
        start = at;
        command = command === 'm' ? 'l' : 'L';
      } else {
        points.push(at);
      }
      previous = kind;
    }
    return points;
  };
  const geometryBoxOf = (el: Element, tag: string, style: CSSStyleDeclaration, box: Box, matrix: Affine): Box => {
    let points: Point[] | null = null;
    if (tag === 'path') {
      points = pathPointsOf(pathDataOf(el, style));
    } else if (tag === 'line') {
      const line = el as SVGLineElement;
      points = [[line.x1.animVal.value, line.y1.animVal.value], [line.x2.animVal.value, line.y2.animVal.value]];
    } else if (tag === 'polyline' || tag === 'polygon') {
      const list = (el as SVGPolylineElement).animatedPoints;
      points = Array.from({ length: list.numberOfItems }, (_, k): Point => [list.getItem(k).x, list.getItem(k).y]);
    }
    return points === null || points.length === 0 ? mappedBox(matrix, box, 0) : boxAround(points.map((point) => mappedPoint(matrix, point)));
  };

  const typedLengthOf = (value: CSSNumericValue, percent: number): number => {
    const of = (part: CSSNumericValue): number => typedLengthOf(part, percent);
    if (value instanceof CSSUnitValue) {
      if (value.unit === 'percent') return (value.value / 100) * percent;
      return value.unit === 'px' || value.unit === 'number' ? value.value : Number.NaN;
    }
    if (value instanceof CSSMathSum) return Array.from(value.values, of).reduce((sum, part) => sum + part, 0);
    if (value instanceof CSSMathProduct) return Array.from(value.values, of).reduce((product, part) => product * part, 1);
    if (value instanceof CSSMathNegate) return -of(value.value);
    if (value instanceof CSSMathInvert) return 1 / of(value.value);
    if (value instanceof CSSMathMin) return Math.min(...Array.from(value.values, of));
    if (value instanceof CSSMathMax) return Math.max(...Array.from(value.values, of));
    if (value instanceof CSSMathClamp) return Math.max(of(value.lower), Math.min(of(value.value), of(value.upper)));
    return Number.NaN;
  };

  const viewportSizeOf = (svg: SVGSVGElement | null | undefined): [number, number] => {
    if (svg === null || svg === undefined) return [0, 0];
    const style = svg.ownerSVGElement === null ? styleOf(svg) : undefined;
    if (style === undefined) return [svg.width.baseVal.value, svg.height.baseVal.value];
    const px = (value: string): number => Number.parseFloat(value) || 0;
    if (style.boxSizing !== 'border-box') return [px(style.width), px(style.height)];
    return [
      px(style.width) - px(style.paddingLeft) - px(style.paddingRight) - px(style.borderLeftWidth) - px(style.borderRightWidth),
      px(style.height) - px(style.paddingTop) - px(style.paddingBottom) - px(style.borderTopWidth) - px(style.borderBottomWidth),
    ];
  };

  const dividesByW = (el: Element): boolean => {
    if (typeof DOMMatrix !== 'function') return false;
    for (let at: Element | null = el; at !== null; at = isTopLayer(at) ? null : flatParentOf(at)) {
      const transform = styleOf(at)?.transform ?? 'none';
      if (!transform.startsWith('matrix3d')) continue;
      const m = new DOMMatrix(transform);
      if (m.m34 !== 0 || m.m44 !== 1) return true;
    }
    return false;
  };

  const strokeRectOf = (el: Element, style: CSSStyleDeclaration | undefined): Box | undefined => {
    if (rawGetBBox === undefined || rawGetScreenCTM === undefined || rawGetCTM === undefined) return undefined;
    if (style === undefined || style.stroke === 'none') return undefined;
    if (typeof SVGGeometryElement !== 'function' || !isA(el, SVGGeometryElement) || clientRectsOf(el).length === 0) return undefined;
    const box = rawGetBBox.call(el);
    const tag = localOf(el);
    let joins = false;
    if (tag === 'path') {
      const shape = pathShapeOf(el, style).replace(/^(?:Mnn)+(?=M)/, '');
      if (!shape.startsWith('M')) return undefined;
      joins = !/^Mnn(?:L?nn|[HV]n)$/.test(shape);
    } else if (tag === 'polyline' || tag === 'polygon') {
      const points = (el as SVGPolylineElement).animatedPoints.numberOfItems;
      if (points === 0) return undefined;
      joins = tag === 'polygon' || points !== 2;
    } else if (tag !== 'line' && (box.width <= 0 || box.height <= 0)) {
      return undefined;
    }
    const viewportDiagonal = (): number => {
      const viewport = el.ownerSVGElement;
      const viewBox = viewport?.viewBox.baseVal;
      const [w, h] = viewBox !== undefined && viewBox !== null && viewBox.width > 0 && viewBox.height > 0
        ? [viewBox.width, viewBox.height]
        : viewportSizeOf(viewport);
      return Math.sqrt((w * w + h * h) / 2);
    };
    let width = Number.parseFloat(style.strokeWidth);
    if (style.strokeWidth.endsWith('%')) {
      width = (width / 100) * viewportDiagonal();
    } else if (Number.isNaN(width) && rawComputedStyleMap !== undefined) {
      const value = rawComputedStyleMap.call(el).get('stroke-width');
      width = value instanceof CSSNumericValue ? typedLengthOf(value, viewportDiagonal()) : Number.NaN;
    }
    if (!(width > 0)) return undefined;
    let factor = 1;
    if (tag !== 'rect' && tag !== 'circle' && tag !== 'ellipse' && style.strokeLinecap === 'square') factor = Math.SQRT2;
    if (joins && style.strokeLinejoin === 'miter') factor = Math.max(factor, Number.parseFloat(style.strokeMiterlimit) || 4);
    const grow = (width / 2) * factor;
    const screenCTMOmitsZoom = globalThis.CSS.supports('-moz-appearance', 'none');
    const screenOf = (target: SVGGraphicsElement): Affine | null => {
      const ctm = rawGetScreenCTM.call(target);
      if (ctm === null) return null;
      const z = screenCTMOmitsZoom ? cssZoomOf(target) : 1;
      return [ctm.a * z, ctm.b * z, ctm.c * z, ctm.d * z, ctm.e, ctm.f];
    };
    const screen = screenOf(el);
    if (screen === null) return undefined;
    let root = el.ownerSVGElement;
    while (root?.ownerSVGElement) root = root.ownerSVGElement;
    if (typeof rawGetBoxQuads === 'function' && root !== null && (transformMatrixOf(root) === null || dividesByW(root))) {
      const corners = rawGetBoxQuads.call(el).flatMap((quad): Point[] => [quad.p1, quad.p2, quad.p3, quad.p4].map((p): Point => [p.x, p.y]));
      return corners.length === 0 ? undefined : boxAround(corners);
    }
    if (style.vectorEffect !== 'non-scaling-stroke') return mappedBox(screen, box, grow);
    const rootScreen = root === null ? null : screenOf(root);
    const rootViewBox = root === null ? null : rawGetCTM.call(root);
    const fromScreen = rootScreen === null ? null : inverseOf(rootScreen);
    if (rootViewBox === null || fromScreen === null) return undefined;
    const [a, b, c, d] = productOf(productOf(affineOf(rootViewBox), fromScreen), screen);
    const toViewport: Affine = [a, b, c, d, 0, 0];
    const fromViewport = inverseOf(toViewport);
    if (fromViewport === null) return undefined;
    return mappedBox(screen, mappedBox(fromViewport, geometryBoxOf(el, tag, style, box, toViewport), grow), 0);
  };

  const BOXES_THAT_SKIP_NOTHING = new Set(['contents', 'inline', 'inline list-item', 'table', 'inline-table', 'table-row', 'table-row-group', 'table-header-group', 'table-footer-group', 'ruby', 'ruby-text']);

  const skipsContents = (el: Element, style: CSSStyleDeclaration | undefined): boolean => {
    if (style?.getPropertyValue('content-visibility') !== 'hidden') return false;
    const svg = 'http://www.w3.org/2000/svg';
    if (el.namespaceURI === svg) {
      const parent = parentElOf(el);
      return localOf(el) === 'svg' && (parent === null || parent.namespaceURI !== svg || localOf(parent) === 'foreignObject');
    }
    if (!BOXES_THAT_SKIP_NOTHING.has(style.display)) return true;
    return (localOf(el) === 'button' || localOf(el) === 'fieldset') && el.namespaceURI === 'http://www.w3.org/1999/xhtml' && style.display !== 'contents';
  };

  const nameWalk = (visited: readonly Element[], accessible: boolean, fromContent = false): NameWalk => ({
    inReference: false,
    hiddenAllowed: false,
    visited: new Set(visited),
    accessible,
    fromContent,
  });

  const ICON_GLYPHS = /\p{Co}/gu;

  const withoutGlyphs = (name: string): string => {
    const spaced = name.replace(ICON_GLYPHS, ' ');
    return spaced === name ? name : spaced.replace(/\s+/g, ' ').trim();
  };

  const reportedName = (el: Element, name: string | null): string | null => {
    if (name === null) return null;
    const shown = withoutGlyphs(name);
    if (shown !== '' || shown === name) return shown;
    const title = (getAttr(el, 'title') ?? '').trim();
    return title === '' ? null : title;
  };

  const contentTextOf = (el: Element, value: string, pseudo: boolean): string | null => {
    const tokens: string[] = [];
    const token = /\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[-\w]+\(|\/|[-\w]+)/gy;
    const inner = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[()]/g;
    let match: RegExpExecArray | null;
    let end = 0;
    while ((match = token.exec(value)) !== null) {
      const start = token.lastIndex - match[1]!.length;
      if (match[1]!.endsWith('(')) {
        inner.lastIndex = token.lastIndex;
        let depth = 1;
        let part: RegExpExecArray | null;
        while (depth > 0 && (part = inner.exec(value)) !== null) {
          if (part[0] === '(') depth++;
          else if (part[0] === ')') depth--;
        }
        if (depth > 0) break;
        token.lastIndex = inner.lastIndex;
      }
      tokens.push(value.slice(start, token.lastIndex));
      end = token.lastIndex;
    }
    if (value.slice(end).trim() !== '' || (!pseudo && tokens.indexOf('/') === -1)) return null;
    let text = '';
    for (const part of tokens.slice(tokens.lastIndexOf('/') + 1)) {
      const attribute = /^attr\(\s*([-\w]+)\s*\)$/.exec(part);
      if (attribute !== null) {text += getAttr(el, attribute[1]!) ?? '';}
      else if (part.startsWith('"') || part.startsWith("'")) {
        text += part.slice(1, -1).replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_all, hex: string | undefined, char: string | undefined) =>
          hex === undefined ? char! : String.fromCodePoint(Number.parseInt(hex, 16)));
      } else {return null;}
    }
    return text;
  };

  const generatedContentOf = (el: Element, pseudo: '::before' | '::after'): string => {
    const style = ownerDocOf(el).defaultView?.getComputedStyle(el, pseudo);
    if (style === undefined || style.display === 'none' || style.visibility === 'hidden') return '';
    const value = style.content;
    if (value === '' || value === 'none' || value === 'normal') return '';
    const text = contentTextOf(el, value, true);
    if (text === null) return '';
    return style.display === 'inline' ? text : ` ${text} `;
  };

  const ownContentOf = memoized((el: Element): string | null => {
    const style = styleOf(el);
    if (style === undefined || style.display === 'none' || style.visibility === 'hidden') return null;
    const value = style.content;
    return value === '' || value === 'none' || value === 'normal' ? null : contentTextOf(el, value, false);
  });

  const beforeContentOf = memoized((el: Element) => generatedContentOf(el, '::before'));
  const afterContentOf = memoized((el: Element) => generatedContentOf(el, '::after'));

  const isNameHidden = (el: Element, style: CSSStyleDeclaration | undefined): boolean =>
    (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true' ||
    (style !== undefined && (style.display === 'none' || (style.visibility !== 'visible' && !(localOf(el) === 'option' && elClosest(el, 'select') !== null))));

  const altOf = (el: Element): string | null => {
    const named = isA(el, HTMLImageElement) || isA(el, HTMLAreaElement) || (isA(el, HTMLInputElement) && el.type === 'image');
    const alt = named ? getAttr(el, 'alt') : null;
    return alt !== null && alt.trim() !== '' ? alt.trim() : null;
  };

  const optionLabelOf = (el: Element): string | null => {
    const label = isA(el, HTMLOptionElement) || isA(el, HTMLOptGroupElement) ? getAttr(el, 'label') : null;
    return label !== null && label.trim() !== '' ? label.trim() : null;
  };

  const svgTitleOf = (el: Element): string | null => {
    if (!isA(el, SVGElement)) return null;
    const title = Array.from(el.children).find((child) => isA(child, SVGTitleElement));
    const name = title === undefined
      ? ''
      : contentNameOf(title, styleOf(title), {
        inReference: true,
        hiddenAllowed: isReferenceHidden(title),
        visited: new Set(),
        accessible: true,
        fromContent: false,
      });
    const text = name.replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };

  const isPresentational = (el: Element): boolean => {
    const role = implicitRole(el);
    return role === 'presentation' || role === 'none';
  };

  const isReferenceHidden = (el: Element): boolean => isHiddenForAria(el) || elClosest(el, '[aria-hidden="true" i]') !== null;

  const referencedElementOf = (el: Element, id: string): Element | null => {
    const root = rootNodeOf(el);
    return isA(root, Document) || isA(root, DocumentFragment) ? root.getElementById(id) : null;
  };

  const labelledByTargetsOf = (el: Element): readonly Element[] | null => {
    const reflected = labelledByElementsOf(el);
    if (reflected !== null) return reflected;
    const ids = (getAttr(el, 'aria-labelledby') ?? '').trim();
    if (ids === '') return null;
    const resolved: Element[] = [];
    for (const id of ids.split(/\s+/)) {
      const target = referencedElementOf(el, id);
      if (target !== null) resolved.push(target);
    }
    return resolved.length === 0 ? null : resolved;
  };

  const referencedNamesOf = (el: Element, walk: NameWalk): string[] | null => {
    if (walk.inReference) return null;
    const targets = labelledByTargetsOf(el);
    if (targets === null) return null;
    const contributions: string[] = [];
    for (const target of targets) {
      contributions.push(
        contentNameOf(target, styleOf(target), {
          inReference: true,
          hiddenAllowed: target === el ? walk.hiddenAllowed : isReferenceHidden(target),
          visited: walk.visited,
          accessible: walk.accessible,
          fromContent: false,
        }),
      );
    }
    if (contributions.join(' ') === '') return null;
    return contributions.map((text) => text.replace(/\s+/g, ' ').trim()).filter((name) => name !== '');
  };

  const RANGE_ROLES = ['progressbar', 'scrollbar', 'slider', 'spinbutton', 'meter'];
  const VALUE_WIDGET_ROLES = ['textbox', 'searchbox', 'combobox', ...RANGE_ROLES];

  const isValueWidget = (el: Element): boolean => VALUE_WIDGET_ROLES.indexOf(implicitRole(el) ?? '') !== -1;

  const rangeValueOf = (el: Element): string | null => {
    const filled = (name: string): string | null => {
      const text = getAttr(el, name);
      return text === null || text.trim() === '' ? null : text;
    };
    const aria = filled('aria-valuetext') ?? filled('aria-valuenow');
    if (aria !== null) return aria;
    if (!isHtml(el) || (localOf(el) !== 'meter' && localOf(el) !== 'progress') || !hasAttribute.call(el, 'value')) {
      return null;
    }
    const prototype = localOf(el) === 'progress' ? HTMLProgressElement.prototype : HTMLMeterElement.prototype;
    const read = Object.getOwnPropertyDescriptor(prototype, 'value')?.get;
    return read === undefined ? null : String(read.call(el));
  };

  const widgetValueOf = (el: Element): string | null => {
    const role = implicitRole(el);
    if (role === 'textbox' || role === 'searchbox') return textOf(el);
    if (role === 'combobox') return nameTextOf(el, true, el, true);
    return RANGE_ROLES.indexOf(role ?? '') !== -1 ? rangeValueOf(el) : null;
  };

  const embeddedControlNameOf = (el: Element, walk: NameWalk): string | null => {
    const role = ariaRoleOf(el);
    if (role === null) return null;
    if ((labelledByTargetsOf(el) ?? []).indexOf(el) !== -1) return null;
    if (elMatches(el, options.secureFieldSelector)) return '';
    if (role === 'textbox' || role === 'searchbox') {
      return isA(el, HTMLInputElement) || isA(el, HTMLTextAreaElement) ? valueOf(el) : textContentOf(el);
    }
    if (role === 'combobox' || role === 'listbox') {
      let selected: Element[];
      if (isA(el, HTMLSelectElement)) {
        selected = Array.from(el.selectedOptions);
        if (selected.length === 0 && el.options.length > 0) selected.push(el.options[0]!);
      } else {
        const listbox = role === 'combobox' ? ariaOwnedOf(el).find((owned) => implicitRole(owned) === 'listbox') : el;
        selected = listbox === undefined
          ? []
          : ariaOwnedOf(listbox).filter((owned) => ariaBoolean(owned, 'aria-selected') === true && implicitRole(owned) === 'option');
      }
      if (selected.length === 0 && isA(el, HTMLInputElement)) return valueOf(el);
      return selected
        .filter((option) => walk.hiddenAllowed || !isHiddenForAria(option))
        .map((option) => contentNameOf(option, styleOf(option), walk))
        .join(' ');
    }
    if (RANGE_ROLES.indexOf(role ?? '') !== -1) {
      if (hasAttribute.call(el, 'aria-valuetext')) return getAttr(el, 'aria-valuetext') ?? '';
      if (hasAttribute.call(el, 'aria-valuenow')) return getAttr(el, 'aria-valuenow') ?? '';
      return getAttr(el, 'value') ?? '';
    }
    return role === 'menu' ? '' : null;
  };

  const ariaOwnedOf = (el: Element): Element[] => {
    const owned = Array.from(el.querySelectorAll('*'));
    for (const id of (getAttr(el, 'aria-owns') ?? '').trim().split(/\s+/)) {
      const target = id === '' ? null : referencedElementOf(el, id);
      if (target !== null) owned.push(target, ...Array.from(target.querySelectorAll('*')));
    }
    return owned;
  };

  const isButtonInput = (el: Element): el is HTMLInputElement & { type: 'button' | 'submit' | 'reset' } =>
    isA(el, HTMLInputElement) && (el.type === 'button' || el.type === 'submit' || el.type === 'reset');

  const isUndrawnOptionPart = (el: Element): boolean => {
    const parent = parentElOf(el);
    return parent !== null && elClosest(parent, 'select option, datalist option') !== null && clientRectsOf(el).length === 0;
  };

  const plainTextOf = (el: Element): string => {
    if (isA(el, SVGElement) || NAME_OPAQUE_TAGS.has(tagOf(el))) return '';
    let out = '';
    for (let child = firstChildOf(el); child !== null; child = nextSiblingOf(child)) {
      if (child.nodeType === 3) out += child.nodeValue ?? '';
      else if (isA(child, Element) && !isNameHidden(child, styleOf(child))) out += plainTextOf(child);
    }
    return out;
  };

  const contentNameOf = (el: Element, style: CSSStyleDeclaration | undefined, walk: NameWalk): string => {
    if (walk.visited.has(el)) return '';
    const contentsRoot = style?.display === 'contents' && (getAttr(el, 'aria-hidden') ?? '').toLowerCase() !== 'true';
    if (!walk.hiddenAllowed && (isFoldedAway(el) || (contentsRoot ? shadowRootOf(el) === null && isHiddenForAria(el) : isNameHidden(el, style)))) {
      walk.visited.add(el);
      return '';
    }
    if (!walk.hiddenAllowed && !contentsRoot && isUndrawnOptionPart(el)) {
      walk.visited.add(el);
      return plainTextOf(el);
    }
    const referenced = referencedNamesOf(el, walk);
    walk.visited.add(el);
    if (referenced !== null) return referenced.join(' ');
    const embedded = walk.accessible ? embeddedControlNameOf(el, walk) : null;
    if (embedded !== null) return embedded;
    const ariaLabel = getAttr(el, 'aria-label');
    if (ariaLabel !== null && ariaLabel.trim() !== '') return ariaLabel.trim();
    const presentational = isPresentational(el);
    const labelledImage = walk.accessible && !walk.inReference && isA(el, HTMLInputElement) && el.type === 'image' && associatedLabels(el).length > 0;
    if (labelledImage) {
      const labelled = nativeControlNameOf(el, walk);
      if (labelled !== null) return labelled;
    }
    const alternative = presentational ? null : (altOf(el) ?? svgTitleOf(el));
    if (alternative !== null) return alternative;
    const optionLabel = optionLabelOf(el);
    if (optionLabel !== null) return optionLabel;
    if (isButtonInput(el) && !elMatches(el, options.secureFieldSelector)) {
      if (valueOf(el).trim() !== '') return valueOf(el).trim();
      if (el.type === 'submit') return 'Submit';
      if (el.type === 'reset') return 'Reset';
      const title = getAttr(el, 'title');
      return title === null ? '' : title.trim();
    }
    const native = walk.accessible ? nativeControlNameOf(el, walk) : null;
    if (native !== null) return native;
    const namedTable = walk.accessible && !presentational && localOf(el) === 'table';
    const tableCaption = namedTable ? namingChildOf(el) : undefined;
    if (tableCaption !== undefined) {
      const hiddenAllowed = walk.hiddenAllowed || isReferenceHidden(tableCaption);
      return contentNameOf(tableCaption, styleOf(tableCaption), { ...walk, fromContent: false, hiddenAllowed });
    }
    const tableSummary = namedTable ? getAttr(el, 'summary') : null;
    if (tableSummary !== null && tableSummary !== '') return tableSummary;
    if (NAME_OPAQUE_TAGS.has(tagOf(el))) return '';
    const captioned = (walk.inReference || localOf(el) === 'figure') && labelledByTargetsOf(el) === null;
    const caption = walk.accessible && captioned && !presentational ? namingChildOf(el) : undefined;
    if (caption !== undefined) {
      return contentNameOf(caption, styleOf(caption), { ...walk, hiddenAllowed: walk.hiddenAllowed || isReferenceHidden(caption), fromContent: false });
    }
    if (walk.fromContent && !addsContentToName(el)) return excludedDescendantNameOf(el, walk);
    const content = childrenNameOf(el, walk);
    if (content !== '' || presentational) return content;
    const title = getAttr(el, 'title');
    return title === null ? '' : title.trim();
  };

  const NATIVE_CONTROL_TAGS = ['INPUT', 'TEXTAREA', 'SELECT', 'METER', 'PROGRESS'];

  const nativeControlNameOf = (el: Element, walk: NameWalk): string | null => {
    if (isPresentational(el)) return null;
    const native = NATIVE_CONTROL_TAGS.indexOf(tagOf(el)) !== -1;
    if (!(isA(el, HTMLInputElement) && el.type === 'file') && labelledByTargetsOf(el) !== null) {
      return native ? (el.getAttribute('title') ?? '').trim() : null;
    }
    const labels = associatedLabels(el);
    if (labels.length > 0) {
      return labels
        .map((label) =>
          contentNameOf(label, styleOf(label), {
            inReference: false,
            hiddenAllowed: isReferenceHidden(label),
            visited: walk.visited,
            accessible: true,
            fromContent: false,
          })
            .replace(/\s+/g, ' ')
            .trim())
        .filter((text) => text !== '')
        .join(' ');
    }
    if (tagOf(el) === 'OUTPUT') return (getAttr(el, 'title') ?? '').trim();
    if (!native) return null;
    if (isA(el, HTMLInputElement) && el.type === 'file') return 'Choose File';
    const title = (el.getAttribute('title') ?? '').trim();
    if (title === '' && isA(el, HTMLInputElement) && el.type === 'image') return 'Submit';
    if (title !== '' || !isPlaceholderNamed(el, null)) return title;
    return (el.getAttribute('placeholder') ?? '').trim();
  };

  const addsContentToName = (el: Element): boolean => {
    const tag = tagOf(el).toLowerCase();
    const contentRole = isEditingHost(el) ? ariaRoleOf(el) : implicitRole(el);
    const role = explicitRole(el) === null && tag in PLAYWRIGHT_TAG_ROLES ? PLAYWRIGHT_TAG_ROLES[tag] ?? null : contentRole;
    return role === null || ACCNAME_CONTENT_ROLES.has(role) || CONTENT_DESCENDANT_ROLES.has(role);
  };

  const PLAYWRIGHT_TAG_ROLES: Readonly<Record<string, string | null>> = {
    address: null,
    blockquote: 'blockquote',
    math: 'math',
    search: 'search',
  };

  const excludedDescendantNameOf = (el: Element, walk: NameWalk): string => {
    const caption = namingChildOf(el);
    if (caption === undefined) return getAttr(el, 'title')?.trim() ?? '';
    const hiddenAllowed = walk.hiddenAllowed || isReferenceHidden(caption);
    return contentNameOf(caption, styleOf(caption), { ...walk, fromContent: false, hiddenAllowed });
  };

  const childrenNameOf = (el: Element, walk: NameWalk): string => {
    const own = walk.accessible ? ownContentOf(el) : null;
    if (own !== null) return beforeContentOf(el) + own + afterContentOf(el);
    let out = walk.accessible ? beforeContentOf(el) : '';
    for (const child of contentChildrenOf(el, walk)) {
      if (child.nodeType === 3) {
        if (walk.hiddenAllowed || !foldsChild(el, child)) out += maskedTextOf(child as Text, el, out);
        continue;
      }
      if (!isA(child, Element) || (!walk.hiddenAllowed && (isA(child, SVGTitleElement) || isA(child, SVGDescElement)))) continue;
      const style = styleOf(child);
      const token = contentNameOf(child, style, walk);
      const block = tagOf(child) === 'BR' || (style?.display ?? 'inline') !== 'inline';
      out += block ? ` ${token} ` : token;
    }
    const owns = getAttr(el, 'aria-owns');
    if (owns !== null && owns.trim() !== '') {
      const root = rootNodeOf(el);
      const lookup = isA(root, Document) || isA(root, ShadowRoot) ? root : ownerDocOf(el);
      for (const id of owns.trim().split(/\s+/)) {
        const owned = lookup.getElementById(id);
        if (owned === null || walk.visited.has(owned) || (!walk.hiddenAllowed && isHiddenForAria(owned))) continue;
        const style = styleOf(owned);
        const token = contentNameOf(owned, style, walk);
        const block = tagOf(owned) === 'BR' || (style?.display ?? 'inline') !== 'inline';
        out += block ? ` ${token} ` : token;
      }
    }
    return walk.accessible ? out + afterContentOf(el) : out;
  };

  const contentChildrenOf = (el: Element, walk: NameWalk): ChildNode[] => {
    if (isA(el, HTMLSlotElement)) {
      const assigned = el.assignedNodes();
      if (assigned.length > 0) return assigned as ChildNode[];
    }
    const shadow = shadowRootOf(el);
    if (shadow === null) return Array.from(childNodesOf(el));
    const unslotted = walk.hiddenAllowed && openShadowOf(el) !== null
      ? Array.from(childNodesOf(el)).filter((child) => (child as Element | Text).assignedSlot === null)
      : [];
    return [...unslotted, ...Array.from(childNodesOf(shadow))];
  };

  const nameTextOf = (el: Element, accessible: boolean, named: Element = el, fromContent = false): string => {
    const style = styleOf(el);
    const contentsRoot = style?.display === 'contents' && (getAttr(el, 'aria-hidden') ?? '').toLowerCase() !== 'true';
    if (!contentsRoot && isNameHidden(el, style)) return '';
    if (NAME_OPAQUE_TAGS.has(tagOf(el))) return '';
    return childrenNameOf(el, nameWalk([el, named], accessible, fromContent)).replace(/\s+/g, ' ').trim();
  };

  const NAME_OPAQUE_TAGS: ReadonlySet<string> = new Set(['TEXTAREA', 'SELECT', 'INPUT', 'SCRIPT', 'STYLE', 'NOSCRIPT']);

  const ACCNAME_CONTENT_ROLES: ReadonlySet<string> = new Set([
    'button',
    'cell',
    'checkbox',
    'columnheader',
    'gridcell',
    'heading',
    'link',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'radio',
    'row',
    'rowheader',
    'switch',
    'tab',
    'tooltip',
    'treeitem',
  ]);

  const NAME_FROM_CONTENT_ROLES: ReadonlySet<string> = new Set([...ACCNAME_CONTENT_ROLES, 'listitem', 'status', 'alert']);

  const CONTENT_DESCENDANT_ROLES: ReadonlySet<string> = new Set([
    'caption', 'code', 'contentinfo', 'definition', 'deletion', 'emphasis', 'insertion', 'list', 'listitem',
    'mark', 'none', 'paragraph', 'presentation', 'region', 'row', 'rowgroup', 'section', 'strong',
    'subscript', 'superscript', 'table', 'term', 'time',
  ]);

  const NAMING_CHILD_TAGS: Readonly<Record<string, string>> = { fieldset: 'legend', figure: 'figcaption', table: 'caption' };

  const namingChildOf = (el: Element): Element | undefined => {
    const captionTag = NAMING_CHILD_TAGS[tagOf(el).toLowerCase()];
    return captionTag === undefined ? undefined : Array.from(el.children).find((child) => tagOf(child).toLowerCase() === captionTag);
  };

  const labelsByRoot = new Map<Node, Map<Element, HTMLLabelElement[]>>();

  const labelsByControlIn = (root: Node): Map<Element, HTMLLabelElement[]> => {
    const cached = labelsByRoot.get(root);
    if (cached !== undefined) return cached;
    const byControl = new Map<Element, HTMLLabelElement[]>();
    labelsByRoot.set(root, byControl);
    if (!isTreeRoot(root)) return byControl;
    const controlOf = Object.getOwnPropertyDescriptor(HTMLLabelElement.prototype, 'control')?.get;
    if (controlOf === undefined) return byControl;
    for (const label of Array.from(root.querySelectorAll('label'))) {
      if (!isHtml(label)) continue;
      const control = controlOf.call(label) as Element | null;
      if (control === null) continue;
      const labels = byControl.get(control);
      if (labels === undefined) byControl.set(control, [label]);
      else labels.push(label);
    }
    return byControl;
  };

  const associatedLabels = (el: Element): readonly HTMLLabelElement[] => labelsByControlIn(rootNodeOf(el)).get(el) ?? [];

  const textCache = new Map<Node, string>();

  const skipTextEl = (el: Element): boolean => {
    const name = nodeNameOf(el);
    const head = ownerDocOf(el).head;
    return name === 'SCRIPT' || name === 'NOSCRIPT' || name === 'STYLE' || (head !== null && head.contains(el));
  };

  const domTextOf = (root: Node): string => {
    const cached = textCache.get(root);
    if (cached !== undefined) return cached;
    let full = '';
    if (root.nodeType === 1) {
      const el = root as Element;
      if (skipTextEl(el)) {
        textCache.set(root, full);
        return full;
      }
      if (isA(el, HTMLInputElement) && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')) {
        full = valueOf(el);
        textCache.set(root, full);
        return full;
      }
    }
    for (let child = firstChildOf(root); child !== null; child = nextSiblingOf(child)) {
      if (child.nodeType === 3) full += child.nodeValue ?? '';
      else if (child.nodeType === 1) full += domTextOf(child);
    }
    if (root.nodeType === 1) { const open = openShadowOf(root as Element); if (open !== null) full += domTextOf(open); }
    textCache.set(root, full);
    return full;
  };

  const flatTextOf = (el: Element): string => domTextOf(el).replace(/\s+/g, ' ').trim();

  const labelTextsOf = (label: Element): string[] => [flatTextOf(label), nameTextOf(label, false)];

  const labelSourceOf = (el: Element): string[] => {
    const targets = labelledByTargetsOf(el);
    if (targets !== null) return [...(referencedNamesOf(el, nameWalk([], false)) ?? []), ...targets.map(flatTextOf)];
    const ariaLabel = (getAttr(el, 'aria-label') ?? '').trim();
    if (ariaLabel !== '') return [ariaLabel];
    return associatedLabels(el).flatMap(labelTextsOf);
  };

  const labelsOf = (el: Element): string[] | null => {
    const shown = labelSourceOf(el).map(withoutGlyphs).filter((label, at, all) => label !== '' && all.indexOf(label) === at);
    for (const label of shown.slice()) {
      const unbroken = label.replace(/[\u200b\u00ad]/g, '');
      if (unbroken !== label && unbroken.trim() !== '') shown.push(unbroken);
    }
    return shown.length === 0 ? null : shown;
  };

  const directTextOf = memoized((el: Element): string => {
    if (localOf(el) === 'textarea' && isHtml(el)) return '';
    const tag = tagOf(el).toLowerCase();
    if (OPAQUE_TAGS.indexOf(tag) !== -1 && tag !== 'svg' && tag !== 'math') return '';
    if (skipsContents(el, styleOf(el)) || (isA(el, HTMLSlotElement) && el.assignedNodes().length > 0 && flowsInLine(el))) return '';
    return textNodesOf(el, renderedChildrenOf(el)).replace(/\s+/g, ' ').trim();
  });

  const textNodesOf = (el: Element, nodes: readonly Node[]): string => {
    let out = '';
    for (const child of nodes) {
      if (foldsChild(el, child)) continue;
      if (child.nodeType === 3) out += child.nodeValue ?? '';
      if (isA(child, HTMLSlotElement) && child.assignedNodes().length > 0 && flowsInLine(child)) out += textNodesOf(child, child.assignedNodes());
    }
    return out;
  };

  const LINE_BREAKING_TAGS = [...SKIP_TAGS, ...OPAQUE_TAGS, 'iframe', 'img', 'input', 'select', 'textarea', 'br'];

  const flowsInLine = memoized((el: Element): boolean => {
    if (LINE_BREAKING_TAGS.indexOf(tagOf(el).toLowerCase()) !== -1 || isEditingHost(el)) return false;
    const style = styleOf(el);
    if (style === undefined || hidesSubtree(el, style)) return false;
    if (isA(el, HTMLSlotElement) ? style.visibility !== 'visible' : isHidden(el)) return false;
    return isInlineLevel(style);
  });

  const isInlineLevel = (style: CSSStyleDeclaration): boolean =>
    style.display.startsWith('inline') || style.display.startsWith('ruby') || style.display === 'contents';

  const renderedChildrenOf = (el: Element): Node[] => {
    const shadow = shadowRootOf(el);
    if (shadow !== null) return Array.from(childNodesOf(shadow));
    if (isA(el, HTMLSlotElement)) {
      const assigned = el.assignedNodes();
      if (assigned.length > 0) return assigned;
    }
    return Array.from(childNodesOf(el));
  };

  const lineRunOf = (el: Element): string => {
    let out = '';
    for (const child of renderedChildrenOf(el)) {
      if (foldsChild(el, child)) continue;
      if (child.nodeType === 3) out += maskedTextOf(child as Text, el, out);
      if (child.nodeType !== 1) continue;
      const inner = child as Element;
      if (flowsInLine(inner)) {
        out += lineRunOf(inner);
        continue;
      }
      const style = styleOf(inner);
      if (style === undefined || hidesSubtree(inner, style)) continue;
      const breaking = LINE_BREAKING_TAGS.indexOf(tagOf(inner).toLowerCase()) !== -1;
      if (breaking || !isInlineLevel(style) || !isHidden(inner)) out += ' ';
    }
    return out;
  };

  const lineTextOf = memoized((el: Element): string =>
    ownsLine(el) ? lineRunOf(el).replace(/\s+/g, ' ').trim() : '');

  const ownsLine = (el: Element): boolean => directTextOf(el) !== '' || (isReadInLine(el) && offersAction(el));

  const hasMainOnclick = (globalThis as Record<symbol, ((el: Element) => boolean) | undefined>)[
    Symbol.for('e2e.hasOnclick')
  ];

  const offersAction = memoized((el: Element): boolean => {
    const tabindex = getAttr(el, 'tabindex');
    if (tabindex !== null && /^\s*[-+]?\d/.test(tabindex)) return true;
    if (tagOf(el).toLowerCase() === 'a' || hasAttribute.call(el, 'onclick')) return true;
    return isA(el, HTMLElement) && (el.onclick !== null || hasMainOnclick?.(el) === true);
  });

  const isReadInLine = memoized((el: Element): boolean => {
    const parent = flatParentOf(el);
    if (parent === null || !flowsInLine(el)) return false;
    if (!ownsLine(parent)) return isReadInLine(parent);
    const fits = projection.textLimit === null || lineTextOf(parent).length <= projection.textLimit;
    return fits && !isHidden(parent);
  });

  const prohibitsName = (role: string): boolean =>
    role === 'definition'
    || role === 'mark'
    || role === 'term'
    || role === 'time'
    || NAME_PROHIBITED_ROLES.indexOf(role) !== -1;

  const nameAs = (el: Element, role: string | null, accnameOnly = false): string | null => {
    if (accnameOnly && role !== null && prohibitsName(role)) return null;
    const referenced = referencedNamesOf(el, nameWalk([], true));
    if (referenced !== null) return referenced.join(' ');
    const ariaLabel = getAttr(el, 'aria-label');
    if (ariaLabel !== null && ariaLabel.trim() !== '') return ariaLabel.trim();
    const accnameInput = accnameOnly || projection.accnameInputs;
    if (isButtonInput(el)) {
      if (valueOf(el).trim() !== '') return valueOf(el).trim();
      if (el.type === 'submit') return 'Submit';
      if (el.type === 'reset') return 'Reset';
      const btnTitle = getAttr(el, 'title');
      return btnTitle !== null && btnTitle.trim() !== '' ? btnTitle.trim() : null;
    }
    const labels = associatedLabels(el);
    const accnameOf = (target: Element): string =>
      contentNameOf(target, styleOf(target), {
        inReference: false,
        hiddenAllowed: isReferenceHidden(target),
        visited: new Set([el]),
        accessible: true,
        fromContent: false,
      })
        .replace(/\s+/g, ' ')
        .trim();
    const readsAccname = (target: Element): boolean =>
      accnameOnly || hasOwnName(target) || (projection.hiddenLabels && isReferenceHidden(target));
    if (labels.length > 0) {
      const joined = labels
        .filter((label) => !labels.some((outer) => outer !== label && outer.contains(label)))
        .map((label) => (readsAccname(label) ? accnameOf(label) : nameTextOf(label, true, el)))
        .filter((text) => text !== '')
        .join(' ')
        .trim();
      if (joined !== '') return joined;
    }
    if (accnameInput && isA(el, HTMLInputElement) && el.type === 'file') return 'Choose File';
    const alternative = altOf(el) ?? (isPresentational(el) ? null : svgTitleOf(el)) ?? optionLabelOf(el);
    if (alternative !== null) return alternative;
    const caption = localOf(el) === 'table' || labelledByTargetsOf(el) === null ? namingChildOf(el) : undefined;
    if (caption !== undefined) {
      const captionText = readsAccname(caption) ? accnameOf(caption) : nameTextOf(caption, true);
      if (captionText !== '' || (tagOf(el).toLowerCase() === 'table' && !isReferenceHidden(caption))) return captionText;
    } else if (tagOf(el).toLowerCase() === 'table') {
      const summary = getAttr(el, 'summary');
      if (summary !== null && summary !== '') return summary.trim();
    }
    const contentRoles = accnameOnly || !projection.contentNames ? ACCNAME_CONTENT_ROLES : NAME_FROM_CONTENT_ROLES;
    const fromContent = role === null ? localOf(el) === 'summary' && isHtml(el) : ACCNAME_CONTENT_ROLES.has(role);
    if (fromContent || (role !== null && contentRoles.has(role))) {
      const text = nameTextOf(el, true, el, fromContent);
      if (text !== '') return text;
    }
    const title = getAttr(el, 'title');
    if (title !== null && title.trim() !== '') return title.trim();
    if (isA(el, HTMLInputElement) && el.type === 'image') return 'Submit';
    if (isPlaceholderNamed(el, role)) {
      const strict = accnameOnly || !projection.placeholderNames;
      const placeholder = strict && !isNativeTextControl(el) ? null : getAttr(el, 'placeholder');
      if (placeholder !== null && placeholder.trim() !== '') return placeholder.trim();
      const ariaPlaceholder = getAttr(el, 'aria-placeholder');
      if (!strict && ariaPlaceholder !== null && ariaPlaceholder.trim() !== '') return ariaPlaceholder.trim();
      if (!strict && isEditingHost(el)) return editorPlaceholderOf(el);
    }
    return null;
  };

  const accessibleName = memoized((el: Element): string | null => nameAs(el, implicitRole(el)));

  const isNativeTextControl = (el: Element): boolean => isA(el, HTMLInputElement) || isA(el, HTMLTextAreaElement);

  const isPlaceholderNamed = (el: Element, role: string | null): boolean => {
    if (isA(el, HTMLTextAreaElement)) return true;
    if (isA(el, HTMLInputElement)) return PLACEHOLDER_NAMED_INPUT_TYPES.indexOf(el.type) !== -1;
    return role === 'textbox' || role === 'searchbox';
  };

  const editorPlaceholderOf = (host: Element): string | null => {
    const own = getAttr(host, 'data-placeholder');
    if (own !== null && own.trim() !== '') return own.trim();
    for (const block of Array.from(host.querySelectorAll('[data-placeholder]'))) {
      if (textContentOf(block).trim() !== '') continue;
      const placeholder = getAttr(block, 'data-placeholder');
      if (placeholder !== null && placeholder.trim() !== '') return placeholder.trim();
    }
    return null;
  };

  const closedShadowRoots = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[
    Symbol.for('e2e.closedShadowRoots')
  ];
  const shadowRootOf = (el: Element): ShadowRoot | null =>
    openShadowOf(el) ?? closedShadowRoots?.get(el) ?? null;

  const focusChainOf = (doc: Document): Element[] => {
    const chain: Element[] = [];
    for (let active = doc.activeElement; active !== null; active = shadowRootOf(active)?.activeElement ?? null) chain.push(active);
    return chain;
  };
  const focusDocument = ownerDocOf(element);
  const focusChain = focusChainOf(focusDocument);
  const focusedElement = focusChain.at(-1) ?? null;
  const documentHasFocus = focusDocument.hasFocus();

  const selectedTextOf = (el: Element): string | null => {
    if (isA(el, HTMLInputElement) || isA(el, HTMLTextAreaElement)) {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      if (start === null || end === null || start === end) return null;
      return valueOf(el).slice(Math.min(start, end), Math.max(start, end));
    }
    if (!isEditingHost(el)) return null;
    const selection = ownerDocOf(el).getSelection();
    if (selection === null || selection.rangeCount === 0) return null;
    const roots: ShadowRoot[] = [];
    for (let root = rootNodeOf(el); isA(root, ShadowRoot); root = rootNodeOf(root.host)) roots.push(root);
    if (roots.length === 0) {
      if (selection.isCollapsed || !el.contains(selection.getRangeAt(0).commonAncestorContainer)) return null;
    } else {
      let range: StaticRange | undefined;
      try {
        range = selection.getComposedRanges({ shadowRoots: roots })[0];
      } catch {
        return null;
      }
      if (range === undefined || !el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;
    }
    const text = selection.toString();
    return text === '' ? null : text;
  };

  const isVisibleText = (node: Text): boolean => {
    const range = ownerDocOf(node).createRange();
    range.selectNode(node);
    const rect = range.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const firstSummaryOf = memoized((details: Element): Element | null => {
    for (let child = firstElChild(details); child !== null; child = nextElSibling(child)) {
      if (localOf(child) === 'summary' && isHtml(child)) return child;
    }
    return null;
  });

  const foldsBody = memoized((details: Element): boolean => {
    const style = ownerDocOf(details).defaultView?.getComputedStyle(details, '::details-content');
    const skip = style?.getPropertyValue('content-visibility') ?? '';
    return skip === '' ? !details.hasAttribute('open') : skipsContents(details, style);
  });

  const foldsChild = (parent: Element, child: Node): boolean =>
    localOf(parent) === 'details' && isHtml(parent) && foldsBody(parent) && firstSummaryOf(parent) !== child;

  const isInClosedDetails = memoizedUp((el) => flatParentOf(el), (el: Element): boolean => {
    const parent = flatParentOf(el);
    if (parent === null) return false;
    return foldsChild(parent, el) || isInClosedDetails(parent);
  });

  const isFoldedAway = (el: Element): boolean => {
    const parent = flatParentOf(el);
    return parent !== null && (skipsContents(parent, styleOf(parent)) || foldsChild(parent, el));
  };

  const isSkippedContent = memoizedUp((el) => flatParentOf(el), (el: Element): boolean => {
    const parent = flatParentOf(el);
    if (parent === null) return false;
    return skipsContents(parent, styleOf(parent)) || isSkippedContent(parent);
  });

  const isHidden = memoized((el: Element): boolean => {
    const style = styleOf(el);
    if (style === undefined) return true;
    if (isSkippedContent(el) || isInClosedDetails(el)) return true;
    if (style.display === 'contents') return !showsAny(isA(el, HTMLSlotElement) ? Array.from(childNodesOf(el)) : renderedChildrenOf(el), style);
    if (style.display === 'none' || style.visibility !== 'visible') return true;
    if (isA(el, HTMLOptionElement) && !checksVisible(el)) return true;
    const rect = rectOf(el);
    return !(rect.width > 0 && rect.height > 0);
  });

  const showsAny = (nodes: readonly Node[], style: CSSStyleDeclaration): boolean => {
    for (const child of nodes) {
      if (isA(child, Element)) {
        const slotStyle = isA(child, HTMLSlotElement) ? styleOf(child) : undefined;
        if (slotStyle?.display === 'contents' ? showsAny(renderedChildrenOf(child), slotStyle) : !isHidden(child)) return true;
      } else if (child.nodeType === 3 && style.visibility === 'visible' && isVisibleText(child as Text)) {
        return true;
      }
    }
    return false;
  };

  const isUnreadTag = (el: Element, tag: string): boolean => {
    if (SKIP_TAGS.indexOf(tag) === -1) return false;
    if (tag !== 'object') return true;
    const style = styleOf(el);
    if (style === undefined) return true;
    const children = Array.from(childNodesOf(el));
    return !children.some((child) => isA(child, Element) && rawCheckVisibility?.call(child) === true) && !showsAny(children, style);
  };

  const isHiddenForAria = memoized((el: Element): boolean => {
    const tag = localOf(el);
    if (tag === 'style' || tag === 'script' || tag === 'noscript' || tag === 'template') return true;
    const style = styleOf(el);
    if (style === undefined) return true;
    const isSlot = tag === 'slot';
    if (style.display === 'contents' && !isSlot) {
      for (let child = firstChildOf(el); child !== null; child = nextSiblingOf(child)) {
        if (isA(child, Element) && !isHiddenForAria(child)) return false;
        if (child.nodeType === 3 && isVisibleText(child as Text)) return false;
      }
      return true;
    }
    if (isOutOfAriaTree(el)) return true;
    if (isSlot || (tag === 'option' && elClosest(el, 'select') !== null)) return false;
    if (style.visibility !== 'visible') return true;
    return rawCheckVisibility !== undefined ? !rawCheckVisibility.call(el) : isSkippedContent(el) || isInClosedDetails(el);
  });

  const isOutOfAriaTree = memoizedUp((el) => parentOrHostOf(el), (el: Element): boolean => {
    const parent = parentElOf(el);
    if (parent !== null && shadowRootOf(parent) !== null && slotOf(el) === null) return true;
    const style = styleOf(el);
    if (style === undefined || style.display === 'none' || (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true') return true;
    const above = parentOrHostOf(el);
    return above !== null && isOutOfAriaTree(above);
  });

  const isDrawnByLabel = (el: Element, style: CSSStyleDeclaration | undefined): boolean => {
    if (!isA(el, HTMLInputElement) || (el.type !== 'checkbox' && el.type !== 'radio')) return false;
    if (style?.visibility !== 'visible' || isSkippedContent(el)) return false;
    const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
    return associatedLabels(el).some(
      (label) =>
        styleOf(label)?.display !== 'contents' &&
        !isHidden(label) &&
        !elMatches(label, INTERACTIVE) &&
        !Array.from(label.querySelectorAll(INTERACTIVE)).some((inner) => inner !== el),
    );
  };

  const hidesSubtree = (el: Element, style: CSSStyleDeclaration | undefined): boolean =>
    isInert(el, style) || hidesSubtreeOfModal(el, style);

  const hidesSubtreeOfModal = (el: Element, style: CSSStyleDeclaration | undefined): boolean =>
    (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true' ||
    style === undefined ||
    style.display === 'none' ||
    isInClosedDetails(el);

  const isInert = (el: Element, style: CSSStyleDeclaration | undefined): boolean =>
    hasAttribute.call(el, 'inert') || style?.getPropertyValue('interactivity') === 'inert';

  const modalOrder = (globalThis as Record<symbol, WeakMap<Element, number> | undefined>)[
    Symbol.for('e2e.modalDialogOrder')
  ];

  const isOpenModalDialog = (el: Element): boolean => {
    if (localOf(el) !== 'dialog') return false;
    try {
      return elMatches(el, 'dialog:modal');
    } catch {
      return false;
    }
  };

  const openModalDialogsIn = (root: Document | ShadowRoot, found: Element[] = []): Element[] => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (isOpenModalDialog(el)) found.push(el);
      const shadow = shadowRootOf(el);
      if (shadow !== null) openModalDialogsIn(shadow, found);
    }
    return found;
  };

  const isHtml = (node: Element): node is HTMLElement => namespaceOf(node) === 'http://www.w3.org/1999/xhtml';

  const closedSlots = new Map<ShadowRoot, Map<string | Element, Element>>();

  const slotOf = (el: Element): Element | null => {
    if (assignedSlotOf(el) !== null) return assignedSlotOf(el);
    const host = parentElOf(el);
    const shadow = host === null ? undefined : closedShadowRoots?.get(host);
    if (shadow === undefined) return null;
    const manual = shadow.slotAssignment === 'manual';
    let slots = closedSlots.get(shadow);
    if (slots === undefined) {
      slots = new Map();
      for (const slot of Array.from(shadow.querySelectorAll('slot'))) {
        if (!isHtml(slot)) continue;
        if (manual) {
          for (const assigned of slot.assignedElements()) slots.set(assigned, slot);
          continue;
        }
        const name = slot.getAttributeNS(null, 'name') ?? '';
        if (!slots.has(name)) slots.set(name, slot);
      }
      closedSlots.set(shadow, slots);
    }
    return slots.get(manual ? el : (el.getAttributeNS(null, 'slot') ?? '')) ?? null;
  };

  const flatParentOf = memoized((el: Element): Element | null => slotOf(el) ?? parentOrHostOf(el));

  const INLINE_BOX_DISPLAYS = new Set(['inline', 'ruby', 'ruby-text']);

  const TRANSFORMABLE_INLINE_TAGS = new Set(['img', 'svg', 'video', 'canvas', 'iframe', 'input', 'select', 'textarea', 'button', 'object', 'embed', 'audio']);

  const rotateFunctionOf = (turn: readonly string[]): string => {
    if (turn.length === 1) return `rotate(${turn[0]})`;
    if (turn.length === 2) return `rotate${turn[0]!.toUpperCase()}(${turn[1]})`;
    return `rotate3d(${turn.join(',')})`;
  };

  const isTopLayer = (el: Element): boolean => {
    try {
      if (elMatches(el, ':modal')) return true;
    } catch {
    }
    try {
      if (elMatches(el, ':popover-open')) return true;
    } catch {
    }
    return false;
  };

  const transformMatrixOf = memoizedUp((el) => (isTopLayer(el) ? null : flatParentOf(el)), (el: Element): readonly [number, number, number, number] | null => {
    const parent = isTopLayer(el) ? null : flatParentOf(el);
    const isSvg = namespaceOf(el) === 'http://www.w3.org/2000/svg';
    const isOuterSvg = localOf(el) === 'svg' && (parent === null || namespaceOf(parent) !== 'http://www.w3.org/2000/svg' || localOf(parent) === 'foreignObject');
    if (isSvg && !isOuterSvg) {
      const ctm = rawGetScreenCTM !== undefined && isA(el, SVGGraphicsElement) ? rawGetScreenCTM.call(el) : null;
      if (ctm !== null && [ctm.a, ctm.b, ctm.c, ctm.d].every(Number.isFinite)) {
        const screenCTMOmitsZoom = globalThis.CSS.supports('-moz-appearance', 'none');
        const z = screenCTMOmitsZoom ? 1 : cssZoomOf(el);
        return [ctm.a / z, ctm.b / z, ctm.c / z, ctm.d / z];
      }
    }
    const inherited = parent === null ? ([1, 0, 0, 1] as const) : transformMatrixOf(parent);
    if (inherited === null) return null;
    const parentStyle = parent === null ? undefined : styleOf(parent);
    if (parentStyle !== undefined && (parentStyle.transformStyle === 'preserve-3d' || parentStyle.perspective !== 'none')) return null;
    let [a, b, c, d] = inherited;
    const atStyle = styleOf(el);
    if (atStyle === undefined) return [a, b, c, d];
    if (atStyle.display === 'contents' || (!isSvg && INLINE_BOX_DISPLAYS.has(atStyle.display) && !TRANSFORMABLE_INLINE_TAGS.has(localOf(el)))) return [a, b, c, d];
    if (typeof DOMMatrix === 'function') {
      const parts: string[] = [];
      const cssRotate = atStyle.getPropertyValue('rotate').trim();
      if (cssRotate !== '' && cssRotate !== 'none') {
        parts.push(rotateFunctionOf(cssRotate.split(/\s+/)));
      }
      const cssScale = atStyle.getPropertyValue('scale').trim();
      if (cssScale !== '' && cssScale !== 'none') {
        const [sx, sy = sx, sz = '1'] = cssScale.split(/\s+/);
        parts.push(`scale3d(${sx},${sy},${sz})`);
      }
      const transform = atStyle.transform;
      if (transform !== '' && transform !== 'none') parts.push(transform);
      if (parts.length > 0) {
        try {
          const m = new DOMMatrix(parts.join(' '));
          if (m.m14 !== 0 || m.m24 !== 0) return null;
          const originZ = Number.parseFloat(atStyle.transformOrigin.split(/\s+/)[2] ?? '') || 0;
          const w = m.m44 - m.m34 * originZ;
          if (!(w > 0)) return null;
          const ma = m.m11 / w;
          const mb = m.m12 / w;
          const mc = m.m21 / w;
          const md = m.m22 / w;
          if (Number.isFinite(ma) && Number.isFinite(mb) && Number.isFinite(mc) && Number.isFinite(md)) {
            const na = a * ma + c * mb;
            const nb = b * ma + d * mb;
            const nc = a * mc + c * md;
            const nd = b * mc + d * md;
            a = na;
            b = nb;
            c = nc;
            d = nd;
          }
        } catch {
        }
      }
    }
    return [a, b, c, d];
  });

  const isInFlatTree = (el: Element, container: Element): boolean => {
    for (let current: Element | null = el; current !== null; current = flatParentOf(current)) {
      if (current === container) return true;
    }
    return false;
  };

  const modalAncestorsAt = (doc: Document, open: ReadonlySet<Element>, x: number, y: number): { readonly hit: Element; readonly ancestors: readonly Element[] } | undefined => {
    if (typeof doc.elementFromPoint !== 'function') return undefined;
    let hit = doc.elementFromPoint(x, y);
    const visited = new Set<Element>();
    while (hit !== null && !visited.has(hit)) {
      visited.add(hit);
      const shadow = shadowRootOf(hit);
      if (shadow === null || typeof shadow.elementFromPoint !== 'function') break;
      const inner = shadow.elementFromPoint(x, y);
      if (inner === null || inner === hit) break;
      hit = inner;
    }
    if (hit === null) return undefined;
    const ancestors: Element[] = [];
    for (let current: Element | null = hit; current !== null; current = flatParentOf(current)) {
      if (open.has(current)) ancestors.push(current);
    }
    return ancestors.length > 0 ? { hit, ancestors } : undefined;
  };

  const hitTopModalIn = (doc: Document, open: ReadonlySet<Element>, dialogs: readonly Element[]): { readonly definite?: Element; readonly nested?: Element } => {
    const win = doc.defaultView;
    const vw = win?.innerWidth ?? 0;
    const vh = win?.innerHeight ?? 0;
    let nestedCandidate: Element | undefined;
    let nestedConsistent = true;
    const probeAt = (x: number, y: number): Element | undefined => {
      const res = modalAncestorsAt(doc, open, x, y);
      if (res === undefined) return undefined;
      if (res.ancestors.length === 1) return res.ancestors[0];
      const innermost = res.ancestors[0]!;
      if (res.hit === innermost && typeof innermost.getBoundingClientRect === 'function') {
        const rect = rawGetBoundingClientRect.call(innermost);
        if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return innermost;
      }
      if (nestedCandidate === undefined) nestedCandidate = innermost;
      else if (nestedCandidate !== innermost) nestedConsistent = false;
      return undefined;
    };
    const fromViewport = probeAt(0, 0) ?? (vw > 0 && vh > 0 ? probeAt(Math.floor(vw / 2), Math.floor(vh / 2)) : undefined);
    if (fromViewport !== undefined) return { definite: fromViewport };
    for (const dialog of dialogs) {
      if (typeof dialog.getBoundingClientRect !== 'function') continue;
      const rect = rawGetBoundingClientRect.call(dialog);
      const left = Math.max(0, rect.left);
      const topEdge = Math.max(0, rect.top);
      const right = Math.min(vw, rect.right);
      const bottom = Math.min(vh, rect.bottom);
      if (right <= left || bottom <= topEdge) continue;
      const hit = probeAt(Math.floor((left + right) / 2), Math.floor((topEdge + bottom) / 2)) ?? probeAt(Math.floor(left + 1), Math.floor(topEdge + 1));
      if (hit !== undefined) return { definite: hit };
    }
    return nestedConsistent && nestedCandidate !== undefined ? { nested: nestedCandidate } : {};
  };

  const topModalOf = (doc: Document, dialogs: readonly Element[]): Element | undefined => {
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
    const focusedModals: Element[] = [];
    for (let current = focusedElement; current !== null; current = flatParentOf(current)) {
      if (open.has(current)) focusedModals.push(current);
    }
    if (focusedModals.length === 1) return focusedModals[0];
    return hit.nested;
  };

  interface ModalScope {
    readonly placeOf: (el: Element) => 'inside' | 'ancestor' | 'outside';
  }

  const modalScopeOf = (doc: Document): ModalScope | undefined => {
    const dialog = topModalOf(doc, openModalDialogsIn(doc));
    if (dialog === undefined) return undefined;
    const ancestors = new Set<Element>();
    for (let up = parentOrHostOf(dialog); up !== null; up = parentOrHostOf(up)) ancestors.add(up);
    for (let up = flatParentOf(dialog); up !== null; up = flatParentOf(up)) ancestors.add(up);
    return {
      placeOf(el) {
        if (ancestors.has(el)) return 'ancestor';
        return isInFlatTree(el, dialog) ? 'inside' : 'outside';
      },
    };
  };

  const isOfferedOption = (option: HTMLOptionElement): boolean => {
    if (isSkippedContent(option)) return false;
    for (let current: Element | null = option; current !== null && tagOf(current).toLowerCase() !== 'select'; current = parentOrHostOf(current)) {
      if (hidesSubtree(current, styleOf(current))) return false;
    }
    return true;
  };

  const MIN_BOX_SIDE = 12;

  const hasPaint = (style: CSSStyleDeclaration): boolean => {
    if (style.backgroundImage !== 'none' && style.backgroundImage !== '') return true;
    const background = style.backgroundColor;
    if (background !== '' && background !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(background)) {
      return true;
    }
    if (parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== 'none') return true;
    const sides = ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'];
    const styles = ['borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle'];
    for (let index = 0; index < sides.length; index += 1) {
      const width = parseFloat(style[sides[index]! as 'borderTopWidth']);
      const kind = style[styles[index]! as 'borderTopStyle'];
      if (width > 0 && kind !== 'none' && kind !== 'hidden') return true;
    }
    return false;
  };

  const ownedTargetsOf = (owner: Element): Element[] => {
    const owned: Element[] = [];
    for (const id of (getAttr(owner, 'aria-owns') ?? '').trim().split(/\s+/)) {
      const target = id === '' ? null : referencedElementOf(owner, id);
      if (target !== null && owned.indexOf(target) === -1 && !isInFlatTree(element, target)) owned.push(target);
    }
    return owned;
  };

  const isDrawnByLabelOrOwned = (el: Element, style: CSSStyleDeclaration | undefined): boolean =>
    isDrawnByLabel(el, style) || (style?.visibility === 'visible' && ownedTargetsOf(el).some((target) => !isHidden(target)));

  const isInsideButtonOrLink = (el: Element): boolean => {
    for (let at = flatParentOf(el); at !== null; at = flatParentOf(at)) {
      const role = implicitRole(at);
      if ((role === 'button' || role === 'link') && (!isHidden(at) || isDrawnByLabelOrOwned(at, styleOf(at)))) return true;
    }
    return false;
  };

  const hasGeneratedContent = (el: Element): boolean => {
    const view = ownerDocOf(el).defaultView;
    if (view === null || isInsideButtonOrLink(el)) return false;
    return (['::before', '::after'] as const).some((pseudo) => {
      const style = view.getComputedStyle(el, pseudo);
      return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0' && !/^(none|normal|"\s*")$/.test(style.content);
    });
  };

  const isVisibleEmptyBox = memoized((el: Element): boolean => {
    const style = styleOf(el);
    if (style === undefined) return false;
    if (el.children.length > 0) return false;
    const explicit = (getAttr(el, 'role') ?? '').trim();
    if (explicit !== '') return false;
    if (directTextOf(el) !== '') return false;
    const rect = rectOf(el);
    if (rect.width < MIN_BOX_SIDE || rect.height < MIN_BOX_SIDE) return false;
    return hasPaint(style) || hasGeneratedContent(el);
  });

  const originAndPath = (value: string, base: string): string => {
    const elided = (query: boolean, fragment: boolean): string => `${query ? '?…' : ''}${fragment ? '#…' : ''}`;
    try {
      const url = new URL(value, base);
      const rest = `${url.pathname}${elided(url.search !== '', url.hash !== '')}`;
      if (url.protocol === 'blob:') {
        const inner = URL.canParse(url.pathname) ? new URL(url.pathname) : null;
        return inner === null || inner.origin === 'null' ? 'blob:…' : `blob:${inner.origin}${inner.pathname}${elided(url.search !== '', url.hash !== '')}`;
      }
      if (url.origin !== 'null') return `${url.origin}${rest}`;
      if (url.protocol === 'mailto:' || url.protocol === 'tel:') return `${url.protocol}${rest}`;
      return `${url.protocol}…`;
    } catch {
      const [beforeFragment = '', ...fragment] = value.split('#');
      const [path = '', ...query] = beforeFragment.split('?');
      return `${path}${elided(query.join('?') !== '', fragment.join('#') !== '')}`;
    }
  };

  const elementChildren = Object.getOwnPropertyDescriptor(Element.prototype, 'children')?.get;
  const childrenOf = (parent: Element | ShadowRoot): Element[] =>
    Array.from(isA(parent, Element) && elementChildren !== undefined ? (elementChildren.call(parent) as HTMLCollection) : parent.children);

  const NAMING_ATTRIBUTES = [options.testIdAttribute, 'name'];

  const namedSelectorOf = (el: Element): string | null => {
    for (const attribute of NAMING_ATTRIBUTES) {
      const value = getAttr(el, attribute);
      if (value === null || value === '') continue;
      const selector = `[${attribute}="${value.replace(/["\\]/g, '\\$&')}"]`;
      let unique: boolean;
      try {
        unique = ownerDocOf(el).querySelectorAll(selector).length === 1;
      } catch {
        continue;
      }
      if (unique) return selector;
    }
    return null;
  };

  const pathTo = (el: Element): { selector: string; anchored: boolean } => {
    const named = namedSelectorOf(el);
    if (named !== null) return { selector: named, anchored: true };
    const parts: string[] = [];
    let current: Element | null = el;
    while (current !== null && tagOf(current).toLowerCase() !== 'html') {
      const parent: Element | null = parentElOf(current);
      if (parent === null) break;
      const index = childrenOf(parent).indexOf(current) + 1;
      parts.unshift(`${tagOf(current).toLowerCase()}:nth-child(${index})`);
      const anchor = namedSelectorOf(parent);
      if (anchor !== null) return { selector: `${anchor} > ${parts.join(' > ')}`, anchored: true };
      current = parent;
    }
    return { selector: parts.join(' > '), anchored: false };
  };

  const frameSelectorOf = (el: Element): string => {
    if (options.registry === undefined) return pathTo(el).selector;
    const segments: string[] = [];
    let at = el;
    for (let root = rootNodeOf(at); isA(root, ShadowRoot); root = rootNodeOf(at)) {
      const steps: string[] = [];
      for (let current: Element | null = at; current !== null; current = parentElOf(current)) {
        const parent = parentElOf(current);
        const siblings = parent === null ? childrenOf(root) : childrenOf(parent);
        steps.unshift(`${tagOf(current).toLowerCase()}:nth-child(${siblings.indexOf(current) + 1})`);
      }
      segments.unshift(steps.join(' > '));
      at = root.host;
    }
    segments.unshift(pathTo(at).selector);
    return segments.join(' >>> ');
  };

  const roleOf = (el: Element, tag: string): string | null => {
    const implicit = implicitRole(el);
    if (implicit !== null) return implicit;
    if (tag === 'iframe') return 'iframe';
    return isVisibleEmptyBox(el) ? 'box' : null;
  };

  const ARIA_DISABLED_ROLES = [
    'application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem', 'scrollbar',
    'separator', 'tab', 'checkbox', 'columnheader', 'combobox', 'grid', 'listbox', 'menu', 'menubar',
    'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'row', 'rowheader', 'searchbox',
    'select', 'slider', 'spinbutton', 'switch', 'tablist', 'textbox', 'toolbar', 'tree', 'treegrid', 'treeitem',
  ];

  const parentOrHostOf = (el: Element): Element | null => {
    if (parentElOf(el) !== null) return parentElOf(el);
    const root = rootNodeOf(el);
    return isA(root, ShadowRoot) ? root.host : null;
  };

  const ariaDisabledInChain = memoizedUp((el) => parentOrHostOf(el), (el: Element): boolean => {
    const attribute = (getAttr(el, 'aria-disabled') ?? '').toLowerCase();
    if (attribute === 'true') return true;
    if (attribute === 'false') return false;
    const parent = parentOrHostOf(el);
    return parent === null ? false : ariaDisabledInChain(parent);
  });

  const isNativelyDisabled = (el: Element): boolean => {
    const tag = tagOf(el).toLowerCase();
    if (tag === 'fieldset') return false;
    if (tag !== 'option' && tag !== 'optgroup') return elMatches(el, ':disabled');
    return elMatches(el, '[disabled], optgroup[disabled] option, fieldset[disabled] > :not(legend:first-of-type), fieldset[disabled] > :not(legend:first-of-type) *');
  };

  const isDisabled = (el: Element): boolean => {
    if (isNativelyDisabled(el)) return true;
    const role = ariaRoleOf(el);
    return role !== null && ARIA_DISABLED_ROLES.indexOf(role) !== -1 && ariaDisabledInChain(el);
  };

  const ARIA_READONLY_ROLES = [
    'checkbox', 'combobox', 'grid', 'gridcell', 'listbox', 'radiogroup', 'slider', 'spinbutton', 'textbox',
    'columnheader', 'rowheader', 'searchbox', 'switch', 'treegrid',
  ];

  const readOnlyOf = (el: Element, tag: string, role: string | null): boolean | null => {
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return hasAttribute.call(el, 'readonly');
    const ariaRole = isEditingHost(el) ? ariaRoleOf(el) : role;
    if (ariaRole !== null && ARIA_READONLY_ROLES.indexOf(ariaRole) !== -1) {
      return (getAttr(el, 'aria-readonly') ?? '').toLowerCase() === 'true';
    }
    if (isEditable(el)) return false;
    return null;
  };

  const emptyOf = (el: Element, secure: boolean): boolean | null => {
    if (secure) return null;
    if (isHtml(el) && (localOf(el) === 'input' || localOf(el) === 'textarea')) {
      return valueOf(el as HTMLInputElement | HTMLTextAreaElement) === '';
    }
    return textContentOf(el).trim() === '';
  };

  const levelOf = (el: Element, tag: string, role: string | null): number | null => {
    if (role !== 'heading' && role !== 'listitem' && role !== 'row' && role !== 'treeitem') return null;
    if (role === 'heading' && /^h[1-6]$/.test(tag)) return Number(tag.slice(1));
    const ariaLevel = Number.parseInt(getAttr(el, 'aria-level') ?? '', 10);
    return Number.isInteger(ariaLevel) && ariaLevel > 0 ? ariaLevel : null;
  };

  const purposeOf = (autocomplete: string, secure: boolean): RawNodeData['inputPurpose'] => {
    if (secure || autocomplete === 'current-password' || autocomplete === 'new-password') return 'password';
    if (autocomplete === 'username' || autocomplete === 'one-time-code') return autocomplete;
    return 'none';
  };

  const formulaTextOf = (el: Element): string => foreignTextOf(el, false, '').replace(/\s+/g, ' ').trim();

  const projectedText = (el: Element, style: CSSStyleDeclaration | undefined): string => {
    if (projection.lineText) return tagOf(el).toLowerCase() === 'math' ? formulaTextOf(el) : lineTextOf(el);
    if (isButtonInput(el)) return valueOf(el);
    if (style?.visibility === 'visible') return shadowTextOf(el);
    if (style === undefined || !isHtml(el)) return paintableTextOf(el);
    const shown = shadowTextOf(el);
    return shown.trim() === '' && !isUnrendered(el) ? paintableTextOf(el) : shown;
  };

  const originOf = (el: Element, style: CSSStyleDeclaration | undefined, rect: { readonly x: number; readonly y: number }): { x: number; y: number } | null => {
    const zoom = cssZoomOf(el);
    const rawBorderLeft = Number.parseFloat(style?.borderLeftWidth ?? '') || 0;
    const rawBorderTop = Number.parseFloat(style?.borderTopWidth ?? '') || 0;
    const rawBorderRight = Number.parseFloat(style?.borderRightWidth ?? '') || 0;
    const rawBorderBottom = Number.parseFloat(style?.borderBottomWidth ?? '') || 0;
    if (rawBorderLeft + rawBorderTop + rawBorderRight + rawBorderBottom === 0) return null;
    const [ma, mb, mc, md] = transformMatrixOf(el) ?? [1, 0, 0, 1];
    const borderLeft = ((ma < 0 ? rawBorderRight : rawBorderLeft) * Math.abs(ma) + (mc < 0 ? rawBorderBottom : rawBorderTop) * Math.abs(mc)) * zoom;
    const borderTop = ((mb < 0 ? rawBorderRight : rawBorderLeft) * Math.abs(mb) + (md < 0 ? rawBorderBottom : rawBorderTop) * Math.abs(md)) * zoom;
    return borderLeft === 0 && borderTop === 0 ? null : { x: rect.x + borderLeft, y: rect.y + borderTop };
  };

  const controlStateOf = (el: Element): { value: string | null; checked: boolean | null; selected: boolean | null } => {
    const tag = tagOf(el).toLowerCase();
    let value: string | null = null;
    let checked: boolean | null = null;
    let selectedState: boolean | null = null;
    const control = isHtml(el) ? tag : '';
    if (control === 'input') {
      const input = el as HTMLInputElement;
      const checkable = input.type === 'checkbox' || input.type === 'radio';
      if (checkable) checked = checkedOf(input);
      if (!checkable || projection.checkableValue) value = valueOf(input);
    } else if (control === 'textarea' || control === 'select') {
      value = valueOf(el as HTMLTextAreaElement | HTMLSelectElement);
    } else if (control === 'option') {
      selectedState = selectedOf(el as HTMLOptionElement);
      if (projection.optionValue) value = valueOf(el as HTMLOptionElement);
    } else if (isEditingHost(el)) {
      const rendered = textOf(el).replace(/﻿/g, '');
      const text = textContentOf(el).replace(/﻿/g, '');
      value = text.trim() === '' && (rendered === '' || rendered === '\n') ? '' : rendered;
      if (projection.textLimit !== null) value = value.slice(0, projection.textLimit);
    } else if (projection.widgetValue) {
      value = widgetValueOf(el);
    }
    if (checked === null) checked = ariaBoolean(el, 'aria-checked');
    if (selectedState === null) selectedState = ariaBoolean(el, 'aria-selected');
    return { value, checked, selected: selectedState };
  };

  const labelControlOf = Object.getOwnPropertyDescriptor(HTMLLabelElement.prototype, 'control')?.get;

  const readTargetOf = (el: Element): Element => {
    const climbable = (at: Element): boolean => localOf(at) === 'button' || ['button', 'checkbox', 'radio'].indexOf(explicitRole(at) ?? '') !== -1;
    let target = el;
    if (!elMatches(el, 'input, textarea, select') && !isEditable(el)) {
      for (let at: Element | null = el; at !== null; at = parentElOf(at)) {
        if (climbable(at)) {
          target = at;
          break;
        }
      }
    }
    if (elMatches(target, 'a, input, textarea, button, select, option, optgroup') || explicitRole(target) === 'link' || climbable(target) || isEditable(target)) return target;
    if (isValueWidget(target)) return target;
    const label = elClosest(target, 'label');
    const control = label === null || !isHtml(label) || labelControlOf === undefined ? null : (labelControlOf.call(label) as Element | null);
    return control ?? target;
  };

  const describe = (el: Element, style = styleOf(el)): RawNodeData & Pick<RawObservedNode, 'ariaRead'> => {
    const tag = tagOf(el).toLowerCase();
    const autocomplete = (getAttr(el, 'autocomplete') ?? '').toLowerCase();
    const target = projection.followLabel ? readTargetOf(el) : el;
    const own = controlStateOf(el);
    const followed = target === el ? own : controlStateOf(target);
    const value = target !== el && isValueWidget(el) ? own.value : followed.value;
    const checked = followed.checked === null && target !== el && ARIA_CHECKED_ROLES.indexOf(implicitRole(target) ?? '') !== -1 ? false : followed.checked;

    const disabled = isDisabled(target);

    const pressed = ariaBoolean(el, 'aria-pressed');
    const secure = elMatches(el, options.secureFieldSelector);
    let selection: string | null = null;
    if (focusedElement === el && !secure) {
      selection = selectedTextOf(el);
      if (selection !== null && projection.textLimit !== null) selection = selection.slice(0, projection.textLimit);
    }

    const inputPurpose = purposeOf(autocomplete, secure);

    const attributes = Object.create(null) as Record<string, string>;
    for (const attribute of Array.from(attributesOf(el))) {
      if (
        projection.attributes === null ||
        projection.attributes.indexOf(attribute.name) !== -1 ||
        attribute.name.startsWith('aria-')
      ) {
        if (secure && attribute.name === 'value') continue;
        if (projection.redactHref && attribute.name === 'href') {
          attributes[attribute.name] = originAndPath(attribute.value, ownerDocOf(el).baseURI);
          continue;
        }
        attributes[attribute.name] = attribute.value;
      }
    }

    const content = secure ? '' : projectedText(el, style);
    const text = projection.textLimit === null ? content : content.slice(0, projection.textLimit);

    const ariaRole = projection.prohibitedNames ? null : ariaRoleOf(el);
    const accname = ariaRole !== null && prohibitsName(ariaRole) ? null : accessibleName(el);
    let name = reportedName(el, accname !== null && !projection.hiddenNames && isHiddenForAria(el) ? '' : accname);
    if (projection.nameLimit !== null && name !== null) name = name.slice(0, projection.nameLimit);
    const labels = labelsOf(el);
    const isDocumentRoot = projection.documentRoot && tag === 'html';
    if (isDocumentRoot) name = ownerDocOf(el).title;

    const rawRect = strokeRectOf(el, style) ?? rectOf(el);
    const rect = rawRect.width > 0 || rawRect.height > 0 || clientRectsOf(el).length > 0 ? rawRect : null;
    const role = isDocumentRoot ? 'document' : roleOf(el, tag);
    const level = levelOf(el, tag, role);
    const expanded = tag === 'details' && isHtml(el) ? getAttr(el, 'open') !== null : ariaBoolean(el, 'aria-expanded');

    let ariaRead: RawObservedNode['ariaRead'];
    if (options.mode.kind === 'all' && target !== el && (role !== null || ariaRoleOf(el) !== null)) {
      const ownDisabled = isDisabled(el);
      if (ownDisabled !== disabled || own.checked !== checked) {
        ariaRead = { role, name, level, states: { disabled: ownDisabled, checked: own.checked ?? false } };
      }
    }

    return {
      ...(ariaRead === undefined ? {} : { ariaRead }),
      role,
      name,
      labels,
      text,
      value: secure || (target !== el && elMatches(target, options.secureFieldSelector)) ? null : value,
      selection,
      inputPurpose,
      states: {
        checked,
        disabled,
        selected: own.selected,
        expanded,
        pressed,
        focused: documentHasFocus && focusChain.includes(el),
        hidden: isHidden(el),
        secure,
        readonly: target === el ? readOnlyOf(el, tag, role) : readOnlyOf(target, tagOf(target).toLowerCase(), roleOf(target, tagOf(target).toLowerCase())),
        empty: projection.emptyState ? emptyOf(el, secure) : null,
      },
      level,
      attributes,
      testId: getAttr(el, options.testIdAttribute),
      rect: rect === null ? null : { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      origin: rect === null ? null : originOf(el, style, rect),
    };
  };

  const frameInsetOf = (el: Element, style: CSSStyleDeclaration | undefined): FrameInset => {
    const left = parseFloat(style?.paddingLeft ?? '') || 0;
    const top = parseFloat(style?.paddingTop ?? '') || 0;
    const right = parseFloat(style?.paddingRight ?? '') || 0;
    const bottom = parseFloat(style?.paddingBottom ?? '') || 0;
    return {
      x: el.clientLeft + left,
      y: el.clientTop + top,
      width: Math.max(0, el.clientWidth - left - right),
      height: Math.max(0, el.clientHeight - top - bottom),
    };
  };

  if (options.mode.kind === 'hidden') return isHidden(element) as SemanticResult<Mode, Registry>;
  if (options.mode.kind === 'node') {
    return describe(element) as SemanticResult<Mode, Registry>;
  }

  const maxNodes = options.mode.maxNodes;
  const nodes: RawObservedNode[] = [];
  const elements: Element[] = [];
  const ids: string[] = [];
  const frames: (Window | null)[] = [];
  const idSeed = options.mode.idSeed;
  let nextId = idSeed;
  let truncated = false;

  type Refs = Map<string, WeakRef<Element>> & { collected: FinalizationRegistry<string> };
  const registry = ((): Refs | undefined => {
    if (options.registry === undefined) return undefined;
    const REGISTRY_KEY = Symbol.for(options.registry);
    const kept = Reflect.get(globalThis, REGISTRY_KEY) as Refs | undefined;
    if (kept !== undefined) return kept;
    const refs = new Map<string, WeakRef<Element>>();
    const collected = new FinalizationRegistry<string>((id) => {
      if (refs.get(id)?.deref() === undefined) refs.delete(id);
    });
    const made = Object.assign(refs, { collected });
    Object.defineProperty(globalThis, REGISTRY_KEY, { value: made, enumerable: false, configurable: false, writable: false });
    return made;
  })();
  const observation = (): RawObservation => (registry === undefined ? { nodes, ids, truncated, elements } : { nodes, ids, truncated, frames });
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const PLACEHOLDER_REF_KEY = Symbol.for('e2e.observation.placeholderRef');
  const register = (el: Element, id: string): string => {
    if (registry !== undefined && registry.get(id)?.deref() !== el) {
      registry.collected.register(el, id);
      registry.set(id, new WeakRef(el));
    }
    return id;
  };
  const stamp = (el: Element): string => {
    const carrier = el as Element & { [REF_KEY]?: string };
    let id = carrier[REF_KEY];
    if (id === undefined) {
      id = `n${String(nextId)}`;
      nextId += 1;
      carrier[REF_KEY] = id;
    }
    return register(el, id);
  };
  const stampPlaceholder = (el: Element): string => {
    const carrier = el as Element & { [REF_KEY]?: string; [PLACEHOLDER_REF_KEY]?: string };
    const existing = carrier[REF_KEY] ?? carrier[PLACEHOLDER_REF_KEY];
    if (existing !== undefined) return register(el, existing);
    const id = `r${String(idSeed)}`;
    carrier[PLACEHOLDER_REF_KEY] = id;
    return register(el, id);
  };

  const include = (el: Element, parent: number, style = styleOf(el)): number => {
    const data = describe(el, style);
    nodes.push({ ...data, parent });
    if (registry === undefined) elements.push(el);
    ids.push(stamp(el));
    return nodes.length - 1;
  };

  const markFrame = (node: RawObservedNode, el: Element, style: CSSStyleDeclaration | undefined): void => {
    node.frameSelector = frameSelectorOf(el);
    node.frameInset = frameInsetOf(el, style);
    if (registry === undefined) return;
    node.frame = frames.length;
    frames.push((el as HTMLIFrameElement).contentWindow);
  };

  const slotPathOf = (el: Element, modal?: ModalScope): { readonly dropped: boolean; readonly ariaHidden: boolean } => {
    let dropped = false;
    let ariaHidden = false;
    const host = parentElOf(el);
    for (let at = slotOf(el); at !== null && at !== host; at = flatParentOf(at)) {
      const aboveModal = modal !== undefined && modal.placeOf(at) !== 'inside';
      dropped ||= aboveModal ? hidesSubtreeOfModal(at, styleOf(at)) : hidesSubtree(at, styleOf(at));
      ariaHidden ||= (getAttr(at, 'aria-hidden') ?? '').toLowerCase() === 'true';
    }
    return { dropped, ariaHidden };
  };

  if (options.mode.kind === 'all') {
    const { keep } = options;
    const { filter, countSkipped = false } = options.mode;
    const needsAccname = (target: Element): boolean =>
      isReferenceHidden(target)
      || hasAttribute.call(target, 'aria-label')
      || hasAttribute.call(target, 'aria-labelledby')
      || hasAttribute.call(target, 'title')
      || (((target as Element & { ariaLabelledByElements?: readonly Element[] | null }).ariaLabelledByElements?.length ?? 0) > 0);

    const needsRoleName = (el: Element, role: string): boolean => {
      if (prohibitsName(role)) return true;
      if (associatedLabels(el).some(needsAccname)) return true;
      const caption = namingChildOf(el);
      if (caption !== undefined && needsAccname(caption)) return true;
      if (isButtonInput(el) || (isA(el, HTMLInputElement) && el.type === 'file')) return true;
      return styleOf(el)?.display === 'contents';
    };

    const markRoleRead = (node: RawObservedNode, el: Element, ariaHidden: boolean): void => {
      if (ariaHidden || ((isHidden(el) || styleOf(el)?.display === 'contents') && isHiddenForAria(el))) node.ariaHidden = true;
      const ariaRole = ariaRoleOf(el);
      if (isMixed(el, ariaRole ?? node.role)) node.mixed = true;
      if (ariaRole !== node.role) {
        const raw = ariaRole === null ? null : nameAs(el, ariaRole, true);
        const name = reportedName(el, raw);
        node.ariaRead = {
          ...node.ariaRead,
          role: ariaRole,
          name,
          ...(raw !== name ? { rawName: raw } : {}),
          level: ariaRole === null ? null : levelOf(el, tagOf(el).toLowerCase(), ariaRole),
        };
        return;
      }
      if (node.role === null) return;
      if (needsRoleName(el, node.role)) {
        const raw = nameAs(el, node.role, true);
        const name = reportedName(el, raw);
        if (name !== node.name || raw !== name) {
          node.ariaRead = { ...node.ariaRead, role: node.role, name, ...(raw !== name ? { rawName: raw } : {}), level: node.level };
        }
        return;
      }
      const raw = accessibleName(el);
      if (raw !== node.name) {
        node.ariaRead = { ...node.ariaRead, role: node.role, name: node.name, rawName: raw, level: node.level };
      }
    };
    if (filter !== undefined) {
      const slotAriaHiddenOf = (el: Element): boolean => {
        const host = parentElOf(el);
        for (let at = slotOf(el); at !== null && at !== host; at = flatParentOf(at)) {
          if ((getAttr(at, 'aria-hidden') ?? '').toLowerCase() === 'true') return true;
        }
        return false;
      };
      const testIdMatchers = new Map<AllCandidateFilter, (raw: string) => boolean>();
      const collectTestIdMatchers = (current: AllCandidateFilter): void => {
        if (current.kind === 'testId' && current.pattern !== undefined) {
          const { pattern } = current;
          if (pattern.kind === 'string') {
            testIdMatchers.set(current, (raw) => raw === pattern.value);
          } else {
            const re = new RegExp(pattern.source, pattern.flags);
            testIdMatchers.set(current, (raw) => {
              re.lastIndex = 0;
              return re.test(raw);
            });
          }
        } else if (current.kind === 'any') {
          for (const sub of current.filters) collectTestIdMatchers(sub);
        }
      };
      collectTestIdMatchers(filter);
      const matchesSingle = (current: AllCandidateFilter, el: Element, tag: string, listed: boolean): boolean => {
        switch (current.kind) {
          case 'role': {
            if (!listed) return false;
            const ariaRole = ariaRoleOf(el);
            if (ariaRole !== null) return ariaRole === current.role;
            if (tag === 'address' && explicitRole(el) === null) return false;
            if (isEditingHost(el)) return false;
            if (tag === 'iframe') return current.role === 'iframe';
            return current.role === 'box' && isVisibleEmptyBox(el);
          }
          case 'label':
            return (
              hasAttribute.call(el, 'aria-label') ||
              hasAttribute.call(el, 'aria-labelledby') ||
              labelledByElementsOf(el) !== null ||
              associatedLabels(el).length > 0
            );
          case 'testId': {
            const raw = getAttr(el, options.testIdAttribute);
            if (raw === null) return false;
            const matcher = testIdMatchers.get(current);
            return matcher === undefined ? true : matcher(raw);
          }
          case 'placeholder':
            return hasAttribute.call(el, 'placeholder');
          case 'displayValue': {
            const control = isHtml(el) ? tag : '';
            if (control === 'input') return (el as HTMLInputElement).type !== 'checkbox' && (el as HTMLInputElement).type !== 'radio';
            return control === 'textarea' || control === 'select';
          }
          case 'keep':
            return keep?.has(el) === true;
          case 'any':
            return current.filters.some((sub) => matchesSingle(sub, el, tag, listed));
        }
      };
      const matchesCandidate = (el: Element, tag: string, listed: boolean): boolean => matchesSingle(filter, el, tag, listed);
      let rootPlaceholder = false;
      const includeCandidate = (el: Element, parent: number, tag: string, ariaHidden: boolean): number | undefined => {
        const style = styleOf(el);
        if (filter.kind === 'role' && (isHidden(el) || style?.display === 'contents') && isHiddenForAria(el)) return undefined;
        if (nodes.length >= maxNodes + (rootPlaceholder ? 1 : 0)) {
          truncated = true;
          return undefined;
        }
        const index = include(el, parent, style);
        const node = nodes[index]!;
        markRoleRead(node, el, ariaHidden);
        if (tag === 'iframe' || tag === 'frame') markFrame(node, el, style);
        return index;
      };
      const rootTag = tagOf(element).toLowerCase();
      const rootAriaHidden = (getAttr(element, 'aria-hidden') ?? '').toLowerCase() === 'true';
      let rootIncluded = false;
      if (!(filter.kind === 'role' && rootAriaHidden) && matchesCandidate(element, rootTag, true)) {
        rootIncluded = includeCandidate(element, -1, rootTag, rootAriaHidden) !== undefined;
      }
      if (!rootIncluded) {
        rootPlaceholder = true;
        const placeholder: RawObservedNode = {
          parent: -1,
          role: null,
          name: null,
          labels: null,
          text: null,
          value: null,
          selection: null,
          inputPurpose: 'none',
          states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: true, secure: false, readonly: null, empty: null },
          level: null,
          attributes: Object.create(null) as Record<string, string>,
          testId: null,
          rect: null,
          origin: null,
        };
        if (rootAriaHidden) placeholder.ariaHidden = true;
        nodes.push(placeholder);
        if (registry === undefined) elements.push(element);
        ids.push(stampPlaceholder(element));
      }
      let visited = 1;
      if (!countSkipped && filter.kind === 'role' && rootAriaHidden) return observation() as SemanticResult<Mode, Registry>;
      let remaining = -1;
      if (!countSkipped && filter.kind === 'keep') {
        if (keep === undefined || keep.size === 0) return observation() as SemanticResult<Mode, Registry>;
        remaining = keep.size - (keep.has(element) ? 1 : 0);
      }
      if (remaining === 0) return observation() as SemanticResult<Mode, Registry>;
      const walkFiltered = (el: Element, parent: number, aboveUnread: boolean, aboveAriaHidden: boolean): void => {
        const tag = tagOf(el).toLowerCase();
        const unread = aboveUnread || isUnreadTag(el, tag);
        const ariaHidden = aboveAriaHidden || (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true' || slotAriaHiddenOf(el);
        const skipRole = filter.kind === 'role' && ariaHidden;
        if (skipRole && !countSkipped) return;
        const listed = !unread || keep?.has(el) === true || hasAttribute.call(el, options.testIdAttribute);
        if (countSkipped && listed) {
          if (visited >= maxNodes) {
            truncated = true;
            return;
          }
          visited += 1;
        }
        let index = parent;
        if (!skipRole && matchesCandidate(el, tag, listed)) {
          const added = includeCandidate(el, parent, tag, ariaHidden);
          if (added !== undefined) {
            index = added;
            if (remaining > 0) remaining -= 1;
          }
        }
        if (tag === 'iframe' && listed) return;
        if (truncated || remaining === 0) return;
        const innerUnread = unread || (OPAQUE_TAGS.indexOf(tag) !== -1 && tag !== 'svg' && tag !== 'math');
        for (let child = firstElChild(el); child !== null; child = nextElSibling(child)) {
          walkFiltered(child, index, innerUnread, ariaHidden);
          if (truncated || remaining === 0) return;
        }
        const shadow = shadowRootOf(el);
        if (shadow !== null) {
          for (let child = shadow.firstElementChild; child !== null; child = nextElSibling(child)) {
            walkFiltered(child, index, innerUnread, ariaHidden);
            if (truncated || remaining === 0) return;
          }
        }
      };
      for (let child = firstElChild(element); child !== null; child = nextElSibling(child)) {
        walkFiltered(child, 0, false, rootAriaHidden);
        if (truncated || remaining === 0) break;
      }
      return observation() as SemanticResult<Mode, Registry>;
    }
    interface Above {
      readonly unread: boolean;
      readonly ariaHidden: boolean;
    }
    const requestedByLocator = (el: Element): boolean => {
      if (keep?.has(el) === true || hasAttribute.call(el, options.testIdAttribute) || hasAttribute.call(el, 'placeholder')) return true;
      if (hasAttribute.call(el, 'aria-label') || hasAttribute.call(el, 'aria-labelledby')) return true;
      return associatedLabels(el).length > 0;
    };
    const walkAll = (el: Element, parent: number, above: Above): void => {
      if (truncated) return;
      const tag = tagOf(el).toLowerCase();
      const unread = above.unread || isUnreadTag(el, tag);
      const style = styleOf(el);
      const ariaHidden = above.ariaHidden || slotPathOf(el).ariaHidden || (getAttr(el, 'aria-hidden') ?? '').toLowerCase() === 'true';
      let index = parent;
      if (!unread || requestedByLocator(el)) {
        if (nodes.length >= maxNodes) {
          truncated = true;
          return;
        }
        index = include(el, parent, style);
        const node = nodes[index]!;
        markRoleRead(node, el, ariaHidden);
        if (tag === 'iframe' || tag === 'frame') {
          markFrame(node, el, style);
          return;
        }
      }
      const inner: Above = { unread: unread || (OPAQUE_TAGS.indexOf(tag) !== -1 && tag !== 'svg' && tag !== 'math'), ariaHidden };
      for (const child of childrenOf(el)) walkAll(child, index, inner);
      const shadow = shadowRootOf(el);
      if (shadow !== null) {
        for (const child of childrenOf(shadow)) walkAll(child, index, inner);
      }
    };
    const rootStyle = styleOf(element);
    const rootIndex = include(element, -1, rootStyle);
    const root: Above = { unread: false, ariaHidden: (getAttr(element, 'aria-hidden') ?? '').toLowerCase() === 'true' };
    markRoleRead(nodes[rootIndex]!, element, root.ariaHidden);
    for (const child of childrenOf(element)) walkAll(child, rootIndex, root);
    return observation() as SemanticResult<Mode, Registry>;
  }

  const isInteresting = (el: Element): boolean => {
    if (hasAttribute.call(el, options.testIdAttribute)) return true;
    if (implicitRole(el) !== null && !isPresentational(el)) return true;
    const name = accessibleName(el);
    if (name !== null && name !== svgTitleOf(el)) return true;
    if (tagOf(el).toLowerCase() === 'math') return formulaTextOf(el) !== '';
    if (isReadInLine(el) && offersAction(el)) return lineTextOf(el) !== '';
    return directTextOf(el) !== '' && !isReadInLine(el);
  };

  const walked = new Set<Element>();
  const emittedOptions = new Set<Element>();
  const isDroppedAbove = (target: Element): boolean => {
    for (let at = flatParentOf(target); at !== null && at !== element; at = flatParentOf(at)) {
      const style = styleOf(at);
      if (modal !== undefined && modal.placeOf(at) === 'ancestor' ? hidesSubtreeOfModal(at, style) : hidesSubtree(at, style)) return true;
    }
    return false;
  };

  const walk = (el: Element, parent: number): void => {
    if (truncated || walked.has(el)) return;
    walked.add(el);
    const tag = tagOf(el).toLowerCase();
    if (tag !== 'frame' && tag !== 'frameset' && isUnreadTag(el, tag)) return;
    const style = styleOf(el);
    const place = modal === undefined ? 'inside' : modal.placeOf(el);
    if (place === 'outside') return;
    if ((place === 'ancestor' ? hidesSubtreeOfModal(el, style) : hidesSubtree(el, style)) || slotPathOf(el, modal).dropped) return;
    if (tag === 'frameset') {
      for (const child of childrenOf(el)) walk(child, parent);
      return;
    }
    const hidden = isHidden(el);
    if (hidden && (tag === 'iframe' || tag === 'frame' || tag === 'select')) return;

    if (tag === 'iframe' || tag === 'frame') {
      if (nodes.length >= maxNodes) {
        truncated = true;
        return;
      }
      const index = include(el, parent, style);
      const node = nodes[index]!;
      markFrame(node, el, style);
      if (node.name === null) {
        const title = getAttr(el, 'title');
        if (title !== null && title.trim() !== '') node.name = title.trim();
      }
      return;
    }

    let nextParent = parent;
    const owned = ownedTargetsOf(el);
    const drawnAnyway = hidden && isDrawnByLabelOrOwned(el, style);
    const isVisible = !hidden || drawnAnyway;
    if (place !== 'ancestor' && isVisible) {
      if (isInteresting(el) || isVisibleEmptyBox(el)) {
        if (nodes.length >= maxNodes) {
          truncated = true;
          return;
        }
        nextParent = include(el, parent, style);
        if (tag === 'option') emittedOptions.add(el);
        if (drawnAnyway) nodes[nextParent]!.states.hidden = false;
      }
    }
    if (tag === 'select') {
      let offered = 0;
      for (const option of Array.from((el as HTMLSelectElement).options)) {
        if (offered >= MAX_SELECT_OPTIONS && !selectedOf(option)) continue;
        if (!isOfferedOption(option) || emittedOptions.has(option)) continue;
        offered += 1;
        if (nodes.length >= maxNodes) {
          truncated = true;
          return;
        }
        const index = include(option, nextParent, styleOf(option));
        walked.add(option);
        const node = nodes[index]!;
        node.states.hidden = false;
        node.value = null;
      }
      return;
    }
    if (OPAQUE_TAGS.indexOf(tag) !== -1 && (tag !== 'svg' || el.querySelector(SVG_LISTED) === null)) return;
    if (skipsContents(el, style)) return;
    const shadow = shadowRootOf(el);
    for (const child of shadow !== null ? childrenOf(shadow) : slottedChildrenOf(el) ?? childrenOf(el)) walk(child, nextParent);
    for (const target of owned) {
      if (!walked.has(target) && !isDroppedAbove(target)) walk(target, nextParent);
    }
  };

  const slottedChildrenOf = (el: Element): Element[] | null => {
    if (localOf(el) !== 'slot' || !isHtml(el)) return null;
    const assigned = (el as HTMLSlotElement).assignedElements();
    return assigned.length === 0 ? null : assigned;
  };

  const modal = modalScopeOf(ownerDocOf(element));
  nodes[include(element, -1)]!.states.hidden = false;
  if (modal === undefined && isInert(element, styleOf(element))) return observation() as SemanticResult<Mode, Registry>;
  for (const child of childrenOf(element)) walk(child, 0);

  return observation() as SemanticResult<Mode, Registry>;
};
