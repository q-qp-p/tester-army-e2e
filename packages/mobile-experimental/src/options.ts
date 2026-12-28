import type { LaunchArguments } from '@e2e-dev/core';
import type { PermissionState } from './wire.ts';

export type MobileAppOptions = (
  | { readonly bundleId: string; readonly appPath?: string | undefined }
  | { readonly appPath: string; readonly bundleId?: string | undefined }
) & {
  readonly launchArguments?: LaunchArguments | undefined;
  readonly permissions?: LaunchPermissions | undefined;
  readonly linkBase?: string | undefined;
};

export type MobilePlatform = 'ios' | 'android';

/** Every permission the engine can grant, deny, or reset on an app: what an engine's `app.permissions` and `app.open` may name. */
export const DEVICE_PERMISSIONS = [
  'camera',
  'microphone',
  'photos',
  'contacts',
  'notifications',
  'calendar',
  'location',
  'reminders',
  'motion',
  'siri',
  'media-library',
] as const;

/** Permissions the engine can grant, deny, or reset on an app. */
export type DevicePermission = (typeof DEVICE_PERMISSIONS)[number];

/**
 * Permissions an app holds when it launches, by name, or `'all'` to grant
 * every one the platform can. On Android that is each runtime permission the
 * app declares; the rest are skipped. On an iOS simulator it is each privacy
 * service the runtime can set, location `always` included. The simulator
 * refuses to set notifications.
 */
export type LaunchPermissions = Readonly<Partial<Record<DevicePermission, PermissionState>>> | 'all';

/** Settings for the app and the device. */
export interface MobileOptions<Platform extends MobilePlatform = MobilePlatform> {
  readonly app: MobileAppOptions;
  /** Platform the target's device runs. */
  readonly platform: Platform;
  /**
   * Device to use: a simulator or emulator by name, simulator UDID, or
   * emulator serial (`emulator-5554`), or a connected phone by name, by its
   * UDID on iOS or its adb serial on Android. `apksim:<instance>` runs the
   * APK as an unsandboxed process of this computer, and is only ever used
   * when it is named. A list
   * is a pool: `provision` hands the run at most one worker per entry, so
   * `workers` at or above the pool size runs the target's files across every
   * device at once. `E2E_DEVICE` in the environment (`e2e run --device`)
   * names one local device in place of this option. Omitted, the pool is every booted device
   * of the platform at `provision` that no other session drives, as
   * many as the run has slots. In CI (`CI=true`), `provision` fails with
   * `INVALID_CONFIG` listing the booted devices when more free booted devices
   * match than this run's slots (`min(workers, runnable work units)`; fewer
   * runnable work units, such as a single-unit run, `--last-failed` retry, or
   * standalone `launch()`, need fewer slots than `workers`). A paired iPhone or iPad that is reachable (USB or network) counts as booted and
   * joins the pool. With none booted, the engine boots a shut-down one: on
   * iOS an iPhone over an iPad over an Apple TV, on Android a phone or tablet
   * over a TV, then the newest OS, then name order (a stopped Android emulator
   * reports no OS version, so the name decides). With every booted one held,
   * `provision` fails.
   */
  readonly device?: string | readonly string[] | undefined;
  /**
   * Prefix of the session's name, `e2e` by default: worker `n` drives its
   * device under `<session>-<run id>-t<target hash>-<n>`, and a second context
   * beside it under that name with `-ctx-<id>` added. The name labels the
   * session in `context.metadata`, `context.unstable_raw`, and errors. One
   * session at a time drives a device, and a run holds its devices until it
   * ends, over every process of this user on the machine.
   */
  readonly session?: string | undefined;
  /**
   * What an observation captures. `full` (default) includes static text, so
   * judgments can read values; `interactive` keeps only actionable nodes, and
   * on Android the text that names one, and is cheaper on screens with long
   * lists.
   */
  readonly snapshot?: 'full' | 'interactive' | undefined;
  /**
   * The unit of element boxes, the viewport, and points on Android. `dp`
   * (default) uses density-independent pixels, like points on iOS. `px`
   * keeps the screen's physical pixels, for a suite written in them. Android
   * only: iOS always uses points, and an iOS target that sets it fails with
   * `INVALID_CONFIG`.
   */
  readonly coordinates?: (Platform extends 'android' ? 'dp' | 'px' : never) | undefined;
  /**
   * How long the UI must hold still after a tap, fill, screen scroll, or
   * back before the agent observes again, in milliseconds; `false` skips the
   * wait. The wait keeps that observation off a transition frame; the runner's
   * own polling (`expect`, actions waiting for their node) covers the rest,
   * so a short window suffices. Default 150.
   * Every frame of a running animation changes the tree, so a 150 ms
   * window still catches a transition in flight; raise it for slow devices
   * or apps that settle in stages, or lower it to 0 to keep only the first
   * re-observation. A test's steps do not settle, except `screen.back()`:
   * `expect` verifies their outcome, and `transition` covers a control that is
   * still arriving.
   */
  readonly settle?: number | false | undefined;
  /**
   * Milliseconds a test step may wait after the last action for the screen to
   * finish changing before acting on a control. Default `500`. Raise it for
   * slower transitions, or set it to `0` to turn off transition waits. Setting
   * `0` does not turn off the 2-second checks after Android launch or
   * gestures. See https://e2e.com/docs/reference/mobile#transition for full
   * rules.
   */
  readonly transition?: number | undefined;
  /**
   * Whether a video the engine records marks where a finger touches the
   * screen. Default `false`, which records the plain screen.
   */
  readonly videoTouches?: boolean | undefined;
}
