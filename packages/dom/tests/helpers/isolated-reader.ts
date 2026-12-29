import { isolatedReaderScripts } from '../../src/document-scripts.ts';

class FakeShadowRoot extends EventTarget {
  readonly host: FakeElement;
  readonly #mode: string;
  constructor(host: FakeElement, mode: string) {
    super();
    this.host = host;
    this.#mode = mode;
  }
  get mode(): string {
    return this.#mode;
  }
}

class FakeElement extends EventTarget {
  attachShadow(init: { readonly mode: string }): FakeShadowRoot {
    return new FakeShadowRoot(this, init.mode);
  }
}

class FakeFocusEvent extends Event {
  readonly #relatedTarget: unknown;
  constructor(type: string, init: EventInit & { readonly relatedTarget: unknown }) {
    super(type, init);
    this.#relatedTarget = init.relatedTarget;
  }
  get relatedTarget(): unknown {
    return this.#relatedTarget;
  }
}

class PausableViewport extends EventTarget {
  paused = false;
  override dispatchEvent(event: Event): boolean {
    return this.paused || super.dispatchEvent(event);
  }
}

export function isolatedReader(page: Readonly<Record<string, unknown>> = {}) {
  const visualViewport = new PausableViewport();
  const Element = class extends FakeElement {};
  const FocusEvent = class extends FakeFocusEvent {};
  Object.defineProperty(FocusEvent.prototype, 'relatedTarget', Object.getOwnPropertyDescriptor(FakeFocusEvent.prototype, 'relatedTarget')!);
  const HTMLElement = class extends Element {
    #onclick: unknown = null;
    get onclick(): unknown {
      return this.#onclick;
    }
    set onclick(handler: unknown) {
      this.#onclick = typeof handler === 'function' ? handler : null;
    }
  };
  const shared = { visualViewport, FocusEvent, EventTarget: PausableViewport, Element, HTMLElement, ShadowRoot: FakeShadowRoot, HTMLDialogElement: undefined, ...page };
  const main: object = { ...shared, Event, Reflect, Object };
  const isolated: object = { ...shared };
  const run = (world: object, source: string) => void new Function('globalThis', `with (globalThis) { ${source} }`)(world);
  const receive = (channel = 'channel') => run(isolated, isolatedReaderScripts(channel).receiver);
  const hook = (channel = 'channel') => run(main, isolatedReaderScripts(channel).hook);
  return {
    isolated,
    visualViewport,
    Element,
    HTMLElement,
    FocusEvent,
    receive,
    install: (channel?: string) => {
      receive(channel);
      hook(channel);
    },
    replay: () => run(isolated, isolatedReaderScripts('channel').replay),
  };
}
