import type { NodeOps as SharedNodeOps, Readiness } from '@e2e-dev/dom';

export interface OwnNodeOps {
  checkConnected(): Readiness;
  checkEnabled(enabled: boolean): Readiness;
  hitTest(x: number, y: number): Readiness;
  checkStable(): Promise<Readiness>;
  scrollIntoView(): void;
  focus(): 'held' | 'moved' | 'none' | 'closed';
  blur(): void;
  checkEditable(): Readiness;
  setValue(value: string): Readiness | null;
  selectContents(): 'selected' | 'empty' | 'moved';
  followLabel(): Element | null;
  checkControlEnabled(): Readiness;
  readChecked(): boolean | null;
  readCheckedAsLeft(): boolean | null;
  watchChecked(binding: string, watches: string, id: string, want: boolean, ms: number): boolean;
  checkFileInput(): Readiness;
  isNativeRadio(): boolean;
}

export type NodeOps = Omit<SharedNodeOps, keyof OwnNodeOps> & OwnNodeOps;

export function ownNodeOp<K extends keyof OwnNodeOps>(node: Node, name: K, args: Parameters<OwnNodeOps[K]>): ReturnType<OwnNodeOps[K]> {
  const owner = node instanceof Element ? node : node.parentElement;
  const TEXT_INPUT_TYPES = new Set(['', 'text', 'password', 'email', 'search', 'tel', 'url', 'number']);
  const SET_VALUE_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
  const CHECKED_ROLES = new Set(['checkbox', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'switch', 'treeitem']);
  const INTERACTIVE = 'a,button,input,select,textarea,summary,[contenteditable],[role="button"],[role="link"]';
  const FOLLOW_LABEL_STOPS = 'a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=radio]';
  const live = (): Element => {
    if (owner === null || !Reflect.get(Node.prototype, 'isConnected', owner)) throw new Error('Node is detached: it is no longer in the document');
    return owner;
  };
  const drawnBox = (element: Element): DOMRect => {
    if (getComputedStyle(element).display !== 'contents') return Element.prototype.getBoundingClientRect.call(element);
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  };
  const drawingLabel = (element: Element): HTMLLabelElement | null => {
    if (!(element instanceof HTMLInputElement) || (element.type !== 'checkbox' && element.type !== 'radio')) return null;
    const own = element.getBoundingClientRect();
    if (own.width > 0 && own.height > 0) return null;
    for (const label of element.labels ?? []) {
      if (!label.checkVisibility({ visibilityProperty: true })) continue;
      const box = label.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) return label;
    }
    return null;
  };
  const isContentEditable = (element: Element): boolean => element instanceof HTMLElement && Reflect.get(HTMLElement.prototype, 'isContentEditable', element);
  const labelled = (): Element => {
    const element = live();
    if (Element.prototype.matches.call(element, FOLLOW_LABEL_STOPS) || isContentEditable(element)) return element;
    const label = Element.prototype.closest.call(element, 'label');
    return label instanceof HTMLLabelElement ? (label.control ?? element) : element;
  };
  const editingHost = (target: Element): Element => {
    if (!isContentEditable(target)) return target;
    let host = target;
    while (true) {
      const parent = Reflect.get(Node.prototype, 'parentElement', host);
      if (parent === null || !isContentEditable(parent)) return host;
      host = parent;
    }
  };
  const stillThere = (element: Element): void => {
    if (!Reflect.get(Node.prototype, 'isConnected', element)) throw new Error('Node is detached: it is no longer in the document');
  };
  const typeOf = (target: Element): string => (target instanceof HTMLInputElement ? target.type : (Element.prototype.getAttribute.call(target, 'type') ?? '').toLowerCase());
  const parentOf = (element: Element): Element | null => {
    const container = Reflect.get(Element.prototype, 'assignedSlot', element) ?? Reflect.get(Node.prototype, 'parentNode', element);
    if (container instanceof ShadowRoot) return container.host;
    return container instanceof Element ? container : null;
  };
  const above = (target: Element, selector: string): Element | null => {
    for (let at: Element | null = target; at !== null; at = parentOf(at)) {
      if (Element.prototype.matches.call(at, selector)) return at;
    }
    return null;
  };
  const isDisabled = (target: Element): boolean => {
    const control = Element.prototype.closest.call(target, 'button, input, select, textarea, option, optgroup');
    if (control?.matches(':disabled') === true) return true;
    const aria = above(target, '[aria-disabled]');
    return aria !== null && Element.prototype.getAttribute.call(aria, 'aria-disabled')?.toLowerCase() === 'true';
  };
  const isInert = (target: Element): boolean => {
    for (let at: Element | null = target; at !== null; at = parentOf(at)) {
      if (Element.prototype.hasAttribute.call(at, 'inert')) return true;
      if (Element.prototype.matches.call(at, 'dialog:modal')) return false;
    }
    return false;
  };
  const holdsFocus = (target: Element): boolean => {
    const root = Node.prototype.getRootNode.call(target);
    return (root instanceof Document || root instanceof ShadowRoot) && root.activeElement === target;
  };
  const fire = (target: HTMLInputElement): void => {
    target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const ops: OwnNodeOps = {
    checkConnected() {
      live();
      return { ok: true };
    },
    checkEnabled(enabled) {
      const element = live();
      if (enabled && isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      if (getComputedStyle(element).visibility !== 'visible') return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    hitTest(x, y) {
      const element = live();
      const root = Node.prototype.getRootNode.call(element);
      const hit = (root instanceof ShadowRoot ? root : document).elementFromPoint(x, y);
      if (hit === null) return { ok: false, reason: 'its centre is outside the window' };
      let at: Node | null = hit;
      while (at !== null) {
        if (at === element) return { ok: true };
        const slot: HTMLSlotElement | null = at instanceof Element ? Reflect.get(Element.prototype, 'assignedSlot', at) : null;
        at = slot ?? Reflect.get(Node.prototype, 'parentNode', at) ?? (at instanceof ShadowRoot ? at.host : null);
      }
      const label = Element.prototype.closest.call(hit, 'label');
      if (label instanceof HTMLLabelElement && label.control === element && !label.contains(Element.prototype.closest.call(hit, INTERACTIVE))) return { ok: true };
      const tag = Reflect.get(Element.prototype, 'tagName', hit).toLowerCase();
      const id = Reflect.get(Element.prototype, 'id', hit);
      return { ok: false, reason: `another element (${tag}${id === '' ? '' : `#${id}`}) would receive the click` };
    },
    async checkStable() {
      const target = live();
      const element = drawingLabel(target) ?? target;
      const box = (): string => {
        const { x, y, width, height } = drawnBox(element);
        return `${x} ${y} ${width} ${height}`;
      };
      const frame = (): Promise<string> =>
        new Promise((resolve) => (document.visibilityState === 'hidden' ? setTimeout(() => resolve(box()), 16) : requestAnimationFrame(() => resolve(box()))));
      const starting = (): boolean => {
        if (document.visibilityState === 'hidden') return false;
        const { timeline } = Reflect.get(Element.prototype, 'ownerDocument', element);
        for (let at: Element | null = element; at !== null; at = parentOf(at)) {
          if (Element.prototype.getAnimations.call(at).some((animation) => animation.pending && animation.timeline === timeline)) return true;
        }
        return false;
      };
      const before = await frame();
      if ((await frame()) !== before) return { ok: false, reason: 'it is not stable (it is still moving)' };
      return starting() ? { ok: false, reason: 'it is not stable (an animation on it has yet to start)' } : { ok: true };
    },
    scrollIntoView() {
      Element.prototype.scrollIntoView.call(live(), { block: 'center', inline: 'center', behavior: 'instant' });
    },
    focus() {
      const target = live();
      let took = false;
      const onFocus = (): void => {
        took = true;
      };
      EventTarget.prototype.addEventListener.call(target, 'focus', onFocus, { once: true });
      if (target instanceof HTMLElement) HTMLElement.prototype.focus.call(target);
      else if (target instanceof SVGElement) target.focus();
      EventTarget.prototype.removeEventListener.call(target, 'focus', onFocus);
      if (window.closed) return 'closed';
      if (holdsFocus(target)) return 'held';
      const root = Node.prototype.getRootNode.call(target);
      const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
      if (took && active !== null && Node.prototype.contains.call(target, active)) return 'held';
      return took ? 'moved' : 'none';
    },
    blur() {
      const target = live();
      if (target instanceof HTMLElement) HTMLElement.prototype.blur.call(target);
      else if (target instanceof SVGElement) target.blur();
    },
    checkEditable() {
      const element = live();
      const type = typeOf(element);
      const field = element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && (TEXT_INPUT_TYPES.has(type) || SET_VALUE_TYPES.has(type))) ? element : undefined;
      if (field === undefined && !isContentEditable(element)) return { ok: false, reason: 'it is not a text field' };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      const readOnly = (at: Element): boolean => Element.prototype.getAttribute.call(at, 'aria-readonly')?.toLowerCase() === 'true';
      if (field?.readOnly === true || (field === undefined && (readOnly(element) || readOnly(editingHost(element))))) return { ok: false, reason: 'it is read-only' };
      if (!Element.prototype.checkVisibility.call(element, { visibilityProperty: true })) return { ok: false, reason: 'it is not visible' };
      return { ok: true };
    },
    setValue(value) {
      const element = live();
      if (!(element instanceof HTMLInputElement)) return null;
      const type = typeOf(element);
      const refused: Readiness = { ok: false, reason: `the ${type} input does not take ${JSON.stringify(value)}` };
      if (type === 'number' && value.trim() !== '' && Number.isNaN(Number(value))) return refused;
      if (!SET_VALUE_TYPES.has(type)) return null;
      const set = type === 'color' ? value.trim().toLowerCase() : value.trim();
      if (type === 'range') {
        if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(set) || !Number.isFinite(Number(set))) return refused;
      } else {
        const probe = element.ownerDocument.createElement('input');
        probe.type = type;
        probe.value = set;
        if (probe.value !== set) return refused;
      }
      element.focus();
      stillThere(element);
      element.value = set;
      fire(element);
      return { ok: true };
    },
    selectContents() {
      const target = live();
      const host = editingHost(target);
      if (host instanceof HTMLElement) HTMLElement.prototype.focus.call(host);
      stillThere(target);
      if (!holdsFocus(host)) return 'moved';
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        target.select();
        return 'selected';
      }
      const doc = Reflect.get(Element.prototype, 'ownerDocument', target);
      const range = doc.createRange();
      range.selectNodeContents(target);
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      if (Reflect.get(Node.prototype, 'textContent', target) === '' && Reflect.get(Element.prototype, 'firstElementChild', target) === null) return 'empty';
      return selection?.isCollapsed === false ? 'selected' : 'empty';
    },
    followLabel() {
      const control = labelled();
      return control === owner ? null : control;
    },
    checkControlEnabled() {
      return isDisabled(live()) ? { ok: false, reason: 'the control its label names is disabled' } : { ok: true };
    },
    readChecked() {
      const target = live();
      if (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio')) return target.checked;
      if (!CHECKED_ROLES.has(Element.prototype.getAttribute.call(target, 'role')?.trim().split(/\s+/)[0]?.toLowerCase() ?? '')) return null;
      const aria = Element.prototype.getAttribute.call(target, 'aria-checked')?.toLowerCase();
      if (aria === 'true') return true;
      return aria === 'false' || aria === 'mixed' ? false : null;
    },
    readCheckedAsLeft() {
      return owner instanceof HTMLInputElement && (owner.type === 'checkbox' || owner.type === 'radio') ? owner.checked : null;
    },
    watchChecked(binding, watches, id, want, ms) {
      const target = live();
      if (!(target instanceof HTMLInputElement) || (target.type !== 'checkbox' && target.type !== 'radio')) return false;
      const report: unknown = Reflect.get(globalThis, binding);
      if (typeof report !== 'function') throw new Error(`this world has no ${binding} binding to report through`);
      const registry = Symbol.for(watches);
      const stops = (globalThis as Record<symbol, Map<string, () => void> | undefined>)[registry] ?? new Map<string, () => void>();
      Reflect.set(globalThis, registry, stops);
      const root = target.getRootNode();
      const last = root instanceof Document ? (root.defaultView ?? root) : root;
      let landedOpen = false;
      const clicked = (event: Event): void => {
        landedOpen = event.isTrusted && !window.closed;
      };
      const changed = (event: Event): void => {
        if (!landedOpen || !event.isTrusted || event.target !== target || target.checked !== want) return;
        Reflect.apply(report, undefined, [id]);
        stop();
      };
      const arriving = (event: Event): void => {
        if (!event.isTrusted || event.target !== target) return;
        last.removeEventListener('change', changed);
        last.addEventListener('change', changed);
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = (): void => {
        clearTimeout(timer);
        stops.delete(id);
        target.removeEventListener('click', clicked, true);
        last.removeEventListener('change', arriving, true);
        last.removeEventListener('change', changed);
      };
      target.addEventListener('click', clicked, true);
      last.addEventListener('change', arriving, true);
      stops.set(id, stop);
      timer = setTimeout(stop, Math.min(Math.max(1, ms), 2 ** 31 - 1));
      return true;
    },
    checkFileInput() {
      const element = live();
      if (!(element instanceof HTMLInputElement) || element.type !== 'file') return { ok: false, reason: 'it is not a file input' };
      if (isDisabled(element)) return { ok: false, reason: 'it is disabled' };
      if (isInert(element)) return { ok: false, reason: 'it is inert (a modal or the app blocks it)' };
      return { ok: true };
    },
    isNativeRadio() {
      const target = live();
      return target instanceof HTMLInputElement && target.type === 'radio';
    },
  };
  const run = ops[name] as (...values: Parameters<OwnNodeOps[K]>) => ReturnType<OwnNodeOps[K]>;
  return run.apply(ops, args);
}

export function queryAll(selector: string): Element[] {
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const found: Element[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    for (const element of root.querySelectorAll(selector)) found.push(element);
    for (const element of root.querySelectorAll('*')) {
      const shadow = Reflect.get(Element.prototype, 'shadowRoot', element) ?? closed?.get(element) ?? null;
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);
  return found;
}

export function nextFrame(): Promise<void> {
  if (document.visibilityState === 'hidden') return Promise.resolve();
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

export function viewportSize(): { readonly width: number; readonly height: number } {
  return { width: innerWidth, height: innerHeight };
}

export function scrollTarget(
  direction: 'up' | 'down' | 'left' | 'right',
  anchor: { readonly x: number; readonly y: number },
  start: { readonly x: number; readonly y: number } | { readonly share: number; readonly slop: number } | null,
  pageOnly = false,
  allowBlocked = false,
): { extent: number; start: { x: number; y: number } | null; hasContainer: boolean; inFrame: boolean; blocked: boolean } {
  const vertical = direction === 'up' || direction === 'down';
  const axis = vertical ? 'overflowY' : 'overflowX';
  const contained = (style: CSSStyleDeclaration): boolean => style.contain !== 'none' || style.containerType.split(' ').some((type) => type !== 'normal' && type !== 'scroll-state');
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyScrollsViewport = document.body !== null && rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible' && !contained(rootStyle) && !contained(getComputedStyle(document.body));
  const parentOf = (element: Element): Element | null => {
    const container = Reflect.get(Element.prototype, 'assignedSlot', element) ?? Reflect.get(Node.prototype, 'parentNode', element);
    if (container instanceof ShadowRoot) return container.host;
    return container instanceof Element ? container : null;
  };
  const hitAt = (x: number, y: number): Element | null => {
    let node = document.elementFromPoint(x, y);
    while (node !== null) {
      const inner = Reflect.get(Element.prototype, 'shadowRoot', node)?.elementFromPoint(x, y) ?? null;
      if (inner === null || inner === node) break;
      node = inner;
    }
    return node;
  };
  const blocksPan = (touchAction: string): boolean => {
    if (touchAction === '') return false;
    const tokens = touchAction.split(/\s+/);
    if (tokens.includes('none')) return true;
    if (tokens.includes('auto') || tokens.includes('manipulation')) return false;
    return !tokens.includes(vertical ? 'pan-y' : 'pan-x') && !tokens.includes(`pan-${direction}`);
  };
  const targetAt = (x: number, y: number): { readonly container: Element | null; readonly blocked: boolean; readonly frame: Element | null } => {
    let node = hitAt(x, y);
    const tag = node === null ? null : Reflect.get(Element.prototype, 'tagName', node);
    const frame = tag === 'IFRAME' || tag === 'FRAME' ? node : null;
    let blocked = false;
    while (node !== null && node !== document.documentElement) {
      const style = getComputedStyle(node);
      if (blocksPan(style.touchAction)) blocked = true;
      const clientExtent = Reflect.get(Element.prototype, vertical ? 'clientHeight' : 'clientWidth', node);
      const scrollSize = Reflect.get(Element.prototype, vertical ? 'scrollHeight' : 'scrollWidth', node);
      const scrolls = !(node === document.body && bodyScrollsViewport) && /auto|scroll|overlay/.test(style[axis]);
      if (scrollSize > clientExtent && scrolls && clientExtent > 0) {
        const offset = Math.abs(Reflect.get(Element.prototype, vertical ? 'scrollTop' : 'scrollLeft', node));
        const towardEnd = (direction === 'down' || direction === 'right') !== (!vertical && style.direction === 'rtl');
        const room = towardEnd ? scrollSize - clientExtent - offset : offset;
        if (room > 1 || style[vertical ? 'overscrollBehaviorY' : 'overscrollBehaviorX'] !== 'auto') return { container: node, blocked, frame };
      }
      node = parentOf(node);
    }
    if (blocksPan(rootStyle.touchAction)) blocked = true;
    return { container: null, blocked, frame };
  };

  const expected = pageOnly ? { container: null, blocked: allowBlocked, frame: null } : targetAt(anchor.x, anchor.y);
  const hasContainer = expected.container !== null;
  const inFrame = expected.frame !== null;
  const { blocked } = expected;
  let extent = vertical ? innerHeight : innerWidth;
  let box: { x: number; y: number; width: number; height: number } | undefined;
  if (expected.container !== null) {
    const rect = Element.prototype.getBoundingClientRect.call(expected.container);
    const x = Math.max(0, rect.left);
    const y = Math.max(0, rect.top);
    extent = Reflect.get(Element.prototype, vertical ? 'clientHeight' : 'clientWidth', expected.container);
    box = { x, y, width: Math.min(innerWidth, rect.right) - x, height: Math.min(innerHeight, rect.bottom) - y };
  }
  if (start === null) return { extent, start: { x: anchor.x, y: anchor.y }, hasContainer, inFrame, blocked };

  let candidate: { readonly x: number; readonly y: number };
  if ('share' in start) {
    const travel = Math.max(1, Math.round(extent * start.share)) + start.slop;
    const sign = direction === 'down' || direction === 'right' ? -1 : 1;
    const [dx, dy] = vertical ? [0, sign] : [sign, 0];
    const area = box ?? { x: 0, y: 0, width: innerWidth, height: innerHeight };
    const inside = (value: number, from: number, size: number): number => Math.min(from + size - 1, Math.max(from + 1, value));
    candidate = {
      x: Math.round(inside(area.x + area.width / 2 - (dx * travel) / 2, area.x, area.width)),
      y: Math.round(inside(area.y + area.height / 2 - (dy * travel) / 2, area.y, area.height)),
    };
  } else {
    candidate = start;
  }
  const matches = (x: number, y: number): boolean => {
    const found = targetAt(x, y);
    return found.container === expected.container && found.frame === expected.frame && (!found.blocked || expected.blocked);
  };
  let best: { x: number; y: number } | null = { x: candidate.x, y: candidate.y };
  if (!matches(candidate.x, candidate.y)) {
    if (pageOnly && !matches(anchor.x, anchor.y)) return { extent, start: null, hasContainer, inFrame, blocked };
    best = { x: anchor.x, y: anchor.y };
    let low = 0;
    let high = 1;
    for (let step = 0; step < 8; step += 1) {
      const mid = (low + high) / 2;
      const x = Math.round(anchor.x + (candidate.x - anchor.x) * mid);
      const y = Math.round(anchor.y + (candidate.y - anchor.y) * mid);
      if (matches(x, y)) {
        best = { x, y };
        low = mid;
      } else {
        high = mid;
      }
    }
  }
  return { extent, start: best, hasContainer, inFrame, blocked };
}

export function pixelRatio(): number {
  return devicePixelRatio;
}
