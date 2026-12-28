/**
 * The one definition of a secure field: the in-page reader marks the nodes it
 * matches `secure` and leaves their values out of the tree.
 */
export const SECURE_FIELD_SELECTOR = 'input[type="password" i]';

/** The `Symbol.for` key an engine passes as a read's `registry`, and resolves node ids under. */
export const REGISTRY_KEY = 'e2e.dom.refs';

export interface RawNodeData {
  role: string | null;
  name: string | null;
  /**
   * The labels of this control from one source, in Playwright's `getByLabel`
   * order: the `aria-labelledby` targets, else `aria-label`, else each
   * associated `<label>`. Each target or `<label>` gives its DOM text content
   * and its accessible name. Null for a node with none. An exact label query
   * matches any one of them rather than the combined or overridden `name`.
   */
  labels: string[] | null;
  text: string | null;
  value: string | null;
  /** Text selected inside the focused field or editing host; null when unfocused, collapsed, or secure. */
  selection: string | null;
  inputPurpose: 'username' | 'password' | 'one-time-code' | 'generic-secret' | 'none';
  states: {
    checked: boolean | null;
    disabled: boolean;
    selected: boolean | null;
    expanded: boolean | null;
    pressed: boolean | null;
    focused: boolean;
    hidden: boolean;
    secure: boolean;
    /** Read-only, as Playwright's `getReadonly` decides; null on a node that cannot be read-only. */
    readonly: boolean | null;
    /** Whether the element holds nothing, as Playwright's `toBeEmpty` reads it; null in a tree read and on a secure field. */
    empty: boolean | null;
  };
  /** A heading's level: the digit of `h1` through `h6`, else `aria-level`. A list item's, row's, or tree item's `aria-level`. Null for anything else. */
  level: number | null;
  attributes: Record<string, string>;
  /** Value of the project's test-id attribute, when the element carries one. */
  testId: string | null;
  /** The element's box in its document's viewport; null when it lays out no box (`display: none`). */
  rect: { x: number; y: number; width: number; height: number } | null;
  /** The element's padding-box corner in the same viewport, when a border puts it past `rect`'s; null otherwise. */
  origin: { x: number; y: number } | null;
}

/** Where an iframe's content box, the box its document's viewport fills, sits inside its border box. */
export interface FrameInset {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One observed node plus its position in the flattened depth-first tree. */
export interface RawObservedNode extends RawNodeData {
  /** Index of the nearest included ancestor, or -1 for the root. */
  parent: number;
  /** Unique CSS selector of this `<iframe>` element; set only for iframes. */
  frameSelector?: string;
  /** This iframe's index into the read's `frames`; set only for iframes of a registry read. */
  frame?: number;
  /** Where this iframe's content box sits inside its border box (`rect`); set only for iframes. */
  frameInset?: FrameInset;
  /** Out of the accessibility tree a role query reads: under `aria-hidden`, which may still paint, or hidden for ARIA as Playwright's role selector reads it; set only in an `all` read. */
  ariaHidden?: true;
  /** Overrides for role queries only. Locator reads can follow a label or button to another control. */
  ariaRead?: {
    role: string | null;
    name: string | null;
    rawName?: string | null;
    level: number | null;
    states?: { disabled: boolean; checked: boolean };
  };
  /**
   * Its `checked` or `pressed` state is mixed (an indeterminate checkbox or
   * radio under a checked role, or `aria-checked` or `aria-pressed` of
   * `mixed`), which a role query reads as neither true nor false; set only in
   * an `all` read.
   */
  mixed?: true;
}

interface ObservedDocument {
  nodes: RawObservedNode[];
  /** True when the node budget stopped the walk before the document was read whole. */
  truncated: boolean;
  /**
   * Node ids positionally aligned with `nodes`. An id is stamped on the element
   * the first time an observation includes it and read back on every later
   * one, so the same element keeps the same id for as long as it lives in the
   * document: two looks at an unchanged screen name its nodes identically, and
   * an update can list exactly what changed. A re-created element (a framework
   * re-mount, a new document) is a new node and gets a fresh id.
   */
  ids: string[];
}

/** One walked document, for an engine that holds element handles. */
export interface HandleObservation extends ObservedDocument {
  /** Live element handles positionally aligned with `nodes`. */
  elements: Element[];
}

/** One walked document, for an engine that addresses a node by its id: the read kept the elements in the registry. */
export interface RegistryObservation extends ObservedDocument {
  /** Each listed iframe's window, by `RawObservedNode.frame`. */
  frames: (Window | null)[];
}

export type RawObservation = HandleObservation | RegistryObservation;

type TextFilterPattern =
  | { readonly kind: 'string'; readonly value: string; readonly exact: boolean }
  | { readonly kind: 'regexp'; readonly source: string; readonly flags: string };

/**
 * Optional candidate filter for an `all` read: restricts `describe` and wire
 * output to elements that could match a locator query, skipping style and
 * layout reads on non-candidates.
 */
export type AllCandidateFilter =
  | { readonly kind: 'role'; readonly role: string }
  | { readonly kind: 'label' }
  | { readonly kind: 'testId'; readonly pattern?: TextFilterPattern }
  | { readonly kind: 'placeholder' }
  | { readonly kind: 'displayValue' }
  | { readonly kind: 'keep' }
  | { readonly kind: 'any'; readonly filters: readonly AllCandidateFilter[] };

export type SemanticMode =
  | { kind: 'node' }
  | { kind: 'hidden' }
  | {
      kind: 'tree';
      maxNodes: number;
      /**
       * First numeric id available to nodes seen for the first time. The caller
       * reserves maxNodes ids before execution, so an abandoned reader cannot
       * collide with later captures or locator resolution.
       */
      idSeed: number;
      /** Cuts each node's name at this length; the caller owns the contract value. */
      nameLimit: number;
      /** Cuts each node's text at this length; the caller owns the contract value. */
      textLimit: number;
    }
  | {
      kind: 'all';
      /** Count eligible elements skipped by the filter toward maxNodes as well as emitted nodes. */
      countSkipped?: boolean;
      maxNodes: number;
      idSeed: number;
      /** Restricts emitted nodes to candidates for one locator query when set. */
      filter?: AllCandidateFilter;
    };

/** Result of one read, selected by the mode discriminant and by whether the read named a registry. */
export type SemanticResult<Mode extends SemanticMode, Registry extends string | undefined = undefined> = Mode extends { kind: 'node' }
  ? RawNodeData
  : Mode extends { kind: 'hidden' }
    ? boolean
    : Registry extends string
      ? RegistryObservation
      : HandleObservation;
