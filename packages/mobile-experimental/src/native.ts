// Written by `node scripts/native/build-native.ts mobile-experimental --types` from crates/e2e-mobile-napi. Do not edit.
import type { AlertAction, AppInstallParams, AppOpenParams, Appearance, BiometricParams, DeviceInfo, DeviceList, DeviceSessionConfig, DoctorReport, DragParams, EnrollBiometricParams, Envelope, FillParams, FoldPose, ForegroundAppInfo, HardwareButton, ImageFormat, InstalledAppInfo, LocaleChange, LocationParams, LongPressParams, MultiTapParams, Orientation, PermissionParams, Platform, Point, PressKeyParams, RawSnapshot, RemoteKey, ScreenshotParams, SessionInfo, SettleParams, SettleResult, SnapshotParams, SwipeParams, TapParams, TypeParams, VideoStartParams, VideoStopResult } from './wire.ts';

/** Answers the system alert that is up. */
export declare function alert(sessionId: string, action: AlertAction, call: CallOptions): Promise<Envelope<null>>

/** Goes back one screen. */
export declare function back(sessionId: string, call: CallOptions): Promise<Envelope<null>>

/** Answers the biometric prompt that is up. */
export declare function biometric(sessionId: string, params: BiometricParams, call: CallOptions): Promise<Envelope<null>>

/**
 * Boots a simulator or emulator, or starts the runner on an iPhone, and resolves once a session can open on it. A booted
 * one is left as it is.
 */
export declare function bootDevice(platform: Platform, deviceId: string, call: CallOptions): Promise<Envelope<DeviceInfo>>

export interface CallOptions {
  /** Names this call among the live ones of its session, so `cancel` can stop it. */
  requestId?: string
  /** The call fails with `TIMEOUT` after this long, the wait for the session's earlier calls included. */
  timeoutMs: number
}

/**
 * Stops the live call that was given `requestId`: it sends no input from then on and fails with `CANCELLED`, though what
 * it sent stays sent. `sessionId` is `null` for a call that takes no session. False when no such call is live.
 */
export declare function cancel(sessionId: string | null, requestId: string): boolean

/** Clears the app's data, and leaves it installed and closed. */
export declare function clearAppData(sessionId: string, bundleId: string, call: CallOptions): Promise<Envelope<null>>

/** Empties the keychain. */
export declare function clearKeychain(sessionId: string, call: CallOptions): Promise<Envelope<null>>

/** Ends what `setLocation` set. */
export declare function clearLocation(sessionId: string, call: CallOptions): Promise<Envelope<null>>

/** Ends the app if it runs. */
export declare function closeApp(sessionId: string, bundleId: string, call: CallOptions): Promise<Envelope<null>>

/** Cancels the session's other calls, ends it, and frees its device. The app stays as it is. */
export declare function closeSession(sessionId: string, call: CallOptions): Promise<Envelope<null>>

/** Hides the software keyboard. */
export declare function dismissKeyboard(sessionId: string, call: CallOptions): Promise<Envelope<null>>

/** What this machine, and the device when one is named, need before a session can open. */
export declare function doctor(platform: Platform, deviceId: string | null, call: CallOptions): Promise<Envelope<DoctorReport>>

/** Picks an element up, carries it, and drops it. */
export declare function drag(sessionId: string, params: DragParams, call: CallOptions): Promise<Envelope<null>>

/** Enrolls a face or a finger, or removes it. */
export declare function enrollBiometric(sessionId: string, params: EnrollBiometricParams, call: CallOptions): Promise<Envelope<null>>

/** Replaces what a field holds. */
export declare function fill(sessionId: string, params: FillParams, call: CallOptions): Promise<Envelope<null>>

/** Folds or unfolds the device. */
export declare function fold(sessionId: string, pose: FoldPose, call: CallOptions): Promise<Envelope<null>>

/** The app in front; `null` on the home screen, except on Android while an app the session opened is not closed: then it is the launcher. */
export declare function foregroundApp(sessionId: string, call: CallOptions): Promise<Envelope<ForegroundAppInfo | null>>

/** Goes to the home screen. */
export declare function home(sessionId: string, call: CallOptions): Promise<Envelope<null>>

/** Moves the pointer over a point without a press. */
export declare function hover(sessionId: string, point: Point, call: CallOptions): Promise<Envelope<null>>

/** Installs a build, over the one that is there unless `reinstall` is set. */
export declare function installApp(sessionId: string, params: AppInstallParams, call: CallOptions): Promise<Envelope<InstalledAppInfo>>

/** Whether the screen is locked. */
export declare function isLocked(sessionId: string, call: CallOptions): Promise<Envelope<boolean>>

/** The installed apps. */
export declare function listApps(sessionId: string, call: CallOptions): Promise<Envelope<InstalledAppInfo[]>>

/** The devices of a platform, booted or not. */
export declare function listDevices(platform: Platform, call: CallOptions): Promise<Envelope<DeviceList>>

/** Locks the screen. */
export declare function lock(sessionId: string, call: CallOptions): Promise<Envelope<null>>

/** Presses and holds. */
export declare function longPress(sessionId: string, params: LongPressParams, call: CallOptions): Promise<Envelope<null>>

/** Taps several times in a row on one spot. */
export declare function multiTap(sessionId: string, params: MultiTapParams, call: CallOptions): Promise<Envelope<null>>

/** Opens an app, or a link in one, and answers what is in front then. */
export declare function openApp(sessionId: string, params: AppOpenParams, call: CallOptions): Promise<Envelope<ForegroundAppInfo>>

/** Opens a session on a booted device. One device has one session at a time, over every process on this machine. */
export declare function openSession(config: DeviceSessionConfig, call: CallOptions): Promise<Envelope<SessionInfo>>

/** Presses a button on the side of the device. */
export declare function pressButton(sessionId: string, button: HardwareButton, call: CallOptions): Promise<Envelope<null>>

/** Presses a key that has a name of its own. */
export declare function pressKey(sessionId: string, params: PressKeyParams, call: CallOptions): Promise<Envelope<null>>

/** Presses a button of a TV remote. */
export declare function pressRemote(sessionId: string, key: RemoteKey, call: CallOptions): Promise<Envelope<null>>

/** The text on the clipboard; empty when it holds none. */
export declare function readClipboard(sessionId: string, call: CallOptions): Promise<Envelope<string>>

/** Ends the hold that `reserveDevice` began on this thread. */
export declare function releaseDevice(platform: Platform, deviceId: string): Envelope<null>

/**
 * Holds a device for this process until `releaseDevice`, over every process on this machine and before it is booted.
 * Fails with `DEVICE_BUSY` when another run or session has it. Sessions of this run open on it as before. `bootedFrom` is
 * the virtual device this thread holds and booted the emulator from, whose hold moves to the emulator.
 */
export declare function reserveDevice(platform: Platform, deviceId: string, bootedFrom: string | null, call: CallOptions): Promise<Envelope<null>>

/** Captures the screen. */
export declare function screenshot(sessionId: string, params: ScreenshotParams, call: CallOptions): Promise<Envelope<ScreenshotImage>>

export interface ScreenshotImage {
  /** The encoded file. */
  data: Buffer
  /** Pixels, as `height` is. */
  width: number
  height: number
  /** Pixels per unit of the session. */
  scale: number
  format: ImageFormat
}

/** Turns airplane mode on or off. */
export declare function setAirplaneMode(sessionId: string, enabled: boolean, call: CallOptions): Promise<Envelope<null>>

/** Turns dark mode on or off. */
export declare function setAppearance(sessionId: string, appearance: Appearance, call: CallOptions): Promise<Envelope<null>>

/** Sets the language and region from a BCP 47 tag, or removes the setting with `null`, and answers what it replaced. */
export declare function setLocale(sessionId: string, locale: string | null, call: CallOptions): Promise<Envelope<LocaleChange>>

/** Puts the device at a place. */
export declare function setLocation(sessionId: string, params: LocationParams, call: CallOptions): Promise<Envelope<null>>

/** Turns the interface. */
export declare function setOrientation(sessionId: string, orientation: Orientation, call: CallOptions): Promise<Envelope<null>>

/** Grants, denies, or resets a permission of an app. */
export declare function setPermission(sessionId: string, params: PermissionParams, call: CallOptions): Promise<Envelope<null>>

/** Waits for the screen to hold still. */
export declare function settle(sessionId: string, params: SettleParams, call: CallOptions): Promise<Envelope<SettleResult>>

/** Turns Wi-Fi on or off. */
export declare function setWifi(sessionId: string, enabled: boolean, call: CallOptions): Promise<Envelope<null>>

/** Shakes the device. */
export declare function shake(sessionId: string, call: CallOptions): Promise<Envelope<null>>

/** Reads the accessibility tree. */
export declare function snapshot(sessionId: string, params: SnapshotParams, call: CallOptions): Promise<Envelope<RawSnapshot>>

/** Starts recording the screen, and resolves once frames are written. */
export declare function startVideo(sessionId: string, params: VideoStartParams, call: CallOptions): Promise<Envelope<null>>

/** Ends the recording, and resolves once its file is complete. */
export declare function stopVideo(sessionId: string, call: CallOptions): Promise<Envelope<VideoStopResult>>

/** Moves a finger from one point to another. */
export declare function swipe(sessionId: string, params: SwipeParams, call: CallOptions): Promise<Envelope<null>>

/** Taps once. */
export declare function tap(sessionId: string, params: TapParams, call: CallOptions): Promise<Envelope<null>>

/** Types into whatever has the focus. */
export declare function typeText(sessionId: string, params: TypeParams, call: CallOptions): Promise<Envelope<null>>

/** Removes an app and its data. False when it was not installed. */
export declare function uninstallApp(sessionId: string, bundleId: string, call: CallOptions): Promise<Envelope<boolean>>

/** Unlocks the screen. */
export declare function unlock(sessionId: string, call: CallOptions): Promise<Envelope<null>>

/** Puts text on the clipboard. */
export declare function writeClipboard(sessionId: string, text: string, call: CallOptions): Promise<Envelope<null>>
