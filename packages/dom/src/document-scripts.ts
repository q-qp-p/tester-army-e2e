/**
 * Where the init script below records closed shadow roots, keyed by host, and
 * where the in-page reader looks for them. The reader is serialized into the
 * page and cannot import this constant, so the literal is repeated inside it;
 * the two must agree.
 *
 * The record is a `WeakMap` from host to root with one own property beside
 * the map: `count`, the number of closed roots the document has attached. It
 * lets a selector engine answer for a document without closed roots without
 * walking it.
 */
export const CLOSED_SHADOW_ROOTS_KEY = 'e2e.closedShadowRoots';

/**
 * Init script that keeps every closed shadow root reachable for the
 * reader. A closed root hides its tree from `element.shadowRoot`, so a checkout
 * button a third-party widget renders that way is on screen for a person yet
 * absent from the walk. `attachShadow` is the one way a script creates such a
 * root; wrapping it before any page script runs records host and root in a
 * WeakMap under a well-known symbol, which the reader consults where it reads
 * `shadowRoot`, and counts the roots attached so far. The map is keyed by the
 * host element and never enumerated, so it holds nothing alive and changes
 * nothing the page can observe about the root itself. Declarative
 * `<template shadowrootmode="closed">` roots are parsed rather than attached
 * and stay out of reach.
 */
export const CLOSED_SHADOW_ROOTS_INIT_SCRIPT = `(() => {
  const key = Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)});
  if (Object.prototype.hasOwnProperty.call(globalThis, key)) return;
  const roots = new WeakMap();
  Object.defineProperty(roots, 'count', { value: 0, enumerable: false, configurable: false, writable: true });
  Object.defineProperty(globalThis, key, { value: roots, enumerable: false, configurable: false, writable: false });
  const attachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attachShadow.call(this, init);
    if (root.mode === 'closed') {
      roots.set(this, root);
      roots.count += 1;
    }
    return root;
  };
})();`;

const MODAL_ORDER_KEY = 'e2e.modalDialogOrder';

const HAS_ONCLICK_KEY = 'e2e.hasOnclick';

const HAS_CUSTOM_FOCUS_KEY = 'e2e.hasCustomFocus';

const ISOLATED_READER_KEY = 'e2e.isolatedReader';

/**
 * Init script that numbers each opening of a dialog that
 * `showModal()` has shown: a `WeakMap` from dialog to the count of openings
 * so far, under a well-known symbol, so the highest number among the open
 * modal dialogs is the one on top. Such a dialog can open again without
 * `showModal()` (a `show-modal` command), so the first `showModal()` call
 * also listens for the dialog's `beforetoggle` to `open`, which every
 * opening fires before it happens, and numbers it there; a browser that fires
 * none on a dialog is numbered by the call itself. A call on a dialog already
 * open records nothing: on a modal one it changes nothing, and on one shown
 * without a modal it throws, as it does on a dialog that is not connected. A
 * dialog no `showModal()` call has seen gets no number, and the reader reads
 * the order as unknown. Keyed by the dialog and never enumerated, so it holds
 * nothing alive. A browser without `showModal` gets no record, and the reader
 * goes by focus alone.
 */
export const MODAL_ORDER_INIT_SCRIPT = `(() => {
  const key = Symbol.for(${JSON.stringify(MODAL_ORDER_KEY)});
  if (Object.prototype.hasOwnProperty.call(globalThis, key)) return;
  if (typeof HTMLDialogElement === 'undefined' || typeof HTMLDialogElement.prototype.showModal !== 'function') return;
  const order = new WeakMap();
  const watched = new WeakSet();
  const pending = [];
  let opened = 0;
  Object.defineProperty(globalThis, key, { value: order, enumerable: false, configurable: false, writable: false });
  const listen = EventTarget.prototype.addEventListener;
  const number = (dialog) => {
    opened += 1;
    order.set(dialog, opened);
  };
  const flushPending = () => {
    for (let i = 0; i < pending.length; ) {
      const dialog = pending[i];
      if (dialog.open) {
        pending.splice(i, 1);
        number(dialog);
      } else {
        i += 1;
      }
    }
  };
  const showModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () {
    const dialog = this;
    if (!watched.has(dialog)) {
      watched.add(dialog);
      listen.call(dialog, 'beforetoggle', (event) => {
        if (event.newState === 'open') {
          flushPending();
          if (!pending.includes(dialog)) number(dialog);
        }
      });
    }
    const opens = !dialog.open;
    flushPending();
    const tracked = opens && !pending.includes(dialog);
    if (tracked) pending.push(dialog);
    try {
      return showModal.call(dialog);
    } finally {
      flushPending();
      if (tracked) {
        const idx = pending.indexOf(dialog);
        if (idx !== -1) pending.splice(idx, 1);
      }
    }
  };
})();`;

/** Every script the reader depends on, in the order a document runs them. */
export const READER_INIT_SCRIPTS: readonly string[] = [CLOSED_SHADOW_ROOTS_INIT_SCRIPT, MODAL_ORDER_INIT_SCRIPT];

/** The scripts that keep the reader's record for an engine that reads from an isolated world. */
export interface IsolatedReaderScripts {
  /** Runs in the engine's isolated world, before `hook`, and keeps the record. */
  readonly receiver: string;
  /** Runs in the page's main world, and tells `receiver` what the page does there. */
  readonly hook: string;
  /** Runs in the isolated world after a paused page resumes, so that `receiver` gets what it could not hear. */
  readonly replay: string;
}

/**
 * What `READER_INIT_SCRIPTS` records, kept in an isolated world the page
 * cannot reach. The page calls `attachShadow` and `showModal` in its own
 * world, so `hook` wraps them there and announces each closed root and each
 * `showModal()` call, and `receiver` keeps the same two records under the same
 * well-known symbols in the isolated world. A handler the page assigns to
 * `onclick` reads as `null` from any other world, so `receiver` publishes a
 * function that asks `hook` whether an element has one, and `hook` reads the
 * property through the browser's own getter. An accessor the page put in its
 * place never runs, so it is not handed an element from a closed root. A
 * `focus()` the page defines on an element or its class is hidden the same way,
 * so `receiver` publishes a second function that asks `hook` whether there is
 * one, and `hook` looks for the property without reading it.
 *
 * An event is the one thing that carries a node between worlds: `hook`
 * dispatches a `FocusEvent` whose `relatedTarget` is that node.
 * It goes to `visualViewport`, since `document.open()` drops the listeners on
 * the window and the document, and on WebKit also on `performance`, which
 * WebKit replaces as well when a popup loads its first page in the window it
 * opened with. `channel` prefixes the event types and has to be unguessable,
 * so that no page listens in. The channel assumes the browser engine does not
 * retarget `FocusEvent.relatedTarget` when dispatching a `ShadowRoot` on
 * `visualViewport`; Chromium, Firefox, WebKit, and Lightpanda do not.
 *
 * Both can run again on a document that has them, on another channel too: the
 * first `receiver` keeps the records, and a later one only answers for its
 * channel, so the `hook` that asks there leaves the page as it is. The records
 * appear only once `hook` reports its wrappers in place, so a missing record
 * means closed roots go untracked.
 *
 * A page paused at its start runs scripts but no event listeners, so `hook`
 * keeps each announcement `receiver` did not acknowledge, and `replay` has
 * them sent again. No listener can number a dialog as it opens there, so
 * `hook` announces the openings themselves, in order.
 */
export function isolatedReaderScripts(channel: string): IsolatedReaderScripts {
  return {
    receiver: `((channel) => {
  const publish = (key, value) => Object.defineProperty(globalThis, Symbol.for(key), { value, enumerable: false, configurable: false, writable: false });
  const on = (kind, receive) => visualViewport.addEventListener(channel + kind, (event) => {
    event.preventDefault();
    receive?.(event.relatedTarget);
  });
  const channels = globalThis[Symbol.for(${JSON.stringify(ISOLATED_READER_KEY)})];
  if (channels !== undefined) {
    if (!channels.has(channel)) on(':hooked');
    channels.add(channel);
    return;
  }
  publish(${JSON.stringify(ISOLATED_READER_KEY)}, new Set([channel]));
  const roots = new WeakMap();
  Object.defineProperty(roots, 'count', { value: 0, enumerable: false, configurable: false, writable: true });
  on(':closed-root', (root) => {
    if (!(root instanceof ShadowRoot)) return;
    roots.set(root.host, root);
    roots.count += 1;
  });
  const order = new WeakMap();
  const watched = new WeakSet();
  const pending = [];
  const calls = [];
  let opened = 0;
  const number = (dialog) => {
    opened += 1;
    order.set(dialog, opened);
  };
  const flushPending = () => {
    for (let i = 0; i < pending.length; ) {
      const dialog = pending[i];
      if (dialog.open) {
        pending.splice(i, 1);
        number(dialog);
      } else {
        i += 1;
      }
    }
  };
  const watch = (dialog) => {
    if (watched.has(dialog)) return;
    watched.add(dialog);
    dialog.addEventListener('beforetoggle', (event) => {
      if (event.newState === 'open') {
        flushPending();
        if (!pending.includes(dialog)) number(dialog);
      }
    });
  };
  on(':show-modal', (dialog) => {
    if (!(dialog instanceof HTMLDialogElement)) return;
    watch(dialog);
    const opens = !dialog.open;
    flushPending();
    const tracked = opens && !pending.includes(dialog);
    if (tracked) pending.push(dialog);
    calls.push(tracked);
  });
  on(':modal-shown', (dialog) => {
    if (!(dialog instanceof HTMLDialogElement)) return;
    flushPending();
    if (calls.pop() === true && pending.includes(dialog)) pending.splice(pending.indexOf(dialog), 1);
  });
  on(':modal-opened', (dialog) => {
    if (!(dialog instanceof HTMLDialogElement)) return;
    watch(dialog);
    number(dialog);
  });
  const hasOnclick = (el) => !visualViewport.dispatchEvent(new FocusEvent(channel + ':onclick', { cancelable: true, relatedTarget: el }));
  const hasCustomFocus = (el) => !visualViewport.dispatchEvent(new FocusEvent(channel + ':custom-focus', { cancelable: true, relatedTarget: el }));
  on(':ready', () => {
    publish(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)}, roots);
    publish(${JSON.stringify(HAS_ONCLICK_KEY)}, hasOnclick);
    publish(${JSON.stringify(HAS_CUSTOM_FOCUS_KEY)}, hasCustomFocus);
    if (typeof HTMLDialogElement === 'function' && typeof HTMLDialogElement.prototype.showModal === 'function') {
      publish(${JSON.stringify(MODAL_ORDER_KEY)}, order);
    }
  });
})(${JSON.stringify(channel)});`,
    hook: `((channel) => {
  const { visualViewport, FocusEvent, Element, ShadowRoot, HTMLElement, HTMLDialogElement, EventTarget, Event, Reflect, Object } = globalThis;
  const { apply, getPrototypeOf } = Reflect;
  const { getOwnPropertyDescriptor } = Object;
  const { addEventListener, dispatchEvent } = EventTarget.prototype;
  const { preventDefault } = Event.prototype;
  const relatedTargetOf = getOwnPropertyDescriptor(FocusEvent.prototype, 'relatedTarget').get;
  const htmlProto = HTMLElement.prototype;
  const onclickOf = getOwnPropertyDescriptor(htmlProto, 'onclick').get;
  const heard = (kind, relatedTarget) =>
    !apply(dispatchEvent, visualViewport, [new FocusEvent(channel + kind, { __proto__: null, cancelable: true, relatedTarget })]);
  if (heard(':hooked', null)) return;
  let first;
  let last;
  const drain = () => {
    while (first !== undefined && heard(first.kind, first.node)) first = first.next;
    if (first === undefined) last = undefined;
  };
  const heardInOrder = (kind, node) => {
    drain();
    return first === undefined && heard(kind, node);
  };
  const announce = (kind, node = null) => {
    if (heardInOrder(kind, node)) return;
    const missed = { __proto__: null, kind, node, next: undefined };
    if (first === undefined) first = missed;
    else last.next = missed;
    last = missed;
  };
  apply(addEventListener, visualViewport, [channel + ':hooked', (event) => {
    apply(preventDefault, event, []);
    drain();
  }]);
  apply(addEventListener, visualViewport, [channel + ':onclick', (event) => {
    const target = apply(relatedTargetOf, event, []);
    try {
      if (apply(onclickOf, target, []) !== null) apply(preventDefault, event, []);
    } catch {}
  }]);
  apply(addEventListener, visualViewport, [channel + ':custom-focus', (event) => {
    const target = apply(relatedTargetOf, event, []);
    if (target === null) return;
    try {
      for (let obj = target; obj !== null && obj !== htmlProto; obj = getPrototypeOf(obj)) {
        if (getOwnPropertyDescriptor(obj, 'focus') !== undefined) {
          apply(preventDefault, event, []);
          return;
        }
      }
    } catch {}
  }]);
  const { attachShadow } = Element.prototype;
  const modeOf = getOwnPropertyDescriptor(ShadowRoot.prototype, 'mode').get;
  Element.prototype.attachShadow = function (init) {
    const root = apply(attachShadow, this, arguments);
    if (apply(modeOf, root, []) === 'closed') announce(':closed-root', root);
    return root;
  };
  if (typeof HTMLDialogElement === 'function' && typeof HTMLDialogElement.prototype.showModal === 'function') {
    const { showModal } = HTMLDialogElement.prototype;
    const openOf = getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'open').get;
    const isOpen = (dialog) => apply(openOf, dialog, []);
    let opening;
    const announceOpened = (call) => {
      if (call === undefined) return;
      announceOpened(call.outer);
      if (call.announced || !isOpen(call.dialog)) return;
      call.announced = true;
      announce(':modal-opened', call.dialog);
    };
    HTMLDialogElement.prototype.showModal = function () {
      let wasOpen;
      try {
        wasOpen = isOpen(this);
      } catch {
        return apply(showModal, this, arguments);
      }
      if (heardInOrder(':show-modal', this)) {
        try {
          return apply(showModal, this, arguments);
        } finally {
          announce(':modal-shown', this);
        }
      }
      announceOpened(opening);
      const outer = opening;
      opening = { __proto__: null, dialog: this, outer, announced: wasOpen };
      try {
        return apply(showModal, this, arguments);
      } finally {
        announceOpened(opening);
        opening = outer;
      }
    };
  }
  announce(':ready');
})(${JSON.stringify(channel)});`,
    replay: `visualViewport.dispatchEvent(new Event(${JSON.stringify(`${channel}:hooked`)}, { cancelable: true }));`,
  };
}
