/**
 * One `DOMSnapshot.captureSnapshot` document, indexed once: each element's
 * facts by backend DOM node id, and the questions the projection asks of the
 * document's order (source text, white space between runs, table cells,
 * subtrees). Pure: the surface reads the snapshot, this answers from it.
 */

/** A `DOMSnapshot` rare-string table: `value[i]` is the string index for node `index[i]`. */
interface RareStrings {
  readonly index: readonly number[];
  readonly value: readonly number[];
}

/** The fields of one `DOMSnapshot.captureSnapshot` document the engine reads. */
export interface SnapshotDocument {
  readonly nodes: {
    readonly backendNodeId?: readonly number[];
    readonly nodeName?: readonly number[];
    readonly attributes?: readonly (readonly number[])[];
    readonly inputValue?: RareStrings;
    /** A textarea's current text. */
    readonly textValue?: RareStrings;
    readonly nodeType?: readonly number[];
    readonly nodeValue?: readonly number[];
    /** The option elements that are selected. */
    readonly optionSelected?: { readonly index: readonly number[] };
    /** The checkboxes and radios that are checked. */
    readonly inputChecked?: { readonly index: readonly number[] };
    readonly parentIndex?: readonly number[];
    /** For every node inside a shadow root, that root's type: `open`, `closed`, or `user-agent`. */
    readonly shadowRootType?: RareStrings;
  };
  readonly layout: {
    readonly nodeIndex: readonly number[];
    readonly bounds: readonly (readonly number[])[];
    /** Per layout node, the computed styles the read asked for, as string indexes: `visibility` alone. */
    readonly styles?: readonly (readonly number[])[];
  };
}

/** The computed styles a snapshot is captured with, in the order `layout.styles` lists them. */
export const SNAPSHOT_STYLES: readonly string[] = ['visibility'];

/** Elements a screenshot paints over besides a secure field's value: the nested documents the engine does not read. */
export const MASKED_TAGS: readonly string[] = ['IFRAME', 'FRAME', 'WEBVIEW', 'EMBED', 'OBJECT'];

/** Elements a click on a label would press instead of the label's own control. */
const CONTROL_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);

/** `Node.TEXT_NODE`. */
const TEXT_NODE = 3;

/** `Node.ELEMENT_NODE`. */
const ELEMENT_NODE = 1;

/**
 * The concrete WAI-ARIA roles, as the web engine's `ARIA_ROLES` in
 * `packages/web/src/in-page/read-semantics.ts` lists them: a `role` token
 * outside it is skipped.
 */
const ARIA_ROLES = new Set([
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
]);

/**
 * An element's explicit role: the first token of its `role` that names a
 * concrete WAI-ARIA role, as the web engine's `explicitRole` reads it (case
 * as written), so `role="x-foo button"` is a button.
 */
export function explicitRoleOf(attributes: Readonly<Record<string, string>>): string | undefined {
  return (attributes['role'] ?? '').split(/[ \t\n\f\r]+/).find((role) => ARIA_ROLES.has(role));
}

/** One element's facts from the snapshot. */
export interface DomFacts {
  /** The node's position in the snapshot, its document order. */
  readonly index: number;
  readonly nodeName: string;
  /** Attribute names in lower case. */
  readonly attributes: Readonly<Record<string, string>>;
  readonly inputValue?: string;
  /** A textarea's current text. */
  readonly textValue?: string;
  /** Whether the node's text content holds anything but white space, as `textContent` reads it. */
  readonly hasText: boolean;
  /** An editing host's (`contenteditable`) text content, white space as written. */
  readonly editorText?: string;
  /** A select's value: what its first selected option submits. */
  readonly selectValue?: string;
  /** An option's value: its value attribute, else its text. */
  readonly optionValue?: string;
  /** An option that is selected now. */
  readonly selected: boolean;
  /** A checkbox or radio that is checked now, whatever its `checked` attribute says. */
  readonly checked: boolean;
  /** Device-pixel document bounds; none for a node with no layout box. */
  readonly bounds?: readonly number[];
  /** Its computed `visibility` is `hidden` or `collapse`. */
  readonly invisible: boolean;
  /** The nearest aria-disabled, its own included, says true: a nearer "false" enables it again. */
  readonly ariaDisabled: boolean;
  /**
   * A native control disabled by what holds it: for an option, a disabled
   * optgroup; for another control in the document's tree, a disabled fieldset
   * there holding it outside its first legend.
   */
  readonly inheritsDisabled: boolean;
  /**
   * A `td`'s or `th`'s role from its table, as the web engine's `tagRole`
   * reads it: `gridcell` in a grid's or treegrid's table, else `cell`;
   * `rowheader` or `columnheader`, or none for a lone header in a table of
   * one row. Absent on any other element. Worked out only when asked: only
   * an element the accessibility tree leaves out needs it.
   */
  readonly cellRole?: () => string | undefined;
}

/** A password input: it reports no value and no text, and a screenshot paints it over. */
export function isSecureField(nodeName: string, attributes: Readonly<Record<string, string>>): boolean {
  return nodeName === 'INPUT' && attributes['type']?.toLowerCase() === 'password';
}

/** Collapses runs of white space the way rendered text reads. */
export function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export class DomSnapshot {
  private readonly strings: readonly string[];
  private readonly names: readonly number[];
  private readonly parents: readonly number[];
  private readonly types: readonly number[];
  private readonly values: readonly number[];
  private readonly backendIds: readonly number[];
  private readonly attributePairs: readonly (readonly number[])[];
  private readonly closedShadow: ReadonlySet<number>;
  private readonly rendered: ReadonlySet<number>;
  private readonly facts = new Map<number, DomFacts>();
  /** Per node with a layout box, its device-pixel bounds. */
  private readonly boxes = new Map<number, readonly number[]>();
  /** The label elements that name an id with `for`, by that id. */
  private readonly labelsFor = new Map<string, number[]>();
  /** Per node, how many white-space-only text nodes precede or are it. */
  private readonly blanks: number[] = [];
  /** Per node, its nearest table cell, or -1. */
  private readonly cells: number[] = [];
  /**
   * The nodes inside a shadow tree. The snapshot has no node for a shadow
   * root: every node in one carries its type, and the root's children have
   * the host as their parent.
   */
  private readonly inShadowTree: ReadonlySet<number>;
  /** The nodes whose computed `visibility` is `hidden` or `collapse`. */
  private readonly invisible = new Set<number>();
  /** Per element, its element children in order; built on the first table cell's read. */
  private elementChildren: Map<number, number[]> | undefined;
  /** Per table, how many rows it lists; filled as lone headers ask. */
  private readonly rowCounts = new Map<number, number>();

  constructor(document: SnapshotDocument, strings: readonly string[]) {
    const { nodes, layout } = document;
    this.strings = strings;
    this.names = nodes.nodeName ?? [];
    this.parents = nodes.parentIndex ?? [];
    this.types = nodes.nodeType ?? [];
    this.values = nodes.nodeValue ?? [];
    this.backendIds = nodes.backendNodeId ?? [];
    this.attributePairs = nodes.attributes ?? [];
    this.rendered = new Set(layout.nodeIndex);
    const shadowRoots = this.rare(nodes.shadowRootType);
    this.inShadowTree = new Set(shadowRoots.keys());
    this.closedShadow = new Set([...shadowRoots].filter(([, type]) => type === 'closed').map(([node]) => node));
    this.types.forEach((_, index) => this.blanks.push((this.blanks[index - 1] ?? 0) + (/^\s+$/.test(this.sourceText(index) ?? '') ? 1 : 0)));
    // A parent precedes its children, so its cell is known first.
    this.names.forEach((_, index) => {
      const name = this.nameAt(index);
      this.cells.push(name === 'TD' || name === 'TH' ? index : (this.cells[this.parents[index] ?? -1] ?? -1));
    });
    this.indexFacts(nodes, layout);
  }

  /** The element with this backend DOM node id, if the snapshot holds it. */
  element(backendNodeId: number): DomFacts | undefined {
    return this.facts.get(backendNodeId);
  }

  /** Every node of the document, text nodes included, by backend DOM node id. */
  elements(): IterableIterator<[number, DomFacts]> {
    return this.facts.entries();
  }

  /** A text node's text as the source has it, white space included; undefined for any other node. */
  sourceText(index: number): string | undefined {
    return this.types[index] === TEXT_NODE ? (this.strings[this.values[index]!] ?? '') : undefined;
  }

  /** Whether the source has white space (a text node of nothing else) between two nodes, which reads as a space, as it renders. */
  gap(from: number, to: number): boolean {
    return from >= 0 && to > from && (this.blanks[to - 1] ?? 0) - (this.blanks[from] ?? 0) > 0;
  }

  /** The snapshot index of the node's parent, or -1 for the document. */
  parentOf(index: number): number {
    return this.parents[index] ?? -1;
  }

  /** The node's nearest table cell, from the DOM: Chromium gives a layout table's cells no cell role. */
  cellOf(index: number): number {
    return this.cells[index] ?? -1;
  }

  /** The snapshot indices inside the node at `index`, itself included: its descendants follow it in document order. */
  subtree(index: number): Set<number> {
    const inside = new Set([index]);
    for (let at = index + 1; at < this.parents.length && inside.has(this.parents[at] ?? -1); at += 1) inside.add(at);
    return inside;
  }

  /** The text content of the node at `index`, white space collapsed. */
  textContent(index: number): string {
    return collapse([...this.subtree(index)].map((at) => this.sourceText(at) ?? '').join(''));
  }

  /** The backend ids of the node's ancestors, nearest first. */
  *ancestors(index: number): IterableIterator<number> {
    for (let at = this.parents[index] ?? -1; at >= 0; at = this.parents[at] ?? -1) yield this.backendIds[at]!;
  }

  /** Whether anything inside the node, itself aside, has a layout box: what a `display: contents` wrapper holds. */
  rendersContent(index: number): boolean {
    for (const at of this.subtree(index)) if (at !== index && this.rendered.has(at)) return true;
    return false;
  }

  /**
   * Whether a shown label of the element's own draws it: a label around it or
   * one whose `for` names it, with a box, that is no control itself and holds
   * no other one. A checkbox or radio with no box under such a label is on
   * screen as the label, as the web reads it.
   */
  drawnByLabel(index: number): boolean {
    const id = this.attributesAt(index)['id'];
    // An empty `for` names no element, as `label.control` reads it; a `for` names an element in its own tree only.
    const scope = this.scopeOf(index);
    const labels = id === undefined || id === '' ? [] : (this.labelsFor.get(id) ?? []).filter((label) => this.scopeOf(label) === scope);
    // A label around the control is its label only when it has no `for`, which names another control or none, and is in
    // its tree: a label around a shadow host labels nothing inside its shadow tree.
    for (const at of this.ancestorsInTree(index)) if (this.nameAt(at) === 'LABEL' && !('for' in this.attributesAt(at))) labels.push(at);
    return labels.some((label) => {
      const box = this.boxes.get(label);
      // A label that draws nothing (no box, or visibility hidden) puts no control on screen.
      if (box === undefined || (box[2] ?? 0) === 0 || (box[3] ?? 0) === 0 || this.invisible.has(label)) return false;
      for (const at of this.subtree(label)) if (at !== index && at !== label && this.isControl(at)) return false;
      return true;
    });
  }

  /**
   * The node's ancestors in its own tree, nearest first: the snapshot follows
   * the tree as drawn, where a slotted node's parent is its slot, so the
   * nodes of a shadow tree it is slotted through are passed over to reach its
   * host and the host's own ancestors. A node in a shadow tree stops at its
   * host.
   */
  private *ancestorsInTree(index: number): IterableIterator<number> {
    const scope = this.scopeOf(index);
    for (let at = this.parents[index] ?? -1; at >= 0; at = this.parents[at] ?? -1) {
      if (this.scopeOf(at) === scope) yield at;
      else if (scope !== -1) return;
    }
  }

  /**
   * The tree a node is in: the host of the shadow tree it is in, or -1 for
   * the document's own. A shadow tree inside another one's is taken as the
   * outer one: the snapshot marks the nodes of both alike.
   */
  private scopeOf(index: number): number {
    if (!this.inShadowTree.has(index)) return -1;
    let at = index;
    while (this.inShadowTree.has(this.parents[at] ?? -1)) at = this.parents[at] ?? -1;
    return this.parents[at] ?? -1;
  }

  /**
   * How many rendered elements a screenshot must paint over and a selector
   * cannot reach: password inputs and nested documents inside a closed shadow
   * root, at any depth. The snapshot enters every shadow root, so it holds
   * whatever the accessibility tree leaves out (`aria-hidden`, the node cap).
   * Every other such element in the document, open shadow roots included, a
   * selector mask covers.
   */
  unmaskableCount(): number {
    if (this.closedShadow.size === 0) return 0;
    let count = 0;
    this.names.forEach((_, index) => {
      if (!this.rendered.has(index)) return;
      const name = this.nameAt(index);
      if (!isSecureField(name, this.attributesAt(index)) && !MASKED_TAGS.includes(name)) return;
      for (let at = index; at >= 0; at = this.parents[at] ?? -1) {
        if (this.closedShadow.has(at)) {
          count += 1;
          return;
        }
      }
    });
    return count;
  }

  private isControl(index: number): boolean {
    if (CONTROL_TAGS.has(this.nameAt(index))) return true;
    const attributes = this.attributesAt(index);
    return 'contenteditable' in attributes || attributes['role'] === 'button' || attributes['role'] === 'link';
  }

  private nameAt(index: number): string {
    return this.strings[this.names[index]!] ?? '';
  }

  private attributesAt(index: number): Record<string, string> {
    const pairs = this.attributePairs[index] ?? [];
    const record: Record<string, string> = {};
    for (let at = 0; at + 1 < pairs.length; at += 2) record[(this.strings[pairs[at]!] ?? '').toLowerCase()] = this.strings[pairs[at + 1]!] ?? '';
    return record;
  }

  private rare(table: RareStrings | undefined): Map<number, string> {
    const values = new Map<number, string>();
    table?.index.forEach((node, at) => values.set(node, this.strings[table.value[at]!] ?? ''));
    return values;
  }

  private indexFacts(nodes: SnapshotDocument['nodes'], layout: SnapshotDocument['layout']): void {
    const inputValues = this.rare(nodes.inputValue);
    const textValues = this.rare(nodes.textValue);
    const optionValues = this.optionValues();
    const selectValues = this.selectValues(nodes.optionSelected?.index ?? [], optionValues);
    const checked = new Set(nodes.inputChecked?.index ?? []);
    const selectedOptions = new Set(nodes.optionSelected?.index ?? []);
    const withText = this.nodesWithText();
    const bounds = this.boxes;
    const { invisible } = this;
    layout.nodeIndex.forEach((node, at) => {
      if (!bounds.has(node)) bounds.set(node, layout.bounds[at]!);
      const visibility = this.strings[layout.styles?.[at]?.[0] ?? -1];
      if (visibility === 'hidden' || visibility === 'collapse') invisible.add(node);
    });
    this.backendIds.forEach((backendNodeId, index) => {
      const named = this.nameAt(index) === 'LABEL' ? this.attributesAt(index)['for'] : undefined;
      if (named !== undefined) this.labelsFor.set(named, [...(this.labelsFor.get(named) ?? []), index]);
      const input = inputValues.get(index);
      const text = textValues.get(index);
      const selected = selectValues.get(index);
      const option = optionValues.get(index);
      const box = bounds.get(index);
      const editable = this.attributesAt(index)['contenteditable'];
      const editor = editable === undefined || editable.toLowerCase() === 'false' ? undefined : [...this.subtree(index)].map((at) => this.sourceText(at) ?? '').join('');
      this.facts.set(backendNodeId, {
        index,
        nodeName: this.nameAt(index),
        attributes: this.attributesAt(index),
        hasText: withText.has(index),
        invisible: invisible.has(index),
        checked: checked.has(index),
        selected: selectedOptions.has(index),
        ariaDisabled: this.ariaDisabled(index),
        inheritsDisabled: this.inheritsDisabled(index),
        ...(input === undefined ? {} : { inputValue: input }),
        ...(text === undefined ? {} : { textValue: text }),
        ...(editor === undefined ? {} : { editorText: editor }),
        ...(selected === undefined ? {} : { selectValue: selected }),
        ...(option === undefined ? {} : { optionValue: option }),
        ...(box === undefined ? {} : { bounds: box }),
        ...(this.nameAt(index) === 'TD' || this.nameAt(index) === 'TH' ? { cellRole: () => this.cellRoleOf(index, withText) } : {}),
      });
    });
  }

  /** See `DomFacts.cellRole`; undefined for a header with no role. `withText` holds the nodes whose text is not blank. */
  private cellRoleOf(index: number, withText: ReadonlySet<number>): string | undefined {
    const name = this.nameAt(index);
    let table = -1;
    for (const at of this.ancestorsInTree(index)) {
      if (this.nameAt(at) === 'TABLE') {
        table = at;
        break;
      }
    }
    if (name === 'TD') {
      const role = table === -1 ? undefined : explicitRoleOf(this.attributesAt(table));
      return role === 'grid' || role === 'treegrid' ? 'gridcell' : 'cell';
    }
    const scope = (this.attributesAt(index)['scope'] ?? '').toLowerCase();
    if (scope === 'row' || scope === 'rowgroup') return 'rowheader';
    if (scope === 'col' || scope === 'colgroup') return 'columnheader';
    const parent = this.parents[index] ?? -1;
    const siblings = this.childrenOf(parent);
    const at = siblings.indexOf(index);
    const previous = siblings[at - 1];
    const next = siblings[at + 1];
    if (previous === undefined && next === undefined) {
      const inRow = parent >= 0 && this.nameAt(parent) === 'TR' && table !== -1;
      return inRow && this.rowCount(table) <= 1 ? undefined : 'columnheader';
    }
    if (previous !== undefined && next !== undefined && this.nameAt(previous) === 'TH' && this.nameAt(next) === 'TH') return 'columnheader';
    const isData = (cell: number | undefined): boolean => cell !== undefined && this.nameAt(cell) === 'TD' && (withText.has(cell) || this.childrenOf(cell).length > 0);
    return isData(previous) || isData(next) ? 'rowheader' : 'columnheader';
  }

  /** A node's element children, in order. */
  private childrenOf(index: number): readonly number[] {
    if (this.elementChildren === undefined) {
      const children = new Map<number, number[]>();
      this.parents.forEach((parent, at) => {
        if (this.types[at] !== undefined && this.types[at] !== ELEMENT_NODE) return;
        const list = children.get(parent);
        if (list === undefined) children.set(parent, [at]);
        else list.push(at);
      });
      this.elementChildren = children;
    }
    return this.elementChildren.get(index) ?? [];
  }

  /** How many rows `HTMLTableElement.rows` lists: the table's own rows and those of its row groups. Counted once per table. */
  private rowCount(table: number): number {
    const known = this.rowCounts.get(table);
    if (known !== undefined) return known;
    let count = 0;
    for (const child of this.childrenOf(table)) {
      const name = this.nameAt(child);
      if (name === 'TR') count += 1;
      else if (name === 'THEAD' || name === 'TBODY' || name === 'TFOOT') count += this.childrenOf(child).filter((row) => this.nameAt(row) === 'TR').length;
    }
    this.rowCounts.set(table, count);
    return count;
  }

  /** See `DomFacts.ariaDisabled`. */
  private ariaDisabled(index: number): boolean {
    for (let at = index; at >= 0; at = this.parents[at] ?? -1) {
      const aria = this.attributesAt(at)['aria-disabled'];
      if (aria !== undefined) return aria.toLowerCase() === 'true';
    }
    return false;
  }

  /** See `DomFacts.inheritsDisabled`. */
  private inheritsDisabled(index: number): boolean {
    if (this.nameAt(index) === 'OPTION') {
      const group = this.parents[index] ?? -1;
      return group >= 0 && this.nameAt(group) === 'OPTGROUP' && 'disabled' in this.attributesAt(group);
    }
    // A fieldset disables the form controls in it, in its own tree only: not one in a shadow tree whose host it holds. An
    // optgroup is no form control. A control in a shadow tree keeps its own attribute's answer: the snapshot marks nested
    // shadow trees alike, so a fieldset in a component's shadow tree would pass for one in the tree of a control slotted
    // into it from an outer one, which it does not disable.
    if (this.nameAt(index) === 'OPTGROUP' || this.scopeOf(index) !== -1) return false;
    // `child` is the ancestor before `at` in the control's tree: a fieldset's child, when `at` is a fieldset.
    let child = index;
    for (const at of this.ancestorsInTree(index)) {
      const disabled = this.nameAt(at) === 'FIELDSET' && 'disabled' in this.attributesAt(at);
      if (disabled && this.nameAt(child) !== 'LEGEND') return true;
      if (disabled) {
        // Children follow their parent in the snapshot, in order: the first LEGEND whose parent is the fieldset is its first legend.
        let first = at + 1;
        while (first < this.parents.length && !(this.parents[first] === at && this.nameAt(first) === 'LEGEND')) first += 1;
        if (first !== child) return true;
      }
      child = at;
    }
    return false;
  }

  /** The node indices whose text content holds anything but white space: every ancestor of such a text node. */
  private nodesWithText(): Set<number> {
    const marked = new Set<number>();
    this.types.forEach((_, index) => {
      if ((this.sourceText(index) ?? '').trim() === '') return;
      for (let at = this.parents[index] ?? -1; at >= 0 && !marked.has(at); at = this.parents[at] ?? -1) marked.add(at);
    });
    return marked;
  }

  /**
   * Each option's value, by node index: its `value` attribute or else its
   * text, as `HTMLOptionElement.value` reads it. An option's text is all the
   * text under it, with ASCII white space collapsed and no other: a no-break
   * space stays one.
   */
  private optionValues(): Map<number, string> {
    const texts = new Map<number, string>();
    this.names.forEach((_, index) => {
      if (this.nameAt(index) === 'OPTION') texts.set(index, texts.get(index) ?? '');
      const text = this.sourceText(index);
      if (text === undefined) return;
      let option = this.parents[index] ?? -1;
      while (option >= 0 && this.nameAt(option) !== 'OPTION') option = this.parents[option] ?? -1;
      if (option >= 0) texts.set(option, (texts.get(option) ?? '') + text);
    });
    const values = new Map<number, string>();
    for (const [option, text] of texts) values.set(option, this.attributesAt(option)['value'] ?? text.replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, ''));
    return values;
  }

  /** Each select's value, by node index: what its first selected option submits, as `HTMLSelectElement.value` reads it. */
  private selectValues(selected: readonly number[], optionValues: ReadonlyMap<number, string>): Map<number, string> {
    const values = new Map<number, string>();
    for (const option of selected.toSorted((a, b) => a - b)) {
      let select = this.parents[option] ?? -1;
      while (select >= 0 && this.nameAt(select) !== 'SELECT') select = this.parents[select] ?? -1;
      if (select < 0 || values.has(select)) continue;
      values.set(select, optionValues.get(option) ?? '');
    }
    return values;
  }
}
