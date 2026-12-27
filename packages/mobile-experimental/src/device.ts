import { TestError, type EngineCall, type EngineStepFactory, type RevocableHandle } from '@e2e-dev/core/engine';
import { requireHardwareButton } from './buttons.ts';
import type { DriverCall, OpenMobileDriver } from './driver.ts';
import type { DevicePermission, MobilePlatform } from './options.ts';
import { requireRemoteKey } from './remote.ts';
import { invalidState, unsupported } from './support.ts';
import type { NativeMobileSurface } from './surface.ts';
import type { BiometricSensor, Envelope, FoldPose, HardwareButton, PermissionState, RemoteKey } from './wire.ts';

const IOS_OFFLINE =
  "an iOS simulator shares the Mac's network, and nothing can switch an iPhone's radios, so the app would stay online";

/** Orientations `setOrientation` accepts. */
export type DeviceOrientation = 'portrait' | 'portrait-upside-down' | 'landscape-left' | 'landscape-right';

export interface ForegroundApp {
  readonly name: string;
  readonly bundleId?: string;
}

/** The driver session behind a mobile context, read through `context.unstable_raw`. */
export interface DeviceSession {
  readonly platform: MobilePlatform;
  /** The session's name: `<session>-<run id>-t<target hash>-<n>` for worker `n`, where `<session>` is the `session` option, `e2e` by default. A second context has `-ctx-<id>` after it. */
  readonly session: string;
  /** The device id: a simulator UDID or an Android serial. */
  readonly deviceId: string;
  readonly deviceName: string;
  /** The open driver: each operation takes its parameters and a `{ timeoutMs, signal }`, and answers `{ ok, value }` or `{ ok, error }`. */
  readonly driver: OpenMobileDriver;
}

/** Device operations on a mobile context. */
export interface MobileContextMembers {
  /**
   * The raw driver session this test drives, for what the methods here do
   * not cover. Calls through `driver` bypass e2e: they are not steps, so the
   * report and trace leave them out, the agent's cache does not replay them,
   * their arguments reach the driver unredacted, and nothing waits for the
   * screen to settle after one. Unstable: it may change or go away in any
   * release.
   */
  readonly unstable_raw: DeviceSession;
  /**
   * Switches an Android device's Wi-Fi. Cellular data stays on, so an
   * emulator hands the app over to its cellular link; `setAirplaneMode(true)`
   * cuts both. On iOS `offline` is `UNSUPPORTED_CAPABILITY`, since a
   * simulator shares the Mac's network; `online` sends nothing there, so a cleanup hook shared with Android
   * passes.
   */
  setNetwork(state: 'online' | 'offline'): Promise<void>;
  /**
   * Switches an Android device's airplane mode, Wi-Fi and cellular together;
   * Android 11 or newer. On iOS, as for `setNetwork`, `true` is
   * `UNSUPPORTED_CAPABILITY` and `false` sends nothing.
   */
  setAirplaneMode(enabled: boolean): Promise<void>;
  /**
   * Grants, denies, or resets one permission for the pinned app, which need
   * not be running; after a reset the OS asks again. A change terminates a running app on iOS, a revoke one
   * on Android, so it goes before the `app.open()` a test starts with.
   */
  setPermission(permission: DevicePermission, state: PermissionState): Promise<void>;
  /**
   * Sets the simulated location, switching location services on first on
   * Android. A latitude outside -90 to 90, a longitude outside -180 to 180,
   * or either one not a finite number is `INVALID_ARGUMENT`, before any
   * device command.
   */
  setLocation(coordinates: { latitude: number; longitude: number }): Promise<void>;
  /** Turns simulated location off; on Android that is location services off, until the next `setLocation`. */
  clearLocation(): Promise<void>;
  /** Sets the system appearance. */
  setAppearance(mode: 'light' | 'dark'): Promise<void>;
  /**
   * Sets the device's language and region from a BCP 47 tag of a language,
   * an optional script, and an optional region (`'fr-FR'`, `'ja'`,
   * `'zh-Hans-CN'`); any other value is `INVALID_ARGUMENT` before any device
   * command. It changes the whole device, every app on it: an iOS
   * simulator's `AppleLanguages` and `AppleLocale`, an Android 8.0 or newer
   * device's system locale list. An iOS app reads its locale at launch, so
   * call it before `app.open()`, or relaunch; Android applies it to running
   * apps at once. When the attempt ends (a serial group's whole attempt),
   * the engine puts back the locale the device had before its first
   * `setLocale`. A physical iPhone, and any device whose locale cannot be
   * changed, is `UNSUPPORTED_CAPABILITY`.
   */
  setLocale(locale: string): Promise<void>;
  /** Rotates the device. */
  setOrientation(orientation: DeviceOrientation): Promise<void>;
  /**
   * Puts a foldable simulator or emulator in a hinge pose. On the iPhone Duo
   * it resolves once the simulator reports the angle of
   * that pose, typically 10 to 16 seconds later; `closed` lights the outer
   * display, `half-open` (a 130° book) and `open` light the inner one. On a
   * foldable Android emulator it sets the emulator console posture and
   * resolves once the guest commits the matching device state, within a few
   * seconds; `half-open` is the profile's own angle there (90° on the Pixel
   * folds), and a fold to the cover display dismisses the lock screen it
   * raises. Either way the app window changes size, so the next observation
   * reads a new screen. Any device without a hinge is `UNSUPPORTED_CAPABILITY`.
   */
  fold(pose: FoldPose): Promise<void>;
  /**
   * Simulates one biometric attempt on the open app. `faceid` and `touchid`
   * work on an iOS simulator; `fingerprint` works on an Android emulator. Any
   * other pair is `UNSUPPORTED_CAPABILITY`. An Android app's prompt reads the
   * touch only once the device has a screen lock and an enrolled fingerprint,
   * which `enrollBiometrics` cannot set up.
   */
  setBiometrics(sensor: BiometricSensor, result: 'match' | 'nonmatch'): Promise<void>;
  /**
   * Enrolls or unenrolls the simulator's Face ID or Touch ID. On Android or a
   * physical iOS device it is `UNSUPPORTED_CAPABILITY`.
   */
  enrollBiometrics(sensor: 'faceid' | 'touchid', enrolled: boolean): Promise<void>;
  /**
   * Resets the simulator's keychain, every app's, since simctl has no
   * per-app reset: what `context.storage.clear()` leaves behind (a session token, a
   * Firebase sign-in). iOS simulator only; Android is
   * `UNSUPPORTED_CAPABILITY`. Launch the app afterwards to see it signed out.
   */
  clearKeychain(): Promise<void>;
  /**
   * The app in front, read from the device. `APP_NOT_OPEN` when no app is,
   * such as on the home screen of an iPhone. On Android the home screen is an
   * app too, and the answer is the launcher while an app the test opened has
   * not been closed.
   */
  foregroundApp(): Promise<ForegroundApp>;
  /** Sends the device to its home screen. */
  home(): Promise<void>;
  /**
   * Presses one TV remote button: the D-pad's `'up'`, `'down'`, `'left'`,
   * `'right'`, and `'select'`, `'back'`, `'menu'`, `'home'`, and the media
   * keys such as `'play-pause'`. Android TV takes every button and an Apple
   * TV the D-pad, `back`, `menu`, and `home`, where `back` and `menu` are the
   * same Siri Remote button; any other button or device is
   * `UNSUPPORTED_CAPABILITY`. A name outside the list is `INVALID_ARGUMENT`.
   */
  pressRemote(key: RemoteKey): Promise<void>;
  /**
   * Presses one hardware button: `'volume-up'`, `'volume-down'`, or
   * `'power'`. An Android emulator or phone takes all three, and a physical
   * iPhone or iPad the volume buttons; an iOS simulator, an Android TV, and
   * any other device or button is `UNSUPPORTED_CAPABILITY`. A name outside
   * the list is `INVALID_ARGUMENT`.
   * It resolves once the press is sent, with no volume level or screen state,
   * so assert on what the screen shows next.
   */
  pressButton(button: HardwareButton): Promise<void>;
  /**
   * Shakes the device once: the simulator's shake gesture on an iPhone or
   * iPad simulator, a swing of the accelerometer on an Android phone or
   * tablet emulator. `UNSUPPORTED_CAPABILITY` on a physical device.
   * It resolves once the shake is sent, so assert on what the app shows next.
   */
  shake(): Promise<void>;
  /**
   * Locks the screen and resolves once the device reports it locked: the
   * sleep key on an Android phone or tablet, the lock button on an iPhone or
   * iPad simulator. A screen that is already locked stays locked. A lock
   * that asks for a PIN, pattern, password, or passcode is locked too, but
   * `unlock()` refuses it, so the device stays locked until someone unlocks
   * it by hand: use Swipe on Android and no passcode on iOS.
   * `UNSUPPORTED_CAPABILITY` on a device that cannot be locked from here (a
   * physical iPhone or iPad, or a TV), and on an Android device whose screen lock is set
   * to None, which has no lock screen to show. Not every Android version
   * reports that setting. On one that does not, the sleep key is sent, the
   * display turns off, and the lock fails with
   * `ACTION_MAY_HAVE_COMMITTED` once no lock screen came up. That takes 65
   * seconds, or less when the call's timeout ends first, since a PIN,
   * pattern, or password can lock up to a minute after the display turns
   * off.
   */
  lock(): Promise<void>;
  /**
   * Unlocks the screen and resolves once the device reports it unlocked.
   * Nothing brings an app to the front: check the screen you expect next.
   * Android wakes the screen and dismisses
   * the keyguard, an iOS simulator swipes up from the bottom edge. A display
   * that is off turns on even when the screen is not locked (Android always
   * sends its wake key); an unlocked screen that is on stays as it is. The
   * exception is an iPhone simulator with an always-on display, such as the
   * iPhone 17 Pro: the unlock can leave its display off, and on iOS 26.5 the
   * text a later fill types does not reach the app. It never
   * enters a PIN, pattern, password, or passcode: a lock that asks for one is
   * `UNSUPPORTED_CAPABILITY`, and so is a device that cannot be locked from here (a
   * physical iPhone or iPad, or a TV).
   */
  unlock(): Promise<void>;
  /**
   * Whether the screen is currently locked, read directly from the device
   * without changing anything on it: Android's keyguard state on a phone or
   * tablet, SpringBoard's lock state on an iPhone or iPad simulator (the same
   * state `lock()` and `unlock()` wait for). Reads `false` when no lock screen
   * is up, including an Android device whose screen lock is set to None or an
   * iOS simulator whose display turned off without locking. Does not count as
   * an action for the `transition` budget.
   * `UNSUPPORTED_CAPABILITY` on a device that cannot be locked from here (a
   * physical iPhone or iPad, or a TV). `ENGINE_FAILURE` when the
   * device cannot report its lock state.
   */
  isLocked(): Promise<boolean>;
  /** Accepts or dismisses the visible system alert. */
  alert(action: 'accept' | 'dismiss'): Promise<void>;
  /** Reads the clipboard. */
  clipboard(): Promise<string>;
  /** Writes the clipboard. */
  setClipboard(text: string): Promise<void>;
}

function requireCoordinates(coordinates: unknown): { latitude: number; longitude: number } {
  const given = typeof coordinates === 'object' && coordinates !== null ? (coordinates as Record<string, unknown>) : {};
  return { latitude: coordinate(given, 'latitude', 90), longitude: coordinate(given, 'longitude', 180) };
}

function coordinateLabel(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  return typeof value === 'object' && value !== null ? 'type object' : String(value);
}

function coordinate(given: Record<string, unknown>, name: 'latitude' | 'longitude', limit: number): number {
  const value = given[name];
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit) return value;
  throw new TestError('INVALID_ARGUMENT', `context.setLocation: ${name} must be a finite number from -${limit} to ${limit}, got ${coordinateLabel(value)}`);
}

export function rawSession(surface: NativeMobileSurface): DeviceSession {
  const { session, deviceId, deviceName } = surface.boundDevice;
  return { platform: surface.options.platform, session, deviceId, deviceName, driver: surface.requireDriver() };
}

/** What `context.metadata` reads on a mobile target: the device the context drives. */
export interface MobileMetadata {
  /** The device id: a simulator UDID or an Android serial. */
  readonly deviceId: string;
  /** The device's name, such as `iPhone 16`. */
  readonly deviceName: string;
  /** The raw driver session name. */
  readonly session: string;
}

export function deviceMetadata(held: RevocableHandle<NativeMobileSurface>): MobileMetadata {
  return {
    get deviceId() {
      return held.value.boundDevice.deviceId;
    },
    get deviceName() {
      return held.value.boundDevice.deviceName;
    },
    get session() {
      return held.value.boundDevice.session;
    },
  };
}

export function contextMembers(held: RevocableHandle<NativeMobileSurface>, step: EngineStepFactory): MobileContextMembers {
  const resource = <Args extends unknown[], Result>(
    name: string,
    run: (call: EngineCall, ...args: Args) => Promise<Result>,
    label?: (...args: Args) => string,
  ): ((...args: Args) => Promise<Result>) => step<Args, Result>({ name: `context.${name}`, ...(label === undefined ? {} : { label }) }, run);
  type Send<Args extends unknown[], T> = (driver: OpenMobileDriver, call: DriverCall, ...args: Args) => Promise<Envelope<T>>;
  const setting = <Args extends unknown[]>(name: string, send: Send<Args, unknown>, label?: (...args: Args) => string) =>
    resource<Args, void>(name, async (call, ...args) => {
      await held.value.command(`context.${name}`, (driver, bounded) => send(driver, bounded, ...args), call);
    }, label);
  const onScreen = <Args extends unknown[]>(name: string, send: Send<Args, unknown>, label?: (...args: Args) => string) =>
    resource<Args, void>(name, async (call, ...args) => {
      await held.value.screenCommand(`context.${name}`, (driver, bounded) => send(driver, bounded, ...args), call);
    }, label);
  const android = (): boolean => held.value.options.platform === 'android';
  return {
    get unstable_raw() {
      return rawSession(held.value);
    },
    setNetwork: resource('setNetwork', async (call, state: 'online' | 'offline') => {
      if (android()) await held.value.command('context.setNetwork', (driver, bounded) => driver.setWifi(state !== 'offline', bounded), call);
      else if (state === 'offline') throw unsupported(`context.setNetwork('offline') turns off an Android device's Wi-Fi; ${IOS_OFFLINE}`);
    }, (state) => state),
    setAirplaneMode: resource('setAirplaneMode', async (call, enabled: boolean) => {
      if (android()) await held.value.command('context.setAirplaneMode', (driver, bounded) => driver.setAirplaneMode(enabled, bounded), call);
      else if (enabled) throw unsupported(`context.setAirplaneMode(true) cuts an Android device's radios; ${IOS_OFFLINE}`);
    }),
    setPermission: resource('setPermission', async (call, permission: DevicePermission, state: PermissionState) => {
      await held.value.setPermission(permission, state, call);
    }, (permission) => permission),
    setLocation: setting('setLocation', async (driver, call, coordinates: { latitude: number; longitude: number }) => driver.setLocation(requireCoordinates(coordinates), call)),
    clearLocation: setting('clearLocation', (driver, call) => driver.clearLocation(call)),
    setAppearance: setting('setAppearance', (driver, call, mode: 'light' | 'dark') => driver.setAppearance(mode, call), (mode) => mode),
    setLocale: resource('setLocale', async (call, locale: string) => {
      await held.value.setLocale(locale, call);
    }, (locale) => (typeof locale === 'string' ? locale : typeof locale)),
    setOrientation: onScreen('setOrientation', (driver, call, orientation: DeviceOrientation) => driver.setOrientation(orientation, call), (orientation) => orientation),
    fold: onScreen('fold', (driver, call, pose: FoldPose) => driver.fold(pose, call), (pose) => pose),
    setBiometrics: setting('setBiometrics', (driver, call, sensor: BiometricSensor, result: 'match' | 'nonmatch') => driver.biometric({ sensor, result }, call)),
    enrollBiometrics: setting('enrollBiometrics', (driver, call, sensor: 'faceid' | 'touchid', enrolled: boolean) => driver.enrollBiometric({ sensor, enrolled }, call)),
    clearKeychain: resource('clearKeychain', async (call) => {
      if (android()) throw unsupported('context.clearKeychain resets an iOS simulator keychain; Android has none to reset');
      await held.value.command('context.clearKeychain', (driver, bounded) => driver.clearKeychain(bounded), call);
    }),
    foregroundApp: resource('foregroundApp', async (call): Promise<ForegroundApp> => {
      const app = await held.value.command('context.foregroundApp', (driver, bounded) => driver.foregroundApp(bounded), call);
      if (app === null) throw invalidState('context.foregroundApp failed: no app is in front; call app.open() first');
      return { name: app.name ?? app.bundleId, bundleId: app.bundleId };
    }),
    home: onScreen('home', (driver, call) => driver.home(call)),
    pressRemote: resource('pressRemote', async (call, key: RemoteKey) => {
      requireRemoteKey(key);
      await held.value.pressOnDevice('context.pressRemote', (driver, bounded) => driver.pressRemote(key, bounded), call);
    }, (key) => key),
    pressButton: resource('pressButton', async (call, button: HardwareButton) => {
      requireHardwareButton(button);
      await held.value.pressOnDevice('context.pressButton', (driver, bounded) => driver.pressButton(button, bounded), call);
    }, (button: unknown) => String(button)),
    shake: onScreen('shake', (driver, call) => driver.shake(call)),
    lock: onScreen('lock', (driver, call) => driver.lock(call)),
    unlock: onScreen('unlock', (driver, call) => driver.unlock(call)),
    isLocked: resource('isLocked', (call) => held.value.command('context.isLocked', (driver, bounded) => driver.isLocked(bounded), call)),
    alert: onScreen('alert', (driver, call, action: 'accept' | 'dismiss') => driver.alert(action, call), (action) => action),
    clipboard: resource('clipboard', (call) => held.value.command('context.clipboard', (driver, bounded) => driver.readClipboard(bounded), call)),
    setClipboard: setting('setClipboard', (driver, call, text: string) => driver.writeClipboard(text, call), (text) => `${text.length} chars`),
  };
}
