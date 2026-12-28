import { captureFailureStack } from '../internal/error-classes.ts';
import type { JsonValue } from '../types.ts';

/** A swipe or scroll direction. */
export type ScrollDirection = 'up' | 'down' | 'left' | 'right';
/** Every scroll edge, in a fixed order; `ScrollEdge` is derived from it. */
export const SCROLL_EDGES = ['top', 'bottom', 'left', 'right'] as const;
/** An edge of a scroll container, which `scrollTo` scrolls to. */
export type ScrollEdge = (typeof SCROLL_EDGES)[number];
/**
 * Default step for `scrollUntilVisible` and the agent's `scroll_to`. Each step
 * scrolls `0.65` of the container, which fits in one device drag, and the
 * `800` ms duration limits coasting after the finger lifts.
 */
export const SCROLL_STEP = { distance: 0.65, durationMs: 800 } as const;
/** One option of a select: its label (a bare string too), its `value` attribute, or its zero-based index. */
export type SelectOption =
  | string
  | { label: string; value?: never; index?: never }
  | { value: string; label?: never; index?: never }
  | { index: number; label?: never; value?: never };

/**
 * Names the first screen of a handle wherever a screen id goes
 * (`EngineCall.screenId`, `EngineScreens`): the one the app showed first
 * since the last launch, restart, or reset. A test's `screen` is pinned to
 * it. Closing it never promotes another screen: a call that names it fails
 * until the engine opens a replacement, which navigating the first screen
 * may do even while other screens stay open. It shares the namespace of
 * `EngineScreen.id` and is never one: no engine may give a screen this id.
 */
export const FIRST_SCREEN = 'first';

/** What every engine operation carries as its last argument. */
export interface EngineCall {
  /**
   * Aborts when the call's timeout expires, or when the context or hook is
   * cancelled. On timeout, `signal.reason` is an `OPERATION_TIMEOUT`
   * `EngineError` (`isTimeoutReason`), so an engine tells a timeout from a
   * cancellation and still throws `ACTION_MAY_HAVE_COMMITTED` when input was
   * already dispatched.
   */
  readonly signal: AbortSignal;
  /**
   * Remaining budget when the call starts, as a hint for APIs that take a
   * millisecond timeout. A waiting call's last locate or read can get more
   * than its deadline leaves: as long as the slowest one it has seen. Always
   * finite, at most 2147483647 ms.
   */
  readonly timeoutMs: number;
  /**
   * Who asked: a test's own deterministic step, or the agent acting on a
   * screen it observed or trying a locator with a session's `locate` tool. A
   * deterministic step verifies its outcome with `expect`, so an engine may
   * act as soon as the target holds still; an agent reads the screen right
   * after acting, so an engine may wait for the transition to end first.
   */
  readonly origin: 'test' | 'agent';
  /**
   * The screen the call reads or acts on: an id `EngineScreens.list` gave,
   * or `FIRST_SCREEN`. Omitted, the call goes to the focused screen. Only an
   * engine that declares `screens` receives one. Naming a screen never makes
   * it the focused one. A screen that has closed is `ACTION_FAILED`, never a
   * read of another screen in its place. A call with no screen of its own (a
   * restart, a storage read) ignores it.
   */
  readonly screenId?: string;
}

export type TextPattern =
  | { readonly kind: 'string'; readonly value: string; readonly exact: boolean }
  | { readonly kind: 'regexp'; readonly source: string; readonly flags: string };

/** The `screen` query kinds. */
export type QueryKind = 'role' | 'label' | 'placeholder' | 'text' | 'displayValue' | 'testId';

export interface SemanticQuery {
  readonly kind: QueryKind;
  readonly value: TextPattern;
  readonly name?: TextPattern;
  /**
   * States a role query requires. A role query never matches a node hidden
   * from the accessibility tree (identified by `roleHidden` when an engine
   * supplies it, or `states.hidden` otherwise, with `offTree` additive in
   * either case); there is no state that widens it to hidden nodes.
   */
  readonly states?: Readonly<
    Partial<Record<'checked' | 'disabled' | 'selected' | 'expanded' | 'pressed', boolean>>
  >;
  /** Level a role query requires; matches `SemanticNode.level` exactly. */
  readonly level?: number;
  /**
   * When true, an engine MUST exclude every match whose `states.hidden` would
   * be true, using the same predicate its `SemanticNode` reports, so that the
   * query set the harness counts is the set `toBeVisible()` would accept. The
   * predicate applies wherever the query sits in an expression: under a
   * scope, inside a filter, or before an index.
   */
  readonly visible?: boolean;
}

/**
 * The location capability's query language. `union` matches either side,
 * each node once, in document order. `custom` is the open node an engine
 * defines for what the shared vocabulary has no word for: a platform
 * selector, a query inside a nested document or a WebView. Core passes it to
 * `locate` untouched and walks its `source` and `scope` for descriptions,
 * redaction, and absence checks. An engine that resolves expressions itself
 * must honor every `scope`: ignoring it matches the whole screen.
 */
export type LocatorExpression =
  | {
      readonly kind: 'query';
      readonly query: SemanticQuery;
      readonly scope?: LocatorExpression;
    }
  | {
      readonly kind: 'filter';
      readonly source: LocatorExpression;
      readonly hasText?: TextPattern;
      readonly hasNotText?: TextPattern;
      readonly has?: LocatorExpression;
      readonly hasNot?: LocatorExpression;
    }
  | {
      readonly kind: 'index';
      readonly source: LocatorExpression;
      readonly index: number | 'first' | 'last';
    }
  | CustomLocatorExpression
  | {
      readonly kind: 'union';
      readonly left: LocatorExpression;
      readonly right: LocatorExpression;
    };

/**
 * The open node of `LocatorExpression`: an engine's own query, such as a
 * platform selector or a query inside a nested document. `type` names the
 * engine's kind of node and `value` its JSON payload; core never reads either.
 */
export interface CustomLocatorExpression {
  readonly kind: 'custom';
  /** The engine's name for this kind of node, such as `selector` or `frame`. */
  readonly type: string;
  /** The node's payload, as JSON. */
  readonly value: JsonValue;
  /** The expression this node wraps, such as the query inside a frame or a WebView. */
  readonly source?: LocatorExpression;
  /** The scope this node runs within, from each node the scope matches. */
  readonly scope?: LocatorExpression;
}

export interface NodeRef {
  readonly id: string;
  readonly revision: string;
}

/**
 * Per-field bounds an engine applies to observation-tree nodes. A field an
 * engine cuts is cut at exactly its limit: `name` at the name limit, `text`
 * and any `value` or `selection` it cuts at the text limit. So a field
 * exactly at its limit may have been cut; a shorter one, or a longer one the
 * engine left whole (the web engine's native input value), is complete. Keep the start and
 * cut the end: the harness redacts the leading part of a secret that a field
 * exactly at its limit ends with, which a whole-value match cannot see.
 * Single-node reads are unbounded and always carry the full value.
 */
export const OBSERVED_NAME_LIMIT = 256;
export const OBSERVED_TEXT_LIMIT = 512;

/** One node of an observation tree. */
export interface SemanticNode {
  /** Node reference, valid against the observation it came from. */
  readonly ref: NodeRef;
  /** Semantic role. */
  readonly role?: string;
  /** Accessible name, cut at `OBSERVED_NAME_LIMIT`. */
  readonly name?: string;
  /** Visible text, cut at `OBSERVED_TEXT_LIMIT`. */
  readonly text?: string;
  /** Current input value; never reported for a secure field. */
  readonly value?: string;
  /**
   * Text selected inside the node, for the focused field or editing host
   * whose selection the platform reports; absent when the selection is
   * collapsed, and never reported for a secure field. Cut at `OBSERVED_TEXT_LIMIT`.
   */
  readonly selection?: string;
  /**
   * The node's test id, when the platform gives it one: the value of the
   * project's test-id attribute on a document platform, an accessibility
   * identifier on iOS, a resource id on Android, an automation id on a
   * desktop. The `testId` query resolves against this field, so the harness
   * never knows where a platform keeps it. An engine may also match the id
   * without its platform's namespacing.
   */
  readonly testId?: string;
  /** What a field takes, deciding which secrets may fill it. */
  readonly inputPurpose?: 'username' | 'password' | 'one-time-code' | 'generic-secret' | 'none';
  /**
   * Boolean states the platform reports. `pressed` is a toggle button's
   * pressed state; `secure` marks a field whose value is never observed.
   * `expanded` is present only when the platform reports an expand state:
   * absent means the node cannot expand or its platform does not say (the
   * mobile engine reads it only from React Native's iOS accessibility
   * value, so an Android spinner has none), never that it is collapsed, so
   * a role query's `expanded: false` skips it, as Playwright's role
   * selector does.
   * `readonly` is present only on a node that has a read-only state, as
   * Playwright's `getReadonly` decides on the web (an input, textarea, or
   * select by its `readonly` attribute, an element whose ARIA role takes
   * `aria-readonly` by that attribute, any other editing host `false`), and
   * only where the platform knows, as Android does: absent means the node has
   * no read-only state to read, not `false`. `empty` is whether the node
   * holds nothing, as Playwright's `toBeEmpty` reads it on the web (an input or
   * textarea by its raw value, any other element by its trimmed text content),
   * and on a device a text field by its value, any other node by the text
   * and values in its subtree. An engine reports it on the nodes `locate`
   * returns, never in an observation, and never on a secure field: absent
   * means the engine does not say.
   */
  readonly states?: Readonly<
    Partial<
      Record<
        | 'checked'
        | 'disabled'
        | 'selected'
        | 'expanded'
        | 'pressed'
        | 'focused'
        | 'hidden'
        | 'secure'
        | 'readonly'
        | 'empty',
        boolean
      >
    >
  >;
  /** Level of a heading node (`1` through `6` for a heading tag), or the one a list item, row, or tree item states; absent elsewhere. */
  readonly level?: number;
  /** Platform attributes, what `getAttribute` reads. */
  readonly attributes?: Readonly<Record<string, string>>;
  /**
   * The node's box in the top-level viewport's CSS pixels (`ViewportPoint`
   * space), for every node, including those inside nested documents: an
   * engine that measures a child document against its own viewport shifts
   * the boxes by the boundary element's before reporting them.
   */
  readonly rect?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  /**
   * The point an offset into the node is measured from, in `rect`'s space,
   * when it is not `rect`'s top-left corner: a document element's padding
   * box, inside its border, or the corner of a box a frame clipped `rect`
   * from. `tap({ position })` adds the offset to it.
   */
  readonly origin?: ViewportPoint;
  /**
   * Platform selector that addresses this node within its own document, when
   * the platform has one. It is structural, not semantic: it survives the
   * content changes that rename a node, and a runner may store it to re-find
   * the node cheaply on a later run. It is never part of the node's identity,
   * so whatever it resolves to is still checked before it is used.
   *
   * It SHOULD be anchored on an attribute naming the node or one of its
   * ancestors, and SHOULD be absent rather than positional all the way to the
   * document root: such a path is shifted by anything inserted above the node,
   * so it does not survive to the later run it exists for.
   */
  readonly selector?: string;
  /**
   * Enclosing nested-document chain as selectors of each boundary node,
   * outermost first. Absent for nodes in the main document.
   */
  readonly framePath?: readonly string[];
  /**
   * How many children the engine left out of `children` because they lie
   * wholly out of view, such as the rows of a long list scrolled away: a
   * scroll brings them into a later observation. Absent when the engine
   * listed every child it read. The harness shows the count on the node's
   * line, so a reader knows the list goes on.
   */
  readonly childrenOutOfView?: number;
  /** Child nodes. */
  readonly children?: readonly SemanticNode[];
}

/**
 * Viewport point in CSS pixels, origin at the top-left of the viewport: the
 * space `SemanticNode.rect` is in, and the space `Engine.performAt` dispatches in.
 * A point read off an observation's screenshot is divided by its scale to get here.
 */
export interface ViewportPoint {
  readonly x: number;
  readonly y: number;
}

/** Viewport size in CSS pixels: the box `SemanticNode.rect` and `ViewportPoint` are measured in. */
export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

/**
 * How much of a node's box is inside the viewport, after clipping by the
 * viewport and by every ancestor that clips its content (a scroll container,
 * `overflow: hidden`, a frame), as `Engine.measureViewportIntersection` measures it.
 * It says nothing about another node covering the box.
 */
export interface ViewportIntersection {
  /** Whether a positive area of the box is inside; false for a node with no box or an empty one. */
  readonly intersects: boolean;
  /**
   * The inside area over the whole box's area, from 0 to 1. Absent where
   * the platform reports only the visible part of a box, so the whole is
   * unknown.
   */
  readonly ratio?: number;
}

/**
 * Masked viewport pixels captured for one observation revision.
 *
 * e2e reads the image's size off the PNG's header, so an engine reports only
 * how the image relates to the CSS pixels of `SemanticNode.rect`, the space
 * actions dispatch in. Bytes without a readable PNG header fail the observation.
 */
export interface ObservationPixels {
  readonly data: Uint8Array;
  readonly mediaType: 'image/png';
  /**
   * How many logical units (CSS pixels on web, points on native) wide the
   * image is: e2e divides the image's pixel width by it for the scale. Absent
   * means the observation's viewport width, right for a capture of the
   * viewport; a capture of a wider surface sets that surface's width.
   */
  readonly logicalWidth?: number;
  /**
   * Image pixels per logical unit, for an engine that knows the ratio rather
   * than measuring it, such as a display's scale factor or 1 for a capture
   * taken at 1:1 logical scale. When set, `logicalWidth` is not read.
   */
  readonly scale?: number;
  /**
   * How far the page is scrolled, in CSS pixels, on a capture of the whole
   * page (`EngineObserveOptions.fullPage`): where the viewport's top-left
   * corner, and so every node rect, sits in the image. Absent means the
   * image starts at the viewport's corner.
   */
  readonly scroll?: { readonly x: number; readonly y: number };
}

/**
 * One deterministic action `perform` carries out on a node. The `swipe`
 * kind on the observation's root node is the viewport swipe: the agent's
 * `scroll` verb and `screen.swipe()` both arrive as `perform(root, swipe)`,
 * so a surface implements scrolling once.
 *
 * `press` takes one key in the `Key` grammar below.
 */
export type LocatorAction =
  | {
      readonly kind: 'tap' | 'doubleTap';
      /**
       * Keys held for the click, as a Shift-click extends a selection. Only
       * an engine that declares `actions.modifiers` receives it; the harness
       * refuses it for any other before dispatch.
       */
      readonly modifiers?: readonly KeyModifier[];
      /**
       * Set to `'mouse'` when the test called `click()` or `dblclick()` rather
       * than `tap()` or `doubleTap()`. An engine that emulates a touchscreen
       * sends a mouse click for it instead of a touch. Any other engine reads
       * it as a tap.
       */
      readonly pointer?: 'mouse';
    }
  | {
      readonly kind: 'secondaryTap';
      /** As on `tap`: only an engine that declares `actions.modifiers` receives it. */
      readonly modifiers?: readonly KeyModifier[];
    }
  | {
      /**
       * `count` taps in a row on one point: 3 or more, since 2 is
       * `doubleTap`. A browser reads them as one multi-click (a triple click
       * selects a paragraph); a device presses them at its own cadence,
       * which a gesture detector may not read as one. Not in
       * `LOCATOR_ACTION_KINDS`, so an engine lists it explicitly.
       */
      readonly kind: 'multiTap';
      readonly count: number;
      /** As on `tap`: only an engine that declares `actions.modifiers` receives it. */
      readonly modifiers?: readonly KeyModifier[];
      /** As on `tap`: set to `'mouse'` when the test called `click({ count })`. */
      readonly pointer?: 'mouse';
    }
  | {
      readonly kind:
        | 'check'
        | 'uncheck'
        | 'clear'
        | 'focus'
        | 'blur'
        | 'hover'
        | 'scrollIntoView';
    }
  | { readonly kind: 'longPress'; readonly durationMs?: number }
  | { readonly kind: 'fill'; readonly value: string; readonly sensitive: boolean }
  | { readonly kind: 'press'; readonly key: Key }
  | { readonly kind: 'selectOption'; readonly value: SelectOption }
  | { readonly kind: 'setInputFiles'; readonly paths: readonly string[] }
  | {
      readonly kind: 'setInputFilePayloads';
      /** In-memory files; an empty array clears the input. */
      readonly files: readonly { readonly name: string; readonly mimeType: string; readonly buffer: Uint8Array }[];
    }
  | { readonly kind: 'dragTo'; readonly target: NodeRef }
  | SwipeAction
  | {
      /**
       * Scrolls a container to one of its edges, as far as it goes. On a
       * node: the node when it scrolls along the edge's axis, else its
       * nearest ancestor that does; an engine that cannot tell which node
       * scrolls drags inside the node's own box. On the observation root:
       * the screen's main scrolling content, else what is under the
       * viewport's center. The engine resolves once the container
       * cannot scroll further toward `edge`, at once when it is there already
       * or nothing scrolls along that axis, and stops when the operation's
       * budget runs out. Not in `LOCATOR_ACTION_KINDS`, so an engine lists
       * it explicitly.
       */
      readonly kind: 'scrollTo';
      readonly edge: ScrollEdge;
    };

/**
 * A directional scroll gesture. `direction` is the direction the content
 * scrolls, so `'down'` reveals content below.
 */
export type SwipeAction = {
  readonly kind: 'swipe';
  readonly direction: ScrollDirection;
  /**
   * Fraction of the target box to scroll along `direction`, greater than `0`
   * and up to `1`. The box is the node itself, or the scroll container under
   * the viewport's center for the root. Touch engines may split a long
   * distance into multiple drags.
   */
  readonly distance: number;
  /**
   * Duration of each touch drag in milliseconds. Wheel engines ignore this
   * field. If the remaining timeout isn't enough for the drags, throw
   * `OPERATION_TIMEOUT` when no drag was sent, or `ACTION_MAY_HAVE_COMMITTED`
   * when some drags already went out. Attach an `OPERATION_TIMEOUT` cause in
   * both cases so `scrollUntilVisible` treats it as a timeout.
   */
  readonly durationMs: number;
  /** Set after rechecking the target on repeat swipes in `scrollUntilVisible()`, of the screen or of a locator, or in a replayed `scroll_to` text search. */
  readonly continuation?: true;
};

/** Every action kind; what an engine declares in `actions`. */
export type LocatorActionKind = LocatorAction['kind'];

/** The base locator action kinds. An engine lists a later kind beside them explicitly. Use KNOWN_LOCATOR_ACTION_KINDS to check an action kind. */
export const LOCATOR_ACTION_KINDS = [
  'tap',
  'doubleTap',
  'secondaryTap',
  'longPress',
  'fill',
  'clear',
  'press',
  'check',
  'uncheck',
  'focus',
  'hover',
  'scrollIntoView',
  'selectOption',
  'setInputFiles',
  'dragTo',
  'swipe',
] as const satisfies readonly LocatorActionKind[];

export const KNOWN_LOCATOR_ACTION_KINDS = [...LOCATOR_ACTION_KINDS, 'blur', 'setInputFilePayloads', 'multiTap', 'scrollTo'] as const satisfies readonly LocatorActionKind[];

/**
 * One action `performAt` carries out at a viewport point, with no node
 * behind it: the pointer half of the action vocabulary, for a surface that
 * has pixels and coordinates where the tree lists nothing (a canvas, a map, a
 * desktop shell, a game), and for a test that names a point outright
 * (`screen.tapAt`, `screen.swipe({ from, to })`, `tap({ position })`). The
 * kinds are the pointer subset of `LocatorAction` with the same meanings;
 * `dragTo` ends at a second point, and `swipe` is a scroll gesture started at
 * the point. `swipeTo` is the one kind with no node form: the finger's path
 * from the point to `target`, a touch swipe on a device and a pointer drag on
 * a document platform, which is distinct from `dragTo` where a platform holds
 * before it drags.
 */
export type PointerAction =
  | {
      readonly kind: 'tap';
      /**
       * Set to `'mouse'` when the test called `click({ position })` rather
       * than `tap({ position })` or `screen.tapAt()`. An engine that emulates
       * a touchscreen sends a mouse click for it instead of a touch. Any
       * other engine reads it as a tap.
       */
      readonly pointer?: 'mouse';
    }
  | { readonly kind: 'doubleTap' | 'secondaryTap' | 'hover' }
  | { readonly kind: 'longPress'; readonly durationMs?: number }
  | { readonly kind: 'dragTo'; readonly target: ViewportPoint }
  | Omit<SwipeAction, 'continuation'>
  | {
      readonly kind: 'swipeTo';
      readonly target: ViewportPoint;
      readonly durationMs?: number;
    };

/** Every pointer action kind; what an engine declares in `pointerActions`. */
export type PointerActionKind = PointerAction['kind'];

/** The closed list of pointer action kinds, in contract order; the type is derived from it. */
export const POINTER_ACTION_KINDS = [
  'tap',
  'doubleTap',
  'secondaryTap',
  'longPress',
  'hover',
  'dragTo',
  'swipe',
  'swipeTo',
] as const satisfies readonly PointerActionKind[];

/**
 * The key grammar of `press`, shared by every engine so a test's key names are
 * portable: zero or more modifiers and one key, joined by `+`.
 *
 * - Modifiers: `Shift`, `Control`, `Alt`, `Meta`, `ControlOrMeta` (Control on
 *   Windows and Linux, Meta on macOS).
 * - Named keys: those in `KEY_NAMES` (`Enter`, `Escape`, `Tab`, `Backspace`,
 *   `Delete`, `ArrowUp`..., `Home`, `End`, `PageUp`, `PageDown`, `Insert`,
 *   `Space`, `F1`..`F12`).
 * - Any single printable character (`a`, `A`, `1`, `$`), typed as itself.
 *
 * `Control+a`, `Shift+Tab`, `Enter`, `$`. A platform without a key maps it
 * or throws `UNSUPPORTED_CAPABILITY`; it never reinterprets the spelling.
 * `parseKey` is the one parser, exported so no engine carries its own.
 */
export type Key = string;

export const KEY_MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta', 'ControlOrMeta'] as const;
export type KeyModifier = (typeof KEY_MODIFIERS)[number];

export const KEY_NAMES = [
  'Enter',
  'Escape',
  'Tab',
  'Backspace',
  'Delete',
  'Insert',
  'Space',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
] as const;
export type KeyName = (typeof KEY_NAMES)[number];

/** One parsed `press` key: its modifiers and either a named key or a single character. */
export interface ParsedKey {
  /** Modifiers, in the order written. */
  readonly modifiers: readonly KeyModifier[];
  /** The key itself. */
  readonly key: { readonly kind: 'named'; readonly name: KeyName } | { readonly kind: 'char'; readonly char: string };
}

const MODIFIER_SET: ReadonlySet<unknown> = new Set(KEY_MODIFIERS);

export function isKeyModifier(value: unknown): value is KeyModifier {
  return MODIFIER_SET.has(value);
}

const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;
const NAME_SET: ReadonlySet<string> = new Set(KEY_NAMES);

/**
 * Parses a `press` key against the grammar; `undefined` when it does not
 * conform (an unknown name, a repeated modifier, a bare modifier, or several
 * characters). A literal `+` is the character after the last separator, so
 * `Shift++` presses `+` with Shift held.
 */
export function parseKey(key: string): ParsedKey | undefined {
  if (key === '') return undefined;
  if (key === '+') return { modifiers: [], key: { kind: 'char', char: '+' } };
  const parts = key.endsWith('+') && key.length > 1 ? [...key.slice(0, -2).split('+'), '+'] : key.split('+');
  const last = parts.pop();
  if (last === undefined || last === '') return undefined;
  const modifiers: KeyModifier[] = [];
  for (const part of parts) {
    if (!isKeyModifier(part) || modifiers.includes(part)) return undefined;
    modifiers.push(part);
  }
  if (NAME_SET.has(last)) return { modifiers, key: { kind: 'named', name: last as KeyName } };
  if ([...last].length === 1 && !NON_PRINTABLE.test(last)) return { modifiers, key: { kind: 'char', char: last } };
  return undefined;
}

/** The closed engine error code set; the type is derived from it, so the two cannot drift. */
export const ENGINE_ERROR_CODES = [
  'NODE_STALE',
  'FRAME_NOT_FOUND',
  'FRAME_AMBIGUOUS',
  'NOT_ACTIONABLE',
  'ACTION_MAY_HAVE_COMMITTED',
  'OPERATION_TIMEOUT',
  'CANCELLED',
  'UNSUPPORTED_CAPABILITY',
  'INVALID_STATE',
  'APP_UNREACHABLE',
  'ENGINE_FAILURE',
] as const;

/** One of `ENGINE_ERROR_CODES`. */
export type EngineErrorCode = (typeof ENGINE_ERROR_CODES)[number];

export const RETRYABLE_ENGINE_ERROR_CODES: ReadonlySet<EngineErrorCode> = new Set([
  'NODE_STALE',
  'FRAME_NOT_FOUND',
]);

/**
 * The error contract an engine throws across the seam. Retryability is closed
 * to `RETRYABLE_ENGINE_ERROR_CODES`; any other retryable claim is coerced to
 * a non-retryable `ENGINE_FAILURE` so an engine can never talk the harness
 * into repeating an action that may have committed.
 */
export class EngineError extends Error {
  /** One of `ENGINE_ERROR_CODES`. */
  readonly code: EngineErrorCode;
  /** Whether the runner may re-resolve and retry; only `RETRYABLE_ENGINE_ERROR_CODES` can be. */
  readonly retryable: boolean;

  constructor(
    code: EngineErrorCode,
    message: string,
    options: { retryable: boolean; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    captureFailureStack(this, new.target);
    this.name = 'EngineError';
    if (options.retryable && !RETRYABLE_ENGINE_ERROR_CODES.has(code)) {
      this.code = 'ENGINE_FAILURE';
      this.retryable = false;
      return;
    }
    this.code = code;
    this.retryable = options.retryable;
  }
}

/**
 * Whether an abort reason is the timeout of an `EngineCall`, as opposed to a
 * cancellation: an `OPERATION_TIMEOUT` engine error from any copy of the
 * contract.
 */
export function isTimeoutReason(reason: unknown): boolean {
  if (typeof reason !== 'object' || reason === null) return false;
  const { name, code } = reason as { readonly name?: unknown; readonly code?: unknown };
  return name === 'EngineError' && code === 'OPERATION_TIMEOUT';
}

