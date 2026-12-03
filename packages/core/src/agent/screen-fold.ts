/**
 * A large screen folded to what a coding agent needs to see to act.
 *
 * A desktop app's screen can list over a thousand nodes (a file panel's
 * rows, a table's cells), and a coding agent's every later turn sends the
 * listing again with the conversation. Folding keeps the listing small and
 * leaves the rest to code, which reads anything it needs
 * (`allTextContents()`, `count()`, `screen.tree()`):
 *
 * - A node the app reports hidden (scrolled out, collapsed) is counted, not
 *   listed, with what is under it.
 * - A run of more than `FOLD_RUN` siblings of one role keeps its first
 *   `FOLD_HEAD` and its last `FOLD_TAIL`, and one line counts the rest. A
 *   member that holds the focus or a selection stays listed, since the
 *   whole screen is the only place focus shows (diffs leave it out): the
 *   stretches on either side of it fold on their own. A state on more than
 *   `MAX_MARKED` nodes marks nothing (the desktop engine can report every
 *   cell of a focused outline focused), so it keeps nothing listed.
 * - A run of controls folds only past `FOLD_CONTROL_RUN`: each control is
 *   something to act on, and a keypad folded at twelve hides the keys.
 * - The whole listing stops at `MAX_LINES` lines or `MAX_CHARS` characters,
 *   with a line that counts the lines left out.
 *
 * Folding changes only what is shown. Node ids, the diffs later screens are
 * compared by, and locators read the whole listing. The structure is read off
 * the indentation, which `formatNode` caps at a depth: nodes past it read as
 * siblings of each other, so a run there can fold across levels.
 */

/** A run of siblings of one role longer than this is folded. */
const FOLD_RUN = 12;
/** A run of controls is folded only past this. */
const FOLD_CONTROL_RUN = 60;
/** The roles of controls, which fold only in far longer runs. `key` is a key of the iOS soft keyboard, as the mobile engine lists it. */
const CONTROLS: ReadonlySet<string> = new Set([
  'button', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'link',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'disclosure', 'menubutton', 'colorwell', 'incrementor', 'key',
]);
/** How many nodes of a folded run are listed at its start. */
const FOLD_HEAD = 6;
/** How many nodes of a folded run are listed at its end. */
const FOLD_TAIL = 2;
/** The most lines a folded listing has, its notes included. */
const MAX_LINES = 250;
/** The most characters a folded listing has: a line holds up to a few hundred characters of text. */
const MAX_CHARS = 24_000;

/** A node line: indent, id, and the token after the id, which is the role unless the node has none. */
const NODE_LINE = /^( *)#(\S+)(?: (\S+))?/;
/** The states bracket, always a line's last token. */
const STATES = /\[([^\]]*)\]$/;
/** States that keep a node of a folded run listed: where typing goes, and what the app has chosen. */
const MARKED_STATES: readonly string[] = ['focused', 'selected'];
/** A marking state carried by more nodes than this picks out none of them. */
const MAX_MARKED = 3;

interface ListedNode {
  readonly depth: number;
  readonly role: string;
  readonly line: string;
  readonly hidden: boolean;
  /** The marking states the node itself carries. */
  readonly marks: readonly string[];
  readonly children: ListedNode[];
}

/** What `foldListing` returns: the text to show, how many of the listing's nodes it shows, and whether the listing it was given passes the limits. */
export interface FoldedListing {
  readonly text: string;
  readonly shown: number;
  readonly total: number;
  readonly overLimit: boolean;
}

/**
 * The role a node line names: the token after the id, unless that token is
 * the name, a field, or the states (a role-less text holder lists none).
 */
function roleOf(token: string | undefined): string {
  if (token === undefined || token.startsWith('"') || token.startsWith('[') || token.includes('=')) return '';
  return token;
}

/** The node lines as a forest, and the lines that name no node (the truncation markers), in order. */
function parseListing(text: string): { readonly roots: ListedNode[]; readonly notes: string[] } {
  const roots: ListedNode[] = [];
  const notes: string[] = [];
  const stack: ListedNode[] = [];
  for (const line of text.split('\n')) {
    const match = NODE_LINE.exec(line);
    if (match === null) {
      if (line.trim() !== '') notes.push(line);
      continue;
    }
    const states = STATES.exec(line)?.[1]?.split(' ') ?? [];
    const node: ListedNode = {
      depth: match[1]?.length ?? 0,
      role: roleOf(match[3]),
      line,
      hidden: states.includes('hidden'),
      marks: MARKED_STATES.filter((state) => states.includes(state)),
      children: [],
    };
    while (stack.length > 0 && (stack.at(-1)?.depth ?? 0) >= node.depth) stack.pop();
    const parent = stack.at(-1);
    if (parent === undefined) roots.push(node);
    else parent.children.push(node);
    stack.push(node);
  }
  return { roots, notes };
}

/** The node and every node under it. */
function subtreeSize(node: ListedNode): number {
  let size = 1;
  for (const child of node.children) size += subtreeSize(child);
  return size;
}

/** Whether the node or a shown node under it carries one of `marks`. */
function holdsMark(node: ListedNode, marks: ReadonlySet<string>): boolean {
  return node.marks.some((mark) => marks.has(mark)) || node.children.some((child) => !child.hidden && holdsMark(child, marks));
}

/** The marking states few enough nodes carry to pick them out. */
function markingStates(roots: readonly ListedNode[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  const count = (node: ListedNode): void => {
    for (const mark of node.marks) counts.set(mark, (counts.get(mark) ?? 0) + 1);
    for (const child of node.children) count(child);
  };
  for (const root of roots) count(root);
  return new Set([...counts].filter(([, carried]) => carried <= MAX_MARKED).map(([mark]) => mark));
}

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * The listing folded: hidden nodes counted, long runs of siblings cut to
 * their ends, and the whole capped. Lines that name no node (a truncation
 * marker) stay at the end.
 */
export function foldListing(text: string): FoldedListing {
  const { roots, notes } = parseListing(text);
  const marks = markingStates(roots);
  const out: { readonly line: string; readonly node: boolean }[] = [];
  const pad = (depth: number): string => ' '.repeat(depth);
  /** Siblings at `depth`: the shown ones with their long runs cut, then a count of the hidden ones. */
  const renderSiblings = (siblings: readonly ListedNode[], depth: number): void => {
    const shown = siblings.filter((sibling) => !sibling.hidden);
    let index = 0;
    while (index < shown.length) {
      const role = shown[index]?.role ?? '';
      let end = index;
      while (end < shown.length && shown[end]?.role === role) end += 1;
      const run = shown.slice(index, end);
      if (run.length > (CONTROLS.has(role) ? FOLD_CONTROL_RUN : FOLD_RUN)) {
        let folded: ListedNode[] = [];
        const flush = (): void => {
          if (folded.length === 0) return;
          const lines = folded.reduce((sum, node) => sum + subtreeSize(node), 0);
          out.push({ line: `${pad(depth)}… ${plural(folded.length, `more ${role === '' ? 'node' : role}`)} like these (${plural(lines, 'line')} folded)`, node: false });
          folded = [];
        };
        run.forEach((node, at) => {
          if (at < FOLD_HEAD || at >= run.length - FOLD_TAIL || holdsMark(node, marks)) {
            flush();
            render(node);
          } else {
            folded.push(node);
          }
        });
        flush();
      } else {
        for (const node of run) render(node);
      }
      index = end;
    }
    const hidden = siblings.filter((sibling) => sibling.hidden).reduce((sum, sibling) => sum + subtreeSize(sibling), 0);
    if (hidden > 0) out.push({ line: `${pad(depth)}… ${plural(hidden, 'hidden node')} (scrolled out or collapsed)`, node: false });
  };
  const render = (node: ListedNode): void => {
    out.push({ line: node.line, node: true });
    renderSiblings(node.children, node.depth + 1);
  };
  renderSiblings(roots, 0);
  const total = roots.reduce((sum, root) => sum + subtreeSize(root), 0);
  // The cap line and the notes count toward the limits, so they are taken off the budget first.
  const capLine = (left: number): string => `… ${plural(left, 'more line')} not shown.`;
  const noteChars = notes.reduce((sum, note) => sum + note.length + 1, 0);
  const fits = (lines: number, chars: number): boolean => lines + notes.length <= MAX_LINES && chars + noteChars <= MAX_CHARS;
  let kept = 0;
  let chars = 0;
  while (kept < out.length && fits(kept + 1, chars + (out[kept]?.line.length ?? 0) + 1)) {
    chars += (out[kept]?.line.length ?? 0) + 1;
    kept += 1;
  }
  if (kept < out.length) {
    while (kept > 0 && !fits(kept + 1, chars + capLine(out.length - kept).length + 1)) {
      kept -= 1;
      chars -= (out[kept]?.line.length ?? 0) + 1;
    }
  }
  const listed = out.slice(0, kept);
  const lines = listed.map((entry) => entry.line);
  if (kept < out.length) lines.push(capLine(out.length - kept));
  return { text: [...lines, ...notes].join('\n'), shown: listed.filter((entry) => entry.node).length, total, overLimit: text.split('\n').length > MAX_LINES || text.length > MAX_CHARS };
}
