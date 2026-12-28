import type { App, WindowScreen } from '@e2e-dev/core';
import type { EngineExtensionOf, ContextBase, WindowScreens } from '@e2e-dev/core/engine';
import type { DesktopPlatform } from './options.ts';

/** Mouse button for `screen.mouse.down` and `screen.mouse.up`. */
export type DesktopMouseButton = 'left' | 'right' | 'middle';

/** Options for `screen.mouse.move`. */
export interface DesktopMouseMoveOptions {
  /**
   * Number of pointer events along the path from the previous `move()`
   * position to `(x, y)` (whole number from `1` to `1000`). The first `move()`
   * in a session, or one after another physical pointer action, jumps directly
   * to `(x, y)` in a single event so the cursor never sweeps across other apps.
   * Default: `1` when no button is held; while dragging, interpolated steps
   * along the path.
   */
  readonly steps?: number | undefined;
  /** Deadline in milliseconds; defaults to `actionTimeout`. */
  readonly timeout?: number | undefined;
}

/** Options for `screen.mouse.down` and `screen.mouse.up`. */
export interface DesktopMouseButtonOptions {
  /** Mouse button to press or release. Default: `'left'`. */
  readonly button?: DesktopMouseButton | undefined;
  /** Deadline in milliseconds; defaults to `actionTimeout`. */
  readonly timeout?: number | undefined;
}

/**
 * Physical pointer input to one window, in window points (from its top-left
 * corner). Requires `desktop({ physicalInput: true })`.
 */
export interface DesktopMouse {
  /**
   * Moves the real pointer to `(x, y)` in this window. While a button is held
   * down, sends drag events so the app receives continuous drag updates and
   * stays paused in the drag until `up()`.
   */
  move(x: number, y: number, options?: DesktopMouseMoveOptions): Promise<void>;
  /**
   * Presses a mouse button at the pointer's current position in this window
   * without releasing it; call `move(x, y)` first. Left button by default.
   */
  down(options?: DesktopMouseButtonOptions): Promise<void>;
  /**
   * Releases a mouse button held on this screen (the screen that pressed it or
   * last dragged it); left button by default. A button that is not held on this
   * screen does nothing.
   */
  up(options?: DesktopMouseButtonOptions): Promise<void>;
}

/** One window of a desktop app as a screen of the test's `context`. */
export interface DesktopScreen extends WindowScreen {
  /** Physical pointer input in this window's coordinates. Requires `desktop({ physicalInput: true })`. */
  readonly mouse: DesktopMouse;
}

/** What `context.metadata` reads on a desktop target. */
export interface DesktopMetadata {
  /** The version of the package the native driver came from. */
  readonly driverVersion: string;
}

/** A desktop target adds driver metadata and physical mouse input to core's window context. */
export type DesktopExtension = EngineExtensionOf<DesktopContext, false>;

/**
 * A desktop test's `context`: the app, with every window it has open as a
 * screen, launched with `app.open()` and quit with `app.close()`.
 * The desktop runtime serves one context at a time.
 */
export interface DesktopContext<Platform extends DesktopPlatform = DesktopPlatform> extends ContextBase<Platform, DesktopMetadata>, WindowScreens<DesktopScreen> {
  readonly screen: DesktopScreen;
  readonly app: App;
}
