/**
 * Reading a tab: one in-page read per document, the tab's and each frame's
 * it enters, stitched into one tree whose boxes are all in the tab's
 * viewport, as the web engine stitches them (`packages/web/src/observation.ts`).
 * `observe` reads the observation projection and enters frames on the app's
 * site; `locate` reads every element with the single-node projection and
 * resolves the expression over that tree with core's resolver, entering a
 * frame only for a `frame` expression.
 */

import {
  EngineError,
  expressionSelectors,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  resolveExpression,
  sameSite,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { isGone, stale, unsupported } from './errors.ts';
import { SECURE_FIELD_SELECTOR, type RawNodeData, type RawObservedNode } from './in-page/read-types.ts';
import { pageRead, type ReadAnswer, type ReadOptions } from './page-lib.ts';
import { ROOT_ID, type Tab } from './tab.ts';
import { BidiClosedError, BidiError } from './protocol/connection.ts';

/** The most nodes one observation lists, across its documents, as the web engine caps it. */
const MAX_OBSERVED_NODES = 3_000;
/** The most elements one locate reads, across its documents. */
const MAX_LOCATE_NODES = 50_000;
/** Nested frame depth a read enters; deeper frames stay boundary nodes. */
const MAX_FRAME_DEPTH = 4;

/** What a read needs beside the tab. */
export interface ReadContext {
  readonly testIdAttribute: string;
  /** The app's site; a frame off it stays a boundary node in an observation. Undefined admits no child frame but blank ones. */
  readonly site: string | undefined;
  /** Reserves `count` ids for a read and returns the first. */
  reserveIds(count: number): number;
}

type Rect = NonNullable<SemanticNode['rect']>;

/** One document read and stitched. */
interface Captured {
  readonly tree: SemanticNode;
  readonly nodeCount: number;
  readonly truncated: boolean;
  /** The main document's read, for its location and viewport. */
  readonly answer: ReadAnswer;
  /** Ids each selector matched, across every document read. */
  readonly selected: Map<string, Set<string>>;
  /** The browsing context each node's document is, so a selector answers within one document. */
  readonly documentOf: Map<string, string>;
  /** The browsing context of the document each entered iframe node shows. */
  readonly frameContexts: Map<string, string>;
}

interface Walk {
  readonly tab: Tab;
  readonly context: ReadContext;
  readonly mode: 'tree' | 'all';
  /** Whether a frame is entered: in an observation, frames on the site; in a locate, only when the expression has a frame. */
  readonly enterFrames: boolean;
  readonly selectors: readonly string[];
  readonly deadline: number;
}

/** Reads the tab's document and the frames the walk enters. */
/**
 * Whether a frame's read failed because the frame navigated or went away:
 * the browser's `no such frame`, or a call a navigation overtook. A session
 * or connection failure is not one, even when its message names a target.
 */
function frameGone(cause: unknown): boolean {
  return (cause instanceof BidiError && cause.error === 'no such frame') || isGone(cause);
}

async function capture(walk: Walk, browsingContext: string, framePath: readonly string[], budget: number): Promise<Captured> {
  const options: ReadOptions = {
    testIdAttribute: walk.context.testIdAttribute,
    secureFieldSelector: SECURE_FIELD_SELECTOR,
    mode:
      walk.mode === 'tree'
        ? { kind: 'tree', maxNodes: budget, idSeed: walk.context.reserveIds(budget), nameLimit: OBSERVED_NAME_LIMIT, textLimit: OBSERVED_TEXT_LIMIT }
        : { kind: 'all', maxNodes: budget, idSeed: walk.context.reserveIds(budget) },
  };
  const answer = await pageRead(walk.tab.connection, browsingContext, options, walk.selectors);
  const invalid = Object.entries(answer.invalid)[0];
  if (invalid !== undefined) throw new EngineError('INVALID_STATE', `the selector ${JSON.stringify(invalid[0])} is not one the page can read: ${invalid[1]}`, { retryable: false });
  const { nodes } = answer;
  const ids = [...answer.ids];
  if (!Array.isArray(ids) || ids.length !== nodes.length || nodes.length === 0) throw stale('the page had no document to read');
  walk.tab.remember(browsingContext, ids);
  if (framePath.length === 0) {
    walk.tab.rootPageId = ids[0];
    ids[0] = ROOT_ID;
  }
  const selected = new Map<string, Set<string>>();
  for (const [selector, matched] of Object.entries(answer.selected)) selected.set(selector, new Set(matched.map((id) => (framePath.length === 0 && id === walk.tab.rootPageId ? ROOT_ID : id))));
  const documentOf = new Map<string, string>(ids.map((id) => [id, browsingContext]));
  const frameContexts = new Map<string, string>();
  let nodeCount = nodes.length;
  let truncated = answer.truncated;
  const children = new Map<number, { tree: SemanticNode; inset: Rect }>();
  for (let index = 0; index < nodes.length; index += 1) {
    const raw = nodes[index]!;
    if (raw.frameSelector === undefined || raw.frame === undefined || raw.frameInset === undefined) continue;
    const child = answer.frames[raw.frame];
    if (child === null || child === undefined) continue;
    walk.tab.linkFrame(child, browsingContext, raw.frameSelector);
    if (!walk.enterFrames) continue;
    if (walk.mode === 'tree') {
      // Only a frame that is gone leaves the tree incomplete; a dead connection or another protocol failure fails the read.
      const url = await frameUrl(walk.tab, child).catch((cause: unknown) => {
        if (cause instanceof BidiError && cause.error === 'no such frame') return undefined;
        throw cause;
      });
      if (url === undefined) {
        // As below: a frame that closed under the read leaves the tree incomplete.
        truncated = true;
        continue;
      }
      if (!isOnSiteFrame(url, walk.context.site)) continue;
    }
    if (framePath.length >= MAX_FRAME_DEPTH || budget - nodeCount <= 0 || Date.now() >= walk.deadline) {
      truncated = true;
      continue;
    }
    let read: Captured;
    try {
      read = await capture(walk, child, [...framePath, raw.frameSelector], budget - nodeCount);
    } catch (cause) {
      // Only a frame that navigated or closed under the read leaves the tree incomplete, not wrong; a lost connection or any other failure fails the read at any depth.
      if (cause instanceof BidiClosedError || !frameGone(cause)) throw cause;
      truncated = true;
      continue;
    }
    // The frame can navigate between the URL check and the read, and a read answers for the document it found: an off-site one stays a boundary.
    if (walk.mode === 'tree' && !isOnSiteFrame(read.answer.href, walk.context.site)) continue;
    // A hidden iframe renders nothing of its document, which reads its own nodes as visible all the same.
    children.set(index, { tree: raw.states.hidden ? hideTree(read.tree) : read.tree, inset: raw.frameInset });
    frameContexts.set(ids[index]!, child);
    for (const [id, document] of read.documentOf) documentOf.set(id, document);
    for (const [id, document] of read.frameContexts) frameContexts.set(id, document);
    nodeCount += read.nodeCount;
    truncated ||= read.truncated;
    for (const [selector, matched] of read.selected) {
      const into = selected.get(selector) ?? new Set();
      for (const id of matched) into.add(id);
      selected.set(selector, into);
    }
  }
  return { tree: assembleTree(nodes, ids, framePath, children), nodeCount, truncated, answer, selected, documentOf, frameContexts };
}

/** The tree with no boxes: the document of a frame that has none. */
function unplaced(node: SemanticNode): SemanticNode {
  const { rect: _rect, origin: _origin, ...rest } = node;
  return { ...rest, ...(node.children === undefined ? {} : { children: node.children.map(unplaced) }) };
}

/** The tree with every node hidden: the document of a frame that is itself hidden. */
function hideTree(node: SemanticNode): SemanticNode {
  return { ...node, states: { ...node.states, hidden: true }, ...(node.children === undefined ? {} : { children: node.children.map(hideTree) }) };
}

/** The URL a frame's browsing context shows, as the browser reports it. */
async function frameUrl(tab: Tab, context: string): Promise<string> {
  const { contexts } = await tab.connection.send('browsingContext.getTree', { root: context, maxDepth: 0 });
  return contexts[0]?.url ?? '';
}

/**
 * Whether a frame's document is on the app's site. `about:blank` and
 * `srcdoc` documents inherit their parent's origin; a `data:` document has an
 * opaque one and is not admitted.
 */
function isOnSiteFrame(url: string, site: string | undefined): boolean {
  if (url === '' || url === 'about:blank' || url === 'about:srcdoc') return true;
  if (site === undefined) return false;
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  return protocol !== 'data:' && sameSite(url, site);
}

/** Reads the tab for an observation. */
export async function observeTab(tab: Tab, context: ReadContext, deadline: number, tabs?: EngineSnapshot['tabs']): Promise<EngineSnapshot> {
  const read = await capture({ tab, context, mode: 'tree', enterFrames: true, selectors: [], deadline }, tab.context, [], MAX_OBSERVED_NODES);
  return {
    location: read.answer.href,
    root: read.tree,
    viewport: read.answer.viewport,
    ...(read.truncated ? { truncated: true } : {}),
    ...(tabs === undefined ? {} : { tabs }),
  };
}

/** Whether an expression has a `frame` part anywhere. */
function hasFrame(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'frame':
      return true;
    case 'query':
      return expression.scope !== undefined && hasFrame(expression.scope);
    case 'filter':
      return hasFrame(expression.source) || (expression.has !== undefined && hasFrame(expression.has)) || (expression.hasNot !== undefined && hasFrame(expression.hasNot));
    case 'index':
      return hasFrame(expression.source);
    case 'union':
      return hasFrame(expression.left) || hasFrame(expression.right);
    case 'selector':
      return false;
  }
}

/**
 * Every selector the expression names, a `frame` part's own and those of the
 * parts inside it, which core's `expressionSelectors` does not enter: a
 * locate queries them all in one read of each document.
 */
function frameSelectors(expression: LocatorExpression, into: Set<string>): Set<string> {
  switch (expression.kind) {
    case 'frame':
      into.add(expression.selector);
      frameSelectors(expression.source, into);
      break;
    case 'query':
      if (expression.scope !== undefined) frameSelectors(expression.scope, into);
      break;
    case 'filter':
      frameSelectors(expression.source, into);
      if (expression.has !== undefined) frameSelectors(expression.has, into);
      if (expression.hasNot !== undefined) frameSelectors(expression.hasNot, into);
      break;
    case 'index':
      frameSelectors(expression.source, into);
      break;
    case 'union':
      frameSelectors(expression.left, into);
      frameSelectors(expression.right, into);
      break;
    case 'selector':
      into.add(expression.selector);
      break;
  }
  return into;
}

/**
 * The frame selectors along an expression, outermost first, as the web
 * engine reads them: an `or()` whose sides go through different frames is
 * refused before anything is read, since no document holds both.
 */
function framesAlong(expression: LocatorExpression): readonly string[] {
  switch (expression.kind) {
    case 'union': {
      const left = framesAlong(expression.left);
      const right = framesAlong(expression.right);
      if (left.length !== right.length || left.some((selector, index) => selector !== right[index])) throw unsupported('locator.or requires both branches in the same document');
      return left;
    }
    case 'query':
      return expression.scope === undefined ? [] : framesAlong(expression.scope);
    case 'filter':
    case 'index':
      return framesAlong(expression.source);
    case 'selector':
      return [];
    case 'frame':
      return [expression.selector, ...framesAlong(expression.source)];
  }
}

/** A selector name no page selector can be: it stands for one `frame` part's matches. */
const FRAME_MARK = '\u0000frame:';

/**
 * Resolves an expression in the tab. Every element is read once, every
 * selector queried in the same pass, and core's resolver answers over that
 * tree. A `frame` part is resolved first, by finding its iframes and
 * resolving its source among their documents' nodes, and stands in the
 * expression as a selector whose matches are those nodes.
 */
export async function locateInTab(tab: Tab, context: ReadContext, expression: LocatorExpression, deadline: number): Promise<{ readonly nodes: readonly SemanticNode[]; readonly screen: EngineSnapshot }> {
  const framed = hasFrame(expression);
  if (framed) framesAlong(expression);
  const selectors = [...new Set([...expressionSelectors(expression), ...(framed ? frameSelectors(expression, new Set()) : [])])];
  const read = await capture({ tab, context, mode: 'all', enterFrames: framed, selectors, deadline }, tab.context, [], MAX_LOCATE_NODES);
  const order = new Map<string, number>();
  const byId = new Map<string, SemanticNode>();
  const index = (node: SemanticNode): void => {
    order.set(node.ref.id, order.size);
    byId.set(node.ref.id, node);
    for (const child of node.children ?? []) index(child);
  };
  index(read.tree);
  const answers = new Map<string, ReadonlySet<string>>();
  for (const [selector, ids] of read.selected) answers.set(selector, ids);
  const position = (node: SemanticNode): number => order.get(node.ref.id) ?? Number.MAX_SAFE_INTEGER;
  /**
   * A selector's matches among `candidates`, in document order. A selector
   * the test wrote answers within one document, `scope`, as a page query
   * does: never in a frame's document inside it. A frame mark carries the
   * matches already resolved in its frame.
   */
  const answerIn =
    (scope: string) =>
    (selector: string, candidates: readonly SemanticNode[]): readonly SemanticNode[] => {
      const ids = answers.get(selector);
      if (ids === undefined) return [];
      const marked = selector.startsWith(FRAME_MARK);
      return candidates.filter((node) => ids.has(node.ref.id) && (marked || read.documentOf.get(node.ref.id) === scope)).toSorted((a, b) => position(a) - position(b));
    };
  let frames = 0;
  const pruned = new Map<string, readonly SemanticNode[]>();
  /** The nodes of one document only: its tree with every frame's document inside it cut away, as a query of that document sees it. */
  const documentRoots = (scope: string, roots: readonly SemanticNode[]): readonly SemanticNode[] => {
    const known = pruned.get(scope);
    if (known !== undefined) return known;
    const prune = (node: SemanticNode): SemanticNode => {
      const children = node.children?.filter((child) => read.documentOf.get(child.ref.id) === scope).map(prune);
      return children === undefined ? node : { ...node, children };
    };
    const made = roots.map(prune);
    pruned.set(scope, made);
    return made;
  };
  /** The document each mark's matches are in. */
  const markDocuments = new Map<string, string>();
  /** Replaces a part by a mark carrying its matches, which are in `document`. */
  const markOf = (matched: readonly SemanticNode[], document: string): LocatorExpression => {
    frames += 1;
    const mark = `${FRAME_MARK}${frames}`;
    answers.set(mark, new Set(matched.map((node) => node.ref.id)));
    markDocuments.set(mark, document);
    return { kind: 'selector', selector: mark };
  };
  /**
   * The document a rewritten part's matches are in, when a mark at its base
   * says: a locator built on a frame's matches (`getByRole` on it, a filter
   * of it) reads that frame's document. Undefined for a part of the document
   * it sits in, and for a union whose sides are in two documents.
   */
  const documentIn = (part: LocatorExpression): string | undefined => {
    switch (part.kind) {
      case 'selector':
        return markDocuments.get(part.selector);
      case 'filter':
      case 'index':
        return documentIn(part.source);
      case 'union': {
        const left = documentIn(part.left);
        return left === documentIn(part.right) ? left : undefined;
      }
      default:
        return undefined;
    }
  };
  /** Whether a rewritten part joins matches of two documents: no one document can answer a query or filter built on it. */
  const spansDocuments = (part: LocatorExpression, scope: string): boolean => {
    switch (part.kind) {
      case 'union':
        return (documentIn(part.left) ?? scope) !== (documentIn(part.right) ?? scope) || spansDocuments(part.left, scope) || spansDocuments(part.right, scope);
      case 'filter':
      case 'index':
        return spansDocuments(part.source, scope);
      default:
        return false;
    }
  };
  /** Refuses a query or filter on a union of locators in different frames, which Playwright refuses too. */
  const oneDocument = (part: LocatorExpression, scope: string): void => {
    if (spansDocuments(part, scope)) throw unsupported('a locator chained from or() of locators in different frames cannot be resolved: build it in each frame');
  };
  const scopeRoots = new Map<string, readonly SemanticNode[]>([[tab.context, [read.tree]]]);
  /** Rewrites each `frame` part into a marked selector whose matches are its source's, resolved in the iframe's document. */
  const rewrite = (part: LocatorExpression, scope: string): LocatorExpression => {
    switch (part.kind) {
      case 'frame': {
        const iframes = [...(answers.get(part.selector) ?? [])].filter((id) => read.documentOf.get(id) === scope && byId.get(id)?.role !== 'document');
        if (iframes.length === 0) throw new EngineError('FRAME_NOT_FOUND', `no frame matches ${JSON.stringify(part.selector)}`, { retryable: true });
        if (iframes.length > 1) throw new EngineError('FRAME_AMBIGUOUS', `${iframes.length} frames match ${JSON.stringify(part.selector)}`, { retryable: false });
        const iframe = byId.get(iframes[0]!);
        const inner = read.frameContexts.get(iframes[0]!);
        const documents = (iframe?.children ?? []).filter((child) => read.documentOf.get(child.ref.id) === inner && inner !== undefined);
        if (inner === undefined || documents.length === 0) throw new EngineError('FRAME_NOT_FOUND', `the frame ${JSON.stringify(part.selector)} has no document to read yet`, { retryable: true });
        scopeRoots.set(inner, documents);
        const source = rewrite(part.source, inner);
        const within = documentIn(source) ?? inner;
        // Its selectors and queries already answer within this document; a mark of a frame inside it points into that frame's nodes.
        return markOf(resolveExpression(source, documents, { textQuery: 'text', selector: answerIn(within) }), within);
      }
      case 'query': {
        // A role, text, or label query reads one document, as a selector does: never into a frame inside it. Scoped to a frame's matches, it reads that frame's.
        const within = part.scope === undefined ? undefined : rewrite(part.scope, scope);
        if (within !== undefined) oneDocument(within, scope);
        const document = (within === undefined ? undefined : documentIn(within)) ?? scope;
        const query = within === undefined ? part : { ...part, scope: within };
        return markOf(resolveExpression(query, documentRoots(document, scopeRoots.get(document) ?? []), { textQuery: 'text', selector: answerIn(document) }), document);
      }
      case 'filter': {
        const source = rewrite(part.source, scope);
        if (part.has !== undefined || part.hasNot !== undefined) oneDocument(source, scope);
        // `has` and `hasNot` look inside each match, so in the document the matches are in.
        const inside = documentIn(source) ?? scope;
        return {
          ...part,
          source,
          ...(part.has === undefined ? {} : { has: rewrite(part.has, inside) }),
          ...(part.hasNot === undefined ? {} : { hasNot: rewrite(part.hasNot, inside) }),
        };
      }
      case 'index':
        return { ...part, source: rewrite(part.source, scope) };
      case 'union':
        return { ...part, left: rewrite(part.left, scope), right: rewrite(part.right, scope) };
      case 'selector':
        return part;
    }
  };
  const resolved = framed ? rewrite(expression, tab.context) : expression;
  const nodes = resolveExpression(resolved, [read.tree], { textQuery: 'text', selector: answerIn(documentIn(resolved) ?? tab.context) });
  // A read cut at its node cap (or a frame that closed under it) can leave the one match out: no match is not proof of absence, so the locator reads again until its deadline.
  if (read.truncated && nodes.length === 0) throw stale(`the page was read only in part (more than ${MAX_LOCATE_NODES} elements, or a frame that changed under the read), so no match does not show the element is absent`);
  const screen: EngineSnapshot = { location: read.answer.href, root: read.tree, viewport: read.answer.viewport, ...(read.truncated ? { truncated: true } : {}) };
  return { nodes, screen };
}

/**
 * Rebuilds the tree from the depth-first node list. Descendants always
 * follow their parent, so children are complete before a parent is built.
 * Child documents attach under their iframe nodes, placed in its box.
 */
function assembleTree(nodes: readonly RawObservedNode[], ids: readonly string[], framePath: readonly string[], frameChildren: ReadonlyMap<number, { tree: SemanticNode; inset: Rect }>): SemanticNode {
  const childLists: SemanticNode[][] = nodes.map(() => []);
  const built: SemanticNode[] = [];
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const raw = nodes[index]!;
    const embedded = frameChildren.get(index);
    // Children were appended last first, so one reverse puts them in document order: prepending each would move every sibling of a wide list again.
    const children = childLists[index]!.toReversed();
    if (embedded !== undefined && raw.rect !== null) {
      const box = { x: raw.rect.x + embedded.inset.x, y: raw.rect.y + embedded.inset.y, width: embedded.inset.width, height: embedded.inset.height };
      children.unshift(placeInFrame(embedded.tree, box));
    } else if (embedded !== undefined) {
      // An iframe with no box (display: none) still holds its document, every node of it hidden and nowhere on screen.
      children.unshift(hideTree(unplaced(embedded.tree)));
    }
    const node = toSemanticNode(ids[index]!, raw, children, framePath);
    built[index] = node;
    if (raw.parent >= 0) childLists[raw.parent]!.push(node);
  }
  return built[0]!;
}

/** The tree with every box translated into the frame's space and clipped to its box; a box left empty by the clip is dropped. */
function placeInFrame(node: SemanticNode, frame: Rect): SemanticNode {
  const { rect, origin, ...rest } = node;
  return {
    ...rest,
    ...(rect === undefined ? {} : placeBoxInFrame(rect, origin, frame)),
    ...(node.children === undefined ? {} : { children: node.children.map((child) => placeInFrame(child, frame)) }),
  };
}

function placeBoxInFrame(rect: Rect, origin: ViewportPoint | undefined, frame: Rect): Pick<SemanticNode, 'rect' | 'origin'> {
  const moved = { x: rect.x + frame.x, y: rect.y + frame.y, width: rect.width, height: rect.height };
  const x = Math.max(moved.x, frame.x);
  const y = Math.max(moved.y, frame.y);
  const width = Math.min(moved.x + moved.width, frame.x + frame.width) - x;
  const height = Math.min(moved.y + moved.height, frame.y + frame.height) - y;
  if (width <= 0 || height <= 0) return {};
  const placed = { x, y, width, height };
  const corner = origin ?? rect;
  const shifted = { x: corner.x + frame.x, y: corner.y + frame.y };
  return shifted.x === placed.x && shifted.y === placed.y ? { rect: placed } : { rect: placed, origin: shifted };
}

function toSemanticNode(id: string, raw: RawNodeData, children: readonly SemanticNode[], framePath: readonly string[]): SemanticNode {
  const states: Record<string, boolean> = {};
  if (raw.states.checked !== null) states.checked = raw.states.checked;
  if (raw.states.disabled) states.disabled = true;
  if (raw.states.selected !== null) states.selected = raw.states.selected;
  if (raw.states.expanded !== null) states.expanded = raw.states.expanded;
  if (raw.states.pressed !== null) states.pressed = raw.states.pressed;
  if (raw.states.focused) states.focused = true;
  if (raw.states.hidden) states.hidden = true;
  if (raw.states.secure) states.secure = true;
  if (raw.states.readonly !== null) states.readonly = raw.states.readonly;
  if (raw.states.empty !== null) states.empty = raw.states.empty;
  return {
    ref: { id, revision: '' },
    ...(raw.role !== null ? { role: raw.role } : {}),
    ...(raw.name !== null ? { name: raw.name } : {}),
    ...(raw.text !== null ? { text: raw.text } : {}),
    ...(raw.value !== null ? { value: raw.value } : {}),
    ...(raw.selection !== null ? { selection: raw.selection } : {}),
    ...(raw.testId !== null ? { testId: raw.testId } : {}),
    inputPurpose: raw.inputPurpose,
    states,
    ...(raw.level !== null ? { level: raw.level } : {}),
    attributes: raw.attributes,
    ...(raw.rect !== null ? { rect: raw.rect } : {}),
    ...(raw.origin !== null ? { origin: raw.origin } : {}),
    ...(framePath.length > 0 ? { framePath } : {}),
    ...(children.length > 0 ? { children } : {}),
  };
}
