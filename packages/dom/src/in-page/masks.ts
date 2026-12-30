/**
 * Holds the document and each shadow root in it still for a screenshot: hides
 * the text caret and stops animations. A finite one jumps to its end. An
 * endless one is drawn without the animation: a CSS one is cancelled, so the
 * page sees `animationcancel` and not `animationend`, and any other holds
 * before its start and delay. A scroll-driven one keeps the progress its
 * scroller gives it. `removeMasks` lets an endless one go on from where it
 * was, still under the page's `animation-play-state`.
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
  const cssPlayState = (animation: Animation): string | undefined => {
    const { effect } = animation;
    if (typeof CSSAnimation !== 'function' || !(animation instanceof CSSAnimation) || !(effect instanceof KeyframeEffect) || effect.target === null) return undefined;
    const style = getComputedStyle(effect.target, effect.pseudoElement);
    let box: Element | null = effect.target;
    while (box !== null && getComputedStyle(box).display === 'contents') box = box.assignedSlot ?? box.parentElement ?? (box.parentNode instanceof ShadowRoot ? box.parentNode.host : null);
    if (style.display === 'none' || (box !== null && !box.checkVisibility())) return undefined;
    const index = style.animationName.split(', ').lastIndexOf(animation.animationName);
    const states = style.animationPlayState.split(', ');
    return index < 0 ? undefined : states[index % states.length];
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

  const held: { readonly animation: Animation; readonly time: CSSNumberish | null; readonly rate: number; readonly fill?: { readonly effect: AnimationEffect; readonly mode: FillMode }; readonly cancelled?: { readonly state: string; readonly paused: boolean } }[] = [];
  const inline: { readonly element: Element; readonly style: CSSStyleDeclaration; readonly value: string; readonly text: string; readonly written: string | null }[] = [];
  const undo = (): void => {
    for (const root of adopted) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((sheet) => sheet !== caret);
    for (const { element, style, value, text, written } of inline) {
      const untouched = rawGetAttribute.call(element, 'style') === written;
      if (style.getPropertyValue('caret-color') === 'transparent' && style.getPropertyPriority('caret-color') === 'important') style.setProperty('caret-color', value, 'important');
      if (untouched && rawGetAttribute.call(element, 'style') !== text) rawSetAttribute.call(element, 'style', text);
    }
    for (const { animation, time, rate, fill, cancelled } of held) {
      try {
        if (fill !== undefined) fill.effect.updateTiming({ fill: fill.mode });
        animation.playbackRate = rate;
        if (cancelled === undefined) {
          if (time !== null) animation.currentTime = time;
        } else if (time !== null) {
          const state = cssPlayState(animation);
          if (state === undefined) continue;
          const now = animation.timeline?.currentTime ?? null;
          const scripted = animation.playState === 'idle' ? cancelled.paused : animation.playState === 'paused';
          if ((state === cancelled.state ? scripted : state === 'paused') || now === null) animation.currentTime = time;
          else animation.startTime = Number(now) - Number(time) / rate;
        }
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
          const state = time === null ? undefined : cssPlayState(animation);
          if (state !== undefined) {
            held.push({ animation, time, rate: animation.playbackRate, cancelled: { state, paused: animation.playState === 'paused' } });
            animation.cancel();
            continue;
          }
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
