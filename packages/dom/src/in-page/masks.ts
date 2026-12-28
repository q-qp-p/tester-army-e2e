/**
 * Holds the document and each shadow root in it still for a screenshot: hides
 * the text caret and stops animations. A finite one jumps to its end, an
 * endless one holds before its start and delay, drawn without the animation. A
 * scroll-driven one keeps the progress its scroller gives it. `removeMasks`
 * lets an endless one go on from where it was, still under the page's
 * `animation-play-state`.
 */
export function placeMasks(): void {
  const earlier = (globalThis as { e2eRemoveMasks?: () => void }).e2eRemoveMasks;
  if (typeof earlier === 'function') earlier();
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const caret = new CSSStyleSheet();
  caret.replaceSync('* { caret-color: transparent !important; } :is(*, #e2e#e2e#e2e) { caret-color: transparent !important; }');
  const rawShadowRoot: ((this: Element) => ShadowRoot | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawGetAttribute = Element.prototype.getAttribute;
  const rawSetAttribute = Element.prototype.setAttribute;
  const shadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot) ?? closed?.get(el) ?? null;
  const styleOf = (el: Element): CSSStyleDeclaration | undefined => {
    for (let proto: object | null = Reflect.getPrototypeOf(el); proto !== null; proto = Reflect.getPrototypeOf(proto)) {
      const get: ((this: Element) => CSSStyleDeclaration) | undefined = Object.getOwnPropertyDescriptor(proto, 'style')?.get;
      if (get !== undefined) return get.call(el);
    }
    return undefined;
  };
  const adopted: (Document | ShadowRoot)[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    adopted.push(root);
    for (const element of root.querySelectorAll('*')) {
      const shadow = shadowOf(element);
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);

  const held: { readonly animation: Animation; readonly time: CSSNumberish | null; readonly rate: number; readonly fill?: { readonly effect: AnimationEffect; readonly mode: FillMode } }[] = [];
  const inline: { readonly element: Element; readonly style: CSSStyleDeclaration; readonly value: string; readonly text: string; readonly written: string | null }[] = [];
  const undo = (): void => {
    for (const root of adopted) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((sheet) => sheet !== caret);
    for (const { element, style, value, text, written } of inline) {
      const untouched = rawGetAttribute.call(element, 'style') === written;
      if (style.getPropertyValue('caret-color') === 'transparent' && style.getPropertyPriority('caret-color') === 'important') style.setProperty('caret-color', value, 'important');
      if (untouched && rawGetAttribute.call(element, 'style') !== text) rawSetAttribute.call(element, 'style', text);
    }
    for (const { animation, time, rate, fill } of held) {
      try {
        if (fill !== undefined) fill.effect.updateTiming({ fill: fill.mode });
        animation.playbackRate = rate;
        if (time !== null) animation.currentTime = time;
      } catch {
      }
    }
  };
  try {
    for (const root of adopted) root.adoptedStyleSheets = [...root.adoptedStyleSheets, caret];
    for (const root of adopted) {
      for (const element of root.querySelectorAll('[style]')) {
        const style = styleOf(element);
        if (style === undefined) continue;
        const value = style.getPropertyValue('caret-color');
        if (style.getPropertyPriority('caret-color') !== 'important' || value === 'transparent') continue;
        const text = rawGetAttribute.call(element, 'style') ?? '';
        style.setProperty('caret-color', 'transparent', 'important');
        inline.push({ element, style, value, text, written: rawGetAttribute.call(element, 'style') });
      }
    }
    const animations = new Set<Animation>();
    for (const root of adopted) {
      for (const animation of root.getAnimations()) animations.add(animation);
    }
    for (const animation of animations) {
      if (animation.effect === null || animation.playbackRate === 0) continue;
      if (typeof ScrollTimeline === 'function' && animation.timeline instanceof ScrollTimeline) continue;
      const end = animation.effect.getComputedTiming().endTime;
      try {
        if (Number.isFinite(Number(end))) {
          animation.finish();
        } else {
          const time = animation.currentTime;
          const start = animation.startTime;
          if (animation.pending && start !== null && animation.playState !== 'paused') animation.startTime = start;
          const { effect } = animation;
          const { delay = 0, fill = 'auto' } = effect.getTiming();
          if (fill === 'backwards' || fill === 'both') {
            held.push({ animation, time, rate: animation.playbackRate, fill: { effect, mode: fill } });
            effect.updateTiming({ fill: 'none' });
          } else {
            held.push({ animation, time, rate: animation.playbackRate });
          }
          animation.currentTime = Math.min(0, delay) - 1;
          animation.playbackRate = 0;
        }
      } catch {
      }
    }
    Reflect.set(globalThis, 'e2eRemoveMasks', (): void => {
      Reflect.deleteProperty(globalThis, 'e2eRemoveMasks');
      undo();
    });
  } catch (cause) {
    undo();
    throw cause;
  }
}

/** Undoes `placeMasks`: shows the caret again and lets the held animations go on. */
export function removeMasks(): void {
  (globalThis as { e2eRemoveMasks?: () => void }).e2eRemoveMasks?.();
}
