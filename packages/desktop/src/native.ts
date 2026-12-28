// Written by `node scripts/native/build-native.ts desktop --types` from crates/e2e-desktop-napi. Do not edit.
import type { Envelope, Launched, Pressed, RawMenuItem, RawMenuLevelItem, RawWindow, Reopened, RunningCopy } from './driver.ts';
import type { RawSnapshot } from './nodes.ts';

/** One action on the element a ref names. */
export declare function act(options: ActOptions): Promise<Envelope<unknown>>

export interface ActOptions {
  /** The ref a snapshot handed out. */
  ref: string
  /** `click`, `doubleClick`, `rightClick`, `focus`, `clear`, `check`, `uncheck`, `scrollTo`, `hover`, `setValue`, `selectAll`, `select`, `scroll`, or `type`. */
  action: string
  value?: string
  direction?: string
  pages?: number
  physical?: boolean
  /** Names this action's run, so `cancelInput` can stop it before it sends input. */
  inputId?: number
  timeoutMs: number
}

/** Stops the call (`act`, `typeText`, `press`, `pointer`, `mouseMove`, `mouseDown`, `mouseUp`, `launch`, `reopen`, `focusWindow`, `closeWindow`) that was given `inputId`: it sends no input from then on, though what it sent stays sent. */
export declare function cancelInput(inputId: number): void

/**
 * Checks that a key combo can be pressed on this computer's keyboard layout, the way `press` reads it, and sends nothing: a
 * caller that moves focus first can refuse a combo the layout cannot type before anything changed.
 */
export declare function checkCombo(combo: string): Promise<Envelope<unknown>>

/** Closes a window as its close button does. `inputId` names it, so `cancelInput` stops it before the button is pressed. */
export declare function closeWindow(pid: number, windowIdText: string, inputId?: number | undefined | null, timeoutMs?: number | undefined | null): Promise<Envelope<unknown>>

/** Brings a window and its app forward. `inputId` names it, so `cancelInput` stops it before it changes the focus. */
export declare function focusWindow(pid: number, windowIdText: string, inputId?: number | undefined | null, timeoutMs?: number | undefined | null): Promise<Envelope<unknown>>

/** Drops the refs of a process that quit. */
export declare function forgetProcess(pid: number): void

/**
 * Whether the app shows in the Dock; `null` when no app runs as `pid`. An app that does not, such as a menu bar app,
 * may run with no window at all.
 */
export declare function inDock(pid: number): boolean | null

/**
 * A fresh id for one call's input (`act`, `typeText`, `press`, `pointer`, `mouseMove`, `mouseDown`, `mouseUp`, `launch`, `reopen`, `focusWindow`, `closeWindow`), unique in the process: every Node worker
 * thread shares the addon, and with it the ids `cancelInput` reaches.
 */
export declare function inputId(): number

/** Starts a new instance of an app. */
export declare function launch(options: LaunchOptions): Promise<Envelope<Launched>>

export interface LaunchOptions {
  path?: string
  bundleId?: string
  arguments: Array<string>
  /** The whole environment the app is started with, beside launchd's own. */
  environment: Record<string, string>
  /** Marks the process the launch starts, as `E2E_DESKTOP_LAUNCH`. */
  token: string
  activate: boolean
  timeoutMs: number
  /** How long the search for the launched process may take once `open` has exited. */
  claimMs: number
  /** Names the launch, so `cancelInput` can stop it before it starts the app. */
  inputId?: number
}

/** The windows of a process. */
export declare function listWindows(pid: number): Promise<Envelope<readonly RawWindow[]>>

/** Every item of an app's menu bar, with their submenus, read with the menus closed. */
export declare function menuBar(pid: number, timeoutMs: number): Promise<Envelope<readonly RawMenuItem[]>>

/** Presses the menu item a path of titles names, as choosing it from the open menu does, with the menus closed. */
export declare function menuClick(options: MenuClickOptions): Promise<Envelope<unknown>>

export interface MenuClickOptions {
  pid: number
  /** One title per level from the menu bar down, each matched exactly: `["File", "Save"]`. */
  path: Array<string>
  /** Per level of `path`, the titles of every item the caller read there; a level that reads otherwise now is refused. */
  titles: Array<Array<string>>
  /** Names this press, so `cancelInput` can stop it before the item is pressed. */
  inputId?: number
  timeoutMs: number
}

/**
 * The items of one menu of an app's menu bar, the one a path of titles opens, read with the menus closed and without
 * reading any other menu.
 */
export declare function menuLevel(options: MenuLevelOptions): Promise<Envelope<readonly RawMenuLevelItem[]>>

export interface MenuLevelOptions {
  pid: number
  /** One title per level from the menu bar down, each matched exactly; empty for the menu bar's own items. */
  path: Array<string>
  timeoutMs: number
}

/** Presses a physical mouse button down at `(x, y)` without releasing it. */
export declare function mouseDown(options: MouseDownOptions): Promise<Envelope<unknown>>

export interface MouseDownOptions {
  x: number
  y: number
  /** `left`, `right`, or `middle`. */
  button: string
  /** Names the session holding the pointer (an id from `inputId`). */
  pointerHolder: number
  /** Names this press, so `cancelInput` can stop it before it sends input. */
  inputId?: number
  timeoutMs: number
  target?: PointerTarget
}

/** Moves the real pointer to `(x, y)` on screen, sending drag events while `pointerHolder` holds a mouse button down. */
export declare function mouseMove(options: MouseMoveOptions): Promise<Envelope<unknown>>

export interface MouseMoveOptions {
  x: number
  y: number
  /** Number of pointer events along the path from the last point to `(x, y)`. Default: `1` when no button is held, or interpolated steps while dragging. */
  steps?: number
  /** Names the session holding the pointer (an id from `inputId`), so held buttons send drag events and `releasePointer` can release them on cleanup. */
  pointerHolder: number
  /** Names this move, so `cancelInput` can stop it before it sends input. */
  inputId?: number
  timeoutMs: number
  target?: PointerTarget
}

/** Releases a physical mouse button held by `pointerHolder` at its last posted point. A button not held by `pointerHolder` is a no-op. */
export declare function mouseUp(options: MouseUpOptions): Promise<Envelope<unknown>>

export interface MouseUpOptions {
  /** `left`, `right`, or `middle`. */
  button: string
  /** Names the session holding the pointer (an id from `inputId`). */
  pointerHolder: number
  /** Names this release, so `cancelInput` can stop it before it sends input. */
  inputId?: number
  timeoutMs: number
}

/**
 * Physical pointer input at a point on screen: `tap`, `doubleTap`, `secondaryTap`, or `hover`. `inputId` names it, so
 * `cancelInput` stops what it has yet to send. With `target`, no click goes once another window, a new sheet, or
 * another app took the focus from that window.
 */
export declare function pointer(x: number, y: number, kind: string, inputId?: number | undefined | null, timeoutMs?: number | undefined | null, target?: PointerTarget | undefined | null): Promise<Envelope<unknown>>

/** The window a point was taken in, which must still take the click when it goes. */
export interface PointerTarget {
  pid: number
  windowId: string
  /** Whether a sheet on the window held its focus when the point was taken. */
  sheet: boolean
  /**
   * That sheet's key, as `listWindows` gave it (`sheet_id`): another sheet in its place, or one with no key, does not
   * take the click.
   */
  sheetId?: string
  /** The point is on a node with no ref, which takes no click of its own: no control may be under it when it goes. */
  content?: boolean
}

/**
 * Presses a key combo into a window. A Copy or Cut done in an app in the background answers the text it took as
 * `copied`, which is never put on the system clipboard.
 */
export declare function press(options: PressOptions): Promise<Envelope<Pressed>>

export interface PressOptions {
  pid: number
  windowId: string
  /** A combo such as `cmd+a` or `return`. */
  combo: string
  physical: boolean
  /** A ref whose element must still hold the app's focus when the key goes: a locator's control. */
  focusedRef?: string
  /**
   * Whether Select All, Copy, Cut, and Paste into an app in the background are done on its focused text through
   * accessibility, without physical input on macOS. The press then answers the text a Copy or Cut took as `copied`,
   * which the caller keeps for a later `paste`. Off unless set: a caller that keeps no copied text gets the key.
   */
  backgroundEdits?: boolean
  /** The text a Paste into an app in the background inserts: what the session copied last. The system clipboard is never read. */
  paste?: string
  /** Names this press, so `cancelInput` can stop it before it sends the key. */
  inputId?: number
  /**
   * Names the session pressing, an id from `inputId`: before a Copy or Cut the general pasteboard is saved, and
   * `releaseClipboard` with the same id puts it back. macOS only; the Windows backend keeps no clipboard.
   */
  clipboardHolder?: number
  timeoutMs: number
}

/**
 * Every process the worker may signal that carries the launch `token`, and their descendants; `null` when the processes cannot be listed. It reads
 * every process, which takes tens of milliseconds, so it runs on a blocking thread, off the JavaScript thread.
 */
export declare function processesCarrying(token: string): Promise<Array<number> | null>

/** When a process started, in microseconds since the epoch; `null` when it is not running. */
export declare function processStarted(pid: number): number | null

/**
 * Ends the hold of `holder` (a `clipboardHolder` given to `press`) on the clipboard. Once no session holds it, the
 * clipboard saved before the first Copy or Cut goes back, unless something other than a session's key wrote it since.
 * Answers whether it went back. Never reports what the clipboard holds. The Windows backend keeps none.
 */
export declare function releaseClipboard(holder: number): Promise<Envelope<{ readonly restored: boolean }>>

/**
 * Releases every physical mouse button still held by `holder` (a `pointerHolder` given to `mouseDown`) and clears its
 * pointer state. Answers how many buttons were released.
 */
export declare function releasePointer(holder: number): Promise<Envelope<{ readonly released: number }>>

/**
 * Sends a running app that shows no window the reopen event, as a click on its Dock icon does, without bringing it
 * forward, and waits a moment for the window it opens. `started` is when the attached copy started (microseconds since
 * the epoch): a later process given the same id is refused. `inputId` names the call, so `cancelInput` stops it before
 * the event goes.
 */
export declare function reopen(pid: number, started: number | undefined | null, inputId: number | undefined | null, timeoutMs: number): Promise<Envelope<Reopened>>

/** The copies of an app that run now, for a session that attaches to one rather than launching its own. */
export declare function runningCopies(options: RunningOptions): Promise<Envelope<readonly RunningCopy[]>>

export interface RunningOptions {
  path?: string
  bundleId?: string
}

/** Whether the screen is locked; `null` when that cannot be told. */
export declare function screenLocked(): boolean | null

/** Captures a window into a PNG file; answers the display's scale. */
export declare function screenshot(options: ScreenshotOptions): Promise<Envelope<{ readonly scale_factor: number }>>

export interface ScreenshotOptions {
  windowId: string
  path: string
  timeoutMs: number
}

/** One window's accessibility tree. */
export declare function snapshot(options: SnapshotOptions): Promise<Envelope<RawSnapshot>>

export interface SnapshotOptions {
  pid: number
  windowId: string
  maxDepth: number
  interactive: boolean
  /**
   * Read the items of a long list that are out of view too, after the rest of the window, as far as the node budget
   * and the deadline go; without it they are left out and counted (`elided`). The Windows backend reads every item
   * it reaches in order, either way.
   */
  offscreenItems: boolean
  timeoutMs: number
}

/**
 * The permissions this process holds. The driver's version is the version of the package it ships in, which the
 * loader reads; the crate itself is never versioned.
 */
export declare function status(): Status

export interface Status {
  accessibility: boolean
  screenRecording: boolean
}

/**
 * The app's status items in the menu bar, as a snapshot of their own: an `application` holding a `menubar` of one
 * node per item, with its open menu or the popover it shows. `null` when the app shows none, as every app on Windows
 * does: its notification area icons are not read.
 */
export declare function statusItems(options: StatusItemsOptions): Promise<Envelope<RawSnapshot | null>>

export interface StatusItemsOptions {
  pid: number
  maxDepth: number
  interactive: boolean
  /**
   * Read the items of a long list in an open menu or popover that are out of view too, as `SnapshotOptions` does
   * for a window; without it they are left out and counted (`elided`).
   */
  offscreenItems: boolean
  timeoutMs: number
}

/** Types text as keystrokes into a window of `pid`, without naming a focused control. */
export declare function typeText(options: TypeTextOptions): Promise<Envelope<unknown>>

export interface TypeTextOptions {
  pid: number
  windowId: string
  text: string
  physical: boolean
  /** Names this typing run, so `cancelInput` can stop it before it sends more keys. */
  inputId?: number
  timeoutMs: number
}
