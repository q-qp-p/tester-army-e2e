import type { DriverCall, MobileDriver, OpenMobileDriver } from './driver.ts';
import { answered, runCommand } from './errors.ts';
import { obj } from './objects.ts';
import type { MobileOptions } from './options.ts';

export interface DeviceAccess {
  readonly options: MobileOptions;
  readonly driver: MobileDriver;
}

const CLOSE_MS = 10_000;

export const OPEN_DEVICE_MS = 300_000;

export async function closeDevice(driver: Pick<OpenMobileDriver, 'close'>): Promise<void> {
  const signal = AbortSignal.timeout(CLOSE_MS);
  await runCommand('close the device session', async () => answered(await driver.close({ timeoutMs: CLOSE_MS, signal })), signal);
}

export async function openDevice({ options, driver }: DeviceAccess, deviceId: string, call: DriverCall): Promise<OpenMobileDriver> {
  const coordinates = options.platform === 'android' ? (options.coordinates ?? 'dp') : undefined;
  const opening = driver.openSession(obj({ platform: options.platform, deviceId, coordinates }), call).then(answered);
  try {
    return await runCommand('open the device', () => opening, call.signal);
  } catch (cause) {
    if (call.signal.aborted) void opening.then(closeDevice).catch(() => undefined);
    throw cause;
  }
}
