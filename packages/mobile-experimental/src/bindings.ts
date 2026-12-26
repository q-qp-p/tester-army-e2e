import type { MobilePlatform } from './options.ts';

/** The local device one worker slot drives. */
export interface SlotBinding {
  /** The device's name. */
  readonly device: string;
  /** The device's id: a simulator or iPhone's UDID, an Android serial, or an `apksim:` instance. */
  readonly deviceId: string;
}

/** One device a worker drives. JSON only, since `start` can run in a different process. */
export interface MobileResource {
  /** The device. */
  readonly binding: SlotBinding;
  /** The session's name, made from the run and the slot. */
  readonly session: string;
  /** Shared by replacement workers even if their temporary directories differ. */
  readonly receiptDir?: string | undefined;
}

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const EMULATOR_SERIAL = /^emulator-\d+$/;
const APKSIM_ID = /^apksim:/;

export function reservationId(platform: MobilePlatform, id: string): string {
  return platform === 'ios' && UDID.test(id) ? id.toUpperCase() : id;
}

export function isEmulatorSerial(id: string): boolean {
  return EMULATOR_SERIAL.test(id);
}

export function isApksimId(id: string): boolean {
  return APKSIM_ID.test(id);
}

export function readsAsDeviceId(device: string): boolean {
  return UDID.test(device) || isEmulatorSerial(device) || isApksimId(device);
}
