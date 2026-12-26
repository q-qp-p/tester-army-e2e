import type * as native from './native.ts';
import type { CoordinateUnit, DeviceInfo, DeviceList, DeviceSessionConfig, DoctorReport, DriverErrorCode, DriverFailure, Envelope, Platform } from './wire.ts';

/** What every driver call carries: when to give up, and the signal that stops it. */
export interface DriverCall {
  /** The call answers `TIMEOUT` after this long. */
  readonly timeoutMs: number;
  /** Stops the call: it sends no input from then on, though what it sent stays sent. */
  readonly signal: AbortSignal;
}

type SessionMethod<Operation> = Operation extends (sessionId: string, ...rest: [...infer Params, native.CallOptions]) => infer Answer
  ? (...rest: [...Params, call: DriverCall]) => Answer
  : never;

type SessionOperationKey = Exclude<
  {
    [Name in keyof typeof native]: SessionMethod<(typeof native)[Name]> extends never ? never : Name;
  }[keyof typeof native],
  'closeSession'
>;

/**
 * Every operation on an open device. A call never rejects: it answers
 * `{ ok: true, value }`, or `{ ok: false, error }`, where `error.delivered`
 * says that input may have reached the device. The engine never sends such a
 * call again.
 */
export type MobileDriverOperations = {
  readonly [Name in SessionOperationKey]: SessionMethod<(typeof native)[Name]>;
};

export type DriverOperation = keyof MobileDriverOperations;

export const OPERATIONS = Object.keys({
  openApp: true,
  closeApp: true,
  installApp: true,
  uninstallApp: true,
  listApps: true,
  clearAppData: true,
  foregroundApp: true,
  snapshot: true,
  screenshot: true,
  settle: true,
  tap: true,
  multiTap: true,
  longPress: true,
  hover: true,
  swipe: true,
  drag: true,
  fill: true,
  typeText: true,
  pressKey: true,
  dismissKeyboard: true,
  back: true,
  home: true,
  pressButton: true,
  pressRemote: true,
  alert: true,
  shake: true,
  lock: true,
  unlock: true,
  isLocked: true,
  setPermission: true,
  setLocation: true,
  clearLocation: true,
  setAppearance: true,
  setLocale: true,
  setOrientation: true,
  setWifi: true,
  setAirplaneMode: true,
  fold: true,
  biometric: true,
  enrollBiometric: true,
  clearKeychain: true,
  readClipboard: true,
  writeClipboard: true,
  startVideo: true,
  stopVideo: true,
} satisfies Record<DriverOperation, true>) as readonly DriverOperation[];

/** The device a driver has open, and the unit it measures in. */
export interface DriverSessionInfo {
  readonly sessionId: string;
  /** What points and frames are measured in. */
  readonly unit: CoordinateUnit;
  /** Pixels per unit. */
  readonly scale: number;
  readonly device: Omit<DeviceInfo, 'backend'>;
}

/** One open device. `close` ends this connection alone: the device and its app stay as they are. */
export interface OpenMobileDriver extends MobileDriverOperations {
  readonly session: DriverSessionInfo;
  close(call: DriverCall): Promise<Envelope<null>>;
}

export interface MobileDriver {
  listDevices(platform: Platform, call: DriverCall): Promise<Envelope<DeviceList>>;
  bootDevice(platform: Platform, deviceId: string, call: DriverCall): Promise<Envelope<DeviceInfo>>;
  doctor(platform: Platform, deviceId: string | null, call: DriverCall): Promise<Envelope<DoctorReport>>;
  reserveDevice(platform: Platform, deviceId: string, bootedFrom: string | null, call: DriverCall): Promise<Envelope<null>>;
  releaseDevice(platform: Platform, deviceId: string): void;
  openSession(config: DeviceSessionConfig, call: DriverCall): Promise<Envelope<OpenMobileDriver>>;
}

export function refused(code: DriverErrorCode, message: string): { readonly ok: false; readonly error: DriverFailure } {
  return { ok: false, error: { code, message, delivered: false, retryable: false } };
}
