/**
 * The wire types of the in-page semantic reader (`read-semantics.ts`), as
 * `@e2e-dev/web` defines them, with what this engine adds: the id registry's
 * `all` mode and each iframe's frame index and offset.
 */

/** The one definition of a secure field: the reader marks it `secure`, and the screenshot masks cover the same elements. */
export const SECURE_FIELD_SELECTOR = 'input[type="password" i]';

export interface RawNodeData {
  role: string | null;
  name: string | null;
  /** Every label a person or a tool may call this control by; null for a node with none. */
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
    readonly: boolean | null;
    empty: boolean | null;
  };
  level: number | null;
  attributes: Record<string, string>;
  testId: string | null;
  /** The element's box in its document's viewport; null when it lays out no box. */
  rect: { x: number; y: number; width: number; height: number } | null;
  /** The element's padding-box corner in the same viewport, when a border puts it past `rect`'s; null otherwise. */
  origin: { x: number; y: number } | null;
}

/** One observed node plus its position in the flattened depth-first tree. */
export interface RawObservedNode extends RawNodeData {
  /** Index of the nearest included ancestor, or -1 for the root. */
  parent: number;
  /** Unique CSS selector of this `<iframe>` element; set only for iframes. */
  frameSelector?: string;
  /** This iframe's index into the read's `frames`; set only for iframes. */
  frame?: number;
  /** Where this iframe's content box sits inside its border box (`rect`); set only for iframes. */
  frameInset?: { x: number; y: number; width: number; height: number };
}

/** One walked document. */
export interface RawObservation {
  nodes: RawObservedNode[];
  /** True when the node budget stopped the walk before the document was read whole. */
  truncated: boolean;
  /** Node ids positionally aligned with `nodes`, stamped on each element the first time a read includes it. */
  ids: string[];
  /** Each listed iframe's window, by `RawObservedNode.frame`. */
  frames: (Window | null)[];
}

export type SemanticMode =
  | { kind: 'node' }
  /** The element's `states.hidden` alone. */
  | { kind: 'hidden' }
  | {
      kind: 'tree';
      maxNodes: number;
      /** First numeric id available to nodes seen for the first time; the engine reserves `maxNodes` ids per read. */
      idSeed: number;
      nameLimit: number;
      textLimit: number;
    }
  | {
      kind: 'all';
      maxNodes: number;
      idSeed: number;
    };

/** Result of one read, selected by the mode discriminant. */
export type SemanticResult<Mode extends SemanticMode> = Mode extends { kind: 'node' } ? RawNodeData : Mode extends { kind: 'hidden' } ? boolean : RawObservation;
