/**
 * One tab of an attempt: a top-level browsing context with its keyboard and
 * mouse, and the node ids reads minted in it and in its frames. Ids live in
 * the page (`read-semantics.ts` stamps each element and keeps it in a
 * registry); the tab only remembers which browsing context, the tab's own
 * document or a frame's, holds each one.
 */

import { frameGone, stale } from './errors.ts';
import { Keyboard, Mouse } from './input.ts';
import type { NodeOps } from './in-page/node-ops.ts';
import { focusedFrame, pageCall, type PageLibrary } from './page-lib.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** Nested frame depth a read enters, and focus is followed to; deeper frames stay boundary nodes. */
export const MAX_FRAME_DEPTH = 4;

/** The id of every observation's root: the tab's document element, stable across reads and navigations. */
export const ROOT_ID = 'root';

/** Where one node lives: the browsing context whose document holds it, and its id in that document's registry. */
export interface NodeHome {
  readonly tab: Tab;
  readonly context: string;
  readonly pageId: string;
}

/** A frame's browsing context: the context its iframe element is in, and the selector that finds the element there. */
interface FrameLink {
  readonly parent: string;
  readonly selector: string;
}

export class Tab {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  /** Set once the browser says the tab closed. */
  closed = false;
  /** The page id of the document element the root id stands for, from the newest read. */
  rootPageId: string | undefined;
  private readonly homes = new Map<string, string>();
  private readonly frames = new Map<string, FrameLink>();
  /** Browsing contexts of the frames inside the tab, at any depth, as the browser reported them created. */
  private readonly frameContexts = new Set<string>();
  private turn: Promise<unknown> = Promise.resolve();
  /** How many navigations the engine is making in the tab right now. */
  private engineNavigations = 0;
  /** The newest navigation that started while the engine navigated: its own, which the step that asked for it tells. */
  private ownNavigation: string | undefined;

  constructor(
    readonly connection: BidiConnection,
    readonly context: string,
  ) {
    this.keyboard = new Keyboard(connection, () => this.context);
    this.mouse = new Mouse(connection, () => this.context);
  }

  /** Runs `work` after every earlier piece of work on this tab: one gesture at a time. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turn.then(work, work);
    this.turn = run.catch(() => undefined);
    return run;
  }

  /** Runs one library entry in this tab's document. */
  call<K extends Exclude<keyof PageLibrary, 'read' | 'focusedFrame'>>(name: K, ...args: Parameters<PageLibrary[K]>): Promise<ReturnType<PageLibrary[K]>> {
    return pageCall(this.connection, this.context, name, ...args);
  }

  /**
   * Runs one node operation on the element that holds keyboard focus, in
   * whichever document holds it: the tab's, or a frame's when focus went into
   * an iframe. Null when nothing holds focus, or the frame that held it went
   * away under the call.
   */
  async focused<K extends keyof NodeOps>(name: K, ...args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]> | null> {
    let context = this.context;
    try {
      for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
        const inner = await focusedFrame(this.connection, context);
        // The page answers with a window of its choosing, so only a frame the browser reported inside this tab is followed.
        if (inner === null || !this.holds(inner)) break;
        context = inner;
      }
      return (await pageCall(this.connection, context, 'focused', name, args)) as ReturnType<NodeOps[K]> | null;
    } catch (cause) {
      // A frame that navigated or was removed answers `no such frame`, which for the tab's own document means the tab closed.
      if (context !== this.context && frameGone(cause)) return null;
      throw cause;
    }
  }

  /** Records the browsing context a read found each id in. */
  remember(context: string, ids: readonly string[]): void {
    for (const id of ids) this.homes.set(id, context);
  }

  /** Records a frame's browsing context and how its iframe is found again. */
  linkFrame(child: string, parent: string, selector: string): void {
    this.frames.set(child, { parent, selector });
  }

  /** Records a frame the browser created inside the tab. */
  addFrame(context: string): void {
    this.frameContexts.add(context);
  }

  /** Forgets a frame the browser destroyed. */
  dropFrame(context: string): void {
    this.frameContexts.delete(context);
    this.frames.delete(context);
  }

  /** Whether a browsing context is the tab's own or a frame's inside it. */
  holds(context: string): boolean {
    return context === this.context || this.frameContexts.has(context) || this.frames.has(context);
  }

  /** Whether an id was minted in this tab. */
  owns(id: string): boolean {
    return id === ROOT_ID || this.homes.has(id);
  }

  /** Runs a navigation the engine makes in the tab, so the trace leaves it to the step that asked for it. */
  async navigating<T>(work: () => Promise<T>): Promise<T> {
    this.engineNavigations += 1;
    try {
      return await work();
    } finally {
      this.engineNavigations -= 1;
    }
  }

  /** Takes a navigation that started in the tab's own document. */
  navigationStarted(navigation: string | null): void {
    if (navigation !== null && this.engineNavigations > 0) this.ownNavigation = navigation;
  }

  /**
   * Takes a load of the tab's own document, and answers whether the app made
   * it on its own to a place worth telling: not a navigation the engine made,
   * and not a blank or `data:` document.
   */
  loaded(navigation: string | null, url: string): boolean {
    if (navigation !== null && navigation === this.ownNavigation) {
      this.ownNavigation = undefined;
      return false;
    }
    if (this.engineNavigations > 0) return false;
    return url !== '' && url !== 'about:blank' && !url.startsWith('data:');
  }

  /** Where a node of this tab lives; stale when no read of this tab listed it. */
  home(id: string): NodeHome {
    if (id === ROOT_ID) {
      if (this.rootPageId === undefined) throw stale('the page has not been read yet');
      return { tab: this, context: this.context, pageId: this.rootPageId };
    }
    const context = this.homes.get(id);
    if (context === undefined) throw stale(`node ${id} is not in this tab`);
    return { tab: this, context, pageId: id };
  }

  /** Runs one node operation on a node of this tab. */
  op<K extends keyof NodeOps>(home: NodeHome, name: K, ...args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
    return pageCall(this.connection, home.context, 'op', home.pageId, name, args) as Promise<ReturnType<NodeOps[K]>>;
  }

  /**
   * Where a browsing context's viewport sits in the tab's: the sum of the
   * content boxes of the iframes between them, measured now. With `point`
   * (in the context's own viewport), `hit` says whether a click there reaches
   * every iframe on the way: each shown and uncovered. Undefined when a frame
   * on the way is gone.
   */
  async offsetOf(context: string, point?: { readonly x: number; readonly y: number }): Promise<{ x: number; y: number; hit: boolean } | undefined> {
    let x = 0;
    let y = 0;
    let hit = true;
    for (let at = context; at !== this.context; ) {
      const link = this.frames.get(at);
      if (link === undefined) return undefined;
      const box = await pageCall(this.connection, link.parent, 'frameBox', link.selector, ...(point === undefined ? [] : [point.x + x, point.y + y]));
      if (box === null) return undefined;
      hit &&= box.hit;
      x += box.x;
      y += box.y;
      at = link.parent;
    }
    return { x, y, hit };
  }

  /** Forgets every id: the tab's documents were replaced, or the tab closed. */
  forget(): void {
    this.homes.clear();
    this.frames.clear();
    this.frameContexts.clear();
    this.rootPageId = undefined;
  }
}
