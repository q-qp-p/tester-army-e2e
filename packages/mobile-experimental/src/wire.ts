// Written by `WRITE_WIRE=1 cargo test -p e2e-mobile-core wire_ts` from crates/e2e-mobile-core/src/types.rs. Do not edit.

export type Envelope<T> = { ok: true; value: T } | { ok: false; error: DriverFailure };

export type Platform = "ios" | "android";

export type DeviceKind = "simulator" | "emulator" | "device" | "tv";

/**
 * The module that drives a device.
 */
export type DeviceBackend = "ios-sim" | "ios-xctest" | "android" | "apksim";

export type DeviceInfo = {
/**
 * A simulator or iPhone's UDID, an Android serial, or `apksim:<instance>`.
 */
id: string, name: string, platform: Platform, kind: DeviceKind,
/**
 * The backend that lists the device, and drives it unless a session names another.
 */
backend: DeviceBackend, osVersion?: string,
/**
 * Ready for a session with no boot: a booted simulator or emulator, or a phone that can be reached.
 */
booted: boolean, };

/**
 * The devices of a platform. A backend that could not list its own is named in `warnings`, while another one's devices
 * are still here.
 */
export type DeviceList = { devices: Array<DeviceInfo>, warnings: Array<string>, };

/**
 * The unit an Android session measures in; iOS always uses points.
 */
export type AndroidCoordinates = "dp" | "px";

export type DeviceSessionConfig = { platform: Platform, deviceId: string,
/**
 * Omitted, the platform decides: an Android id that starts with `apksim:` is one of apksim's, and an iOS
 * one that is a UUID is a simulator's.
 */
backend?: DeviceBackend,
/**
 * Android only; `dp` when omitted.
 */
coordinates?: AndroidCoordinates,
/**
 * The ADB server that reaches an Android device. Omitted, it is the one `adb` itself would use, which is started when
 * it does not run yet.
 */
adbHost?: string,
/**
 * 5037 when omitted.
 */
adbPort?: number, };

export type SessionInfo = { sessionId: string, device: DeviceInfo, backend: DeviceBackend, unit: CoordinateUnit,
/**
 * Screen pixels per unit when the session opened. A snapshot carries its own, since a density can change.
 */
scale: number, };

export type Rect = { x: number, y: number, width: number, height: number, };

export type Point = { x: number, y: number, };

export type ViewportSize = { width: number, height: number, };

export type Orientation = "portrait" | "portrait-upside-down" | "landscape-left" | "landscape-right";

export type CoordinateUnit = "pt" | "dp" | "px";

/**
 * The software keyboard. `unknown` is an answer of its own: a keyboard that could not be read is never reported absent.
 */
export type KeyboardInfo = { "state": "visible", frame: Rect, } | { "state": "absent" } | { "state": "unknown" };

/**
 * Whether a control is checked: `true`, `false`, or `"mixed"`.
 */
export type Checked = boolean | Mixed;

export type Mixed = "mixed";

/**
 * One element of the tree. The nodes of a snapshot are in depth-first order, so a node's parent is the nearest one
 * before it with a smaller `depth`. A text that the platform did not report is absent, never empty.
 */
export type RawNode = {
/**
 * The node's position in the snapshot.
 */
index: number, depth: number,
/**
 * What the platform calls the element: an XCTest type with no prefix (`Button`), or an Android class
 * (`android.widget.Button`).
 */
role: string,
/**
 * The UIKit class behind the element, when it was read.
 */
subrole?: string,
/**
 * The role an app described in words (`radio button`), as Android reports it. On iOS, React Native puts it at the
 * start of `value`, and the backend copies it here.
 */
roleDescription?: string,
/**
 * The text the element shows, or its accessibility label when it shows none.
 */
label?: string,
/**
 * An Android content description that differs from `label`.
 */
contentDescription?: string, value?: string,
/**
 * An accessibility identifier, or an Android resource id.
 */
identifier?: string, placeholder?: string,
/**
 * All zero when the platform gave the element no frame.
 */
rect: Rect, enabled: boolean, selected: boolean,
/**
 * Absent on a control that cannot be checked.
 */
checked?: Checked, focused: boolean,
/**
 * A password field: its `value` is never read.
 */
secure: boolean,
/**
 * Absent when the platform did not say; the role decides then.
 */
editable?: boolean,
/**
 * The field shows its placeholder, so `label` and `value` are not its content.
 */
hintShowing: boolean, heading: boolean, scrollable: boolean,
/**
 * A descendant outside this scroller's frame passed UIKit's hit test with a visible point on screen.
 */
overflows?: boolean,
/**
 * Content a vertical scroller holds above what it shows.
 */
hiddenAbove: boolean,
/**
 * Content a vertical scroller holds below what it shows.
 */
hiddenBelow: boolean,
/**
 * A tap at the node's center reaches it: on screen, enabled, and with nothing in front.
 */
hittable: boolean,
/**
 * Keeps a touch from what is behind it. Absent when the platform did not say; the role decides then.
 */
touchable?: boolean,
/**
 * The system says the user cannot see the node.
 */
invisible: boolean,
/**
 * The names of the accessibility actions the app defined on the node.
 */
actions?: Array<string>,
/**
 * The Android view behind the node, by a number it keeps for as long as it lives.
 */
viewId?: number, windowId?: string, windowTitle?: string,
/**
 * The app that owns the node, when it is not the snapshot's: a system bar, an alert, the keyboard.
 */
bundleId?: string, appName?: string,
/**
 * Part of the software keyboard, its suggestion bar included.
 */
onKeyboard: boolean, };

export type RawSnapshot = { nodes: Array<RawNode>,
/**
 * Where the secure fields are that `nodes` leaves out as hidden. A screenshot can still show one, so it is masked there.
 */
hiddenSecure?: Array<Rect>, viewport: ViewportSize,
/**
 * Screenshot pixels per unit of `rect`.
 */
scale: number, unit: CoordinateUnit, orientation: Orientation, appName?: string, appBundleId?: string, keyboard: KeyboardInfo,
/**
 * Nodes were left out, so one that is missing here may still be on screen.
 */
truncated: boolean, warnings: Array<string>, captureMs: number, };

export type AppOpenParams = {
/**
 * May be left out only with a `url`, which Android then opens in the app that handles it.
 */
bundleId?: string,
/**
 * A link to open in the app. It is what starts one that does not run, unless iOS would open the link elsewhere or the app
 * needs arguments, which a link cannot carry there.
 */
url?: string,
/**
 * Ends a running copy first. Without it, a running app comes to the front as it is.
 */
relaunch: boolean,
/**
 * The process arguments on iOS; on Android, `am start` options such as `--es name value`.
 */
arguments: Array<string>,
/**
 * iOS only.
 */
environment: { [key in string]: string }, };

export type AppInstallParams = {
/**
 * An absolute path to an `.app`, `.ipa`, or `.apk`.
 */
path: string,
/**
 * The app a reinstall removes. The build names itself when this is left out.
 */
bundleId?: string,
/**
 * Removes the installed app and its data first.
 */
reinstall: boolean, };

export type InstalledAppInfo = { bundleId: string, name?: string, version?: string,
/**
 * Shipped with the system.
 */
system: boolean, };

export type ForegroundAppInfo = { bundleId: string, name?: string, pid?: number, };

export type SnapshotParams = {
/**
 * Leaves out nodes that only hold text or layout.
 */
interactiveOnly: boolean, maxDepth?: number,
/**
 * Children read per node. A node with more marks the snapshot `truncated`.
 */
maxChildren?: number,
/**
 * Whether a screenshot goes with it, which needs `hidden_secure`. An iOS simulator is read a second time for that.
 */
forScreenshot?: boolean, };

export type ImageFormat = "png" | "jpeg";

export type ScreenshotParams = { format: ImageFormat,
/**
 * JPEG quality from 1 to 100.
 */
quality?: number,
/**
 * Shows a fixed time and full signal while the screen is captured, so two captures compare.
 */
normalizeStatusBar: boolean, };

/**
 * The element an action was aimed at, as the snapshot that resolved it read it. With it, a backend finds the element
 * again and acts once it holds still, at the center it has by then; without it, the action goes to its point as given.
 */
export type NodeTarget = { role: string, identifier?: string, label?: string, rect: Rect, parent?: NodeTargetParent,
/**
 * A password field that a text is for. One that shows what is in it is another field.
 */
secure?: boolean,
/**
 * The texts shown inside an element that nothing of its own tells from others. One that shows others is another element.
 */
content?: Array<string>, };

export type NodeTargetParent = { role: string, identifier?: string, label?: string, };

export type TapParams = { point: Point, target?: NodeTarget, };

export type MultiTapParams = { point: Point, count: number,
/**
 * Between one tap and the next. Omitted, the taps are close enough to count as a double tap.
 */
intervalMs?: number, target?: NodeTarget, };

export type LongPressParams = { point: Point, durationMs: number, target?: NodeTarget, };

/**
 * A finger that moves from one point to another and lifts there.
 */
export type SwipeParams = { from: Point, to: Point, durationMs: number, };

/**
 * A press that picks an element up, carries it, and drops it.
 */
export type DragParams = { from: Point, to: Point,
/**
 * The press before the finger moves.
 */
holdMs: number, durationMs: number, target?: NodeTarget, };

/**
 * Replaces what a field holds; an empty `text` clears it.
 */
export type FillParams = { point: Point, target?: NodeTarget, text: string,
/**
 * The text is a secret: it never goes through the clipboard, a log, or a failure's message. An app that crashes in
 * apksim still leaves it in the engine's own report.
 */
sensitive: boolean,
/**
 * Types one key at a time with this pause, for a field that formats as it goes.
 */
keyDelayMs?: number, };

/**
 * Types into whatever has the focus.
 */
export type TypeParams = { text: string,
/**
 * The text is a secret: it never goes through the clipboard, a log, or a failure's message. Android refuses one here, since
 * only a fill names the field it is for.
 */
sensitive: boolean, keyDelayMs?: number, };

/**
 * A key with a name of its own. A character goes through `TypeParams`.
 */
export type Key = "Enter" | "Backspace" | "Delete" | "Tab" | "Escape" | "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";

export type PressKeyParams = { key: Key, };

export type SettleParams = {
/**
 * How long the screen must hold still.
 */
quietMs: number,
/**
 * When to stop waiting for that; the call's own deadline still applies.
 */
timeoutMs: number, };

/**
 * `settled` is false when the screen was still moving at the timeout, which is an answer and not a failure: some screens
 * never stop.
 */
export type SettleResult = { settled: boolean, waitedMs: number,
/**
 * The frames compared.
 */
frames: number, };

export type Permission = "all" | "camera" | "microphone" | "photos" | "contacts" | "notifications" | "calendar" | "location" | "reminders" | "motion" | "siri" | "media-library";

export type PermissionState = "grant" | "deny" | "reset";

export type PermissionParams = { bundleId: string, permission: Permission, state: PermissionState, };

export type LocationParams = { latitude: number, longitude: number, };

export type BiometricSensor = "faceid" | "touchid" | "fingerprint";

export type BiometricMatch = "match" | "nonmatch";

export type BiometricParams = { sensor: BiometricSensor, result: BiometricMatch, };

export type EnrollBiometricParams = { sensor: BiometricSensor, enrolled: boolean, };

export type Appearance = "light" | "dark";

/**
 * What `setLocale` replaced, to put back when a test ends.
 */
export type LocaleChange = {
/**
 * `null` when the device had no locale set, which `setLocale(null)` restores. An Android device with several languages
 * has them all here, in order and between commas, which `setLocale` takes too.
 */
previous: string | null, };

export type FoldPose = "closed" | "half-open" | "open";

export type HardwareButton = "volume-up" | "volume-down" | "power";

/**
 * A button of a TV remote.
 */
export type RemoteKey = "up" | "down" | "left" | "right" | "select" | "back" | "menu" | "home" | "play" | "pause" | "play-pause" | "stop" | "rewind" | "fast-forward" | "next" | "previous";

export type AlertAction = "accept" | "dismiss";

export type VideoStartParams = {
/**
 * An absolute path for the MP4, whose directory exists.
 */
path: string,
/**
 * Draws a mark where a finger is.
 */
showTouches: boolean, };

/**
 * A recording that plays: the file is complete when the stop resolves.
 */
export type VideoStopResult = { path: string, durationMs: number, };

export type DoctorStatus = "pass" | "warn" | "fail";

export type DoctorCheck = { name: string, status: DoctorStatus, detail: string,
/**
 * What to do about it.
 */
hint?: string, };

export type DoctorReport = {
/**
 * No check failed.
 */
ok: boolean, checks: Array<DoctorCheck>, };

export type DriverErrorCode = "INVALID_CONFIG" | "INVALID_ARGUMENT" | "APP_NOT_OPEN" | "APP_CRASHED" | "APP_NOT_INSTALLED" | "ELEMENT_NOT_FOUND" | "ELEMENT_NOT_ACTIONABLE" | "UNSUPPORTED_CAPABILITY" | "DEVICE_BUSY" | "ENGINE_FAILURE" | "TIMEOUT" | "CANCELLED";

export type DriverFailure = { code: DriverErrorCode, message: string,
/**
 * What to do about it.
 */
hint?: string,
/**
 * The call may have changed the device or the app before it failed, so the engine must never send it again.
 */
delivered: boolean,
/**
 * The same call may work in a moment. Never set together with `delivered`.
 */
retryable: boolean, };
