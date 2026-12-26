import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { EngineDoctorCheck } from '@e2e-dev/core/engine';
import type { NamedMobileApp } from './app.ts';
import { isApksimId, readsAsDeviceId } from './bindings.ts';
import type { MobileDriver } from './driver.ts';
import { answered, message, runCommand } from './errors.ts';
import type { MobilePlatform } from './options.ts';
import { chosenDevice, findDevice, listDevices, noSuchDevice } from './pool.ts';
import { defaultStateCommandRunner, type StateCommandRunner } from './state/runner.ts';
import type { DeviceInfo, DeviceList, DoctorCheck } from './wire.ts';
import type { MobileRuntime } from './worker.ts';

const DOCTOR_MS = 120_000;

interface DoctorInfo {
  readonly projectRoot: string;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

export async function mobileDoctor({ app, options, pool, stateRunner = defaultStateCommandRunner }: MobileRuntime, info: DoctorInfo): Promise<readonly EngineDoctorCheck[]> {
  const { device, platform } = options;
  const { driver } = pool.access;
  const named = [chosenDevice() ?? device ?? []].flat();
  let list: DeviceList | undefined;
  const checks: EngineDoctorCheck[] = [];
  if (named.length === 0 || !named.every(isApksimId)) {
    try {
      list = await listDevices(driver, platform, info.signal);
      for (const warning of list.warnings) checks.push({ id: 'devices', status: 'warn', message: warning });
    } catch (cause) {
      if (info.signal.aborted) throw cause;
      checks.push({ id: 'devices', status: 'fail', message: message(cause) });
    }
  }
  checks.push(...(await buildCheck(platform, app, info, targetKinds(named, list?.devices), stateRunner)));
  const targets: DoctorTarget[] = [];
  for (const name of named) {
    const id = findDevice(name, list?.devices ?? [])?.id;
    if (id === undefined && list !== undefined && !readsAsDeviceId(name)) checks.push({ id: 'device', status: 'fail', message: noSuchDevice(platform, name, list) });
    else targets.push({ name, id: id ?? name });
  }
  const reported = new Set<string>();
  for (const target of targets.length === 0 ? [undefined] : targets) {
    for (const check of await driverChecks(driver, platform, target, info)) {
      const key = JSON.stringify([check.id, check.message]);
      if (!reported.has(key)) checks.push(check);
      reported.add(key);
    }
  }
  return checks;
}

interface DoctorTarget {
  readonly name: string;
  readonly id: string;
}

async function driverChecks(driver: MobileDriver, platform: MobilePlatform, device: DoctorTarget | undefined, { signal, log }: DoctorInfo): Promise<readonly EngineDoctorCheck[]> {
  log(`checking the ${platform} driver${device === undefined ? '' : ` for "${device.name}"`}`);
  const { checks } = await runCommand('doctor', async () => answered(await driver.doctor(platform, device?.id ?? null, { signal, timeoutMs: DOCTOR_MS })), signal);
  return checks.map((check) => engineCheck(check, device?.name));
}

const DEVICE_CHECKS: ReadonlySet<string> = new Set(['device', 'lock', 'android-device', 'simulator', 'screen', 'accessibility', 'input', 'signing']);

function engineCheck({ name, status, detail, hint }: DoctorCheck, device: string | undefined): EngineDoctorCheck {
  const id = name.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-+|-+$/g, '');
  const text = status === 'pass' || hint === undefined ? detail : `${detail.replace(/[.\s]+$/, '')}. ${hint}`;
  return { id, status, message: device === undefined || !DEVICE_CHECKS.has(id) ? text : `"${device}": ${text}` };
}

type IosTargetKind = 'simulator' | 'device';

function targetKinds(named: readonly string[], listed: readonly DeviceInfo[] | undefined): readonly IosTargetKind[] {
  if (listed === undefined) return [];
  const booted = listed.filter((device) => device.booted);
  const targets = named.length > 0 ? named.map((name) => findDevice(name, listed)) : booted;
  if (targets.length === 0) return ['simulator'];
  if (targets.some((device) => device === undefined)) return [];
  const kinds = [...new Set(targets.map((device): IosTargetKind => device?.kind === 'device' ? 'device' : 'simulator'))];
  return kinds.length === 1 || named.length > 0 ? kinds : [];
}

const SIMULATOR_SDK: Readonly<Record<string, string>> = {
  iPhoneOS: 'iphonesimulator',
  AppleTVOS: 'appletvsimulator',
  XROS: 'xrsimulator',
};

interface AppInfo {
  readonly bundleId: string | undefined;
  readonly displayName: string | undefined;
  readonly bundleName: string | undefined;
  readonly platforms: readonly string[] | undefined;
}

const PLIST_MS = 5_000;

function platformsIn(json: string | undefined): readonly string[] | undefined {
  if (json === undefined) return undefined;
  try {
    const listed: unknown = JSON.parse(json);
    return Array.isArray(listed) ? listed.filter((entry) => typeof entry === 'string') : undefined;
  } catch {
    return undefined;
  }
}

async function readAppInfo(app: string, runner: StateCommandRunner, signal: AbortSignal): Promise<AppInfo> {
  if (runner.hostPlatform !== 'darwin') return { bundleId: undefined, displayName: undefined, bundleName: undefined, platforms: undefined };
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(PLIST_MS)]);
  const read = async (key: string, format: 'raw' | 'json'): Promise<string | undefined> => {
    const { exitCode, stdout } = await runner.execText('/usr/bin/plutil', ['-extract', key, format, ...(format === 'raw' ? ['-expect', 'string'] : []), '-o', '-', '--', path.join(app, 'Info.plist')], { env: process.env, signal: bounded });
    const text = stdout.replace(/\n$/, '');
    return exitCode === 0 && text !== '' ? text : undefined;
  };
  const [bundleId, displayName, bundleName, platforms] = await Promise.all([
    read('CFBundleIdentifier', 'raw'),
    read('CFBundleDisplayName', 'raw'),
    read('CFBundleName', 'raw'),
    read('CFBundleSupportedPlatforms', 'json'),
  ]);
  return { bundleId, displayName, bundleName, platforms: platformsIn(platforms) };
}

async function buildCheck(
  platform: MobilePlatform,
  app: NamedMobileApp,
  { projectRoot, signal }: DoctorInfo,
  kinds: readonly IosTargetKind[],
  runner: StateCommandRunner,
): Promise<readonly EngineDoctorCheck[]> {
  if (app.appPath === undefined) return [];
  const build = path.resolve(projectRoot, app.appPath);
  const answer = (problem: string | undefined): readonly EngineDoctorCheck[] =>
    [problem === undefined ? { id: 'app-path', status: 'pass', message: build } : { id: 'app-path', status: 'fail', message: `app.appPath ${build} ${problem}` }];
  try {
    await stat(build);
  } catch {
    return answer('does not exist; build the app or fix the path');
  }
  if (platform !== 'ios' || !build.toLowerCase().endsWith('.app')) return answer(undefined);
  let info: AppInfo;
  try {
    info = await readAppInfo(build, runner, signal);
  } catch (cause) {
    if (signal.aborted) throw cause;
    return [{ id: 'app-path', status: 'warn', message: `app.appPath ${build} was not checked against the target: plutil could not read its Info.plist (${message(cause)})` }];
  }
  return answer(sdkProblem(info, kinds) ?? nameProblem(info, app.bundleId?.trim()));
}

function sdkProblem({ platforms }: AppInfo, kinds: readonly IosTargetKind[]): string | undefined {
  if (platforms === undefined) return undefined;
  const isSimulator = (name: string): boolean => name.endsWith('Simulator');
  if (kinds.includes('simulator') && !platforms.some(isSimulator)) {
    const sdk = platforms.map((name) => SIMULATOR_SDK[name]).find((entry) => entry !== undefined) ?? 'iphonesimulator';
    const detail = platforms.length > 0
      ? `is a device build (${platforms.join(', ')})`
      : 'is not a simulator build (CFBundleSupportedPlatforms names no simulator)';
    return `${detail}; build for the simulator (-sdk ${sdk}) or point app.appPath at a Debug-${sdk} build`;
  }
  const [first] = platforms;
  if (kinds.includes('device') && first !== undefined && platforms.every(isSimulator)) {
    const sdk = first.toLowerCase().replace('simulator', 'os');
    return `is a simulator build (${platforms.join(', ')}); build for the device (-sdk ${sdk}) or point app.appPath at a Debug-${sdk} build`;
  }
  return undefined;
}

function nameProblem({ bundleId, displayName, bundleName }: AppInfo, target: string | undefined): string | undefined {
  if (target === undefined || target === '') return undefined;
  if (target.includes('.')) {
    return bundleId === undefined || bundleId === target ? undefined : `has CFBundleIdentifier ${bundleId}, but app.bundleId is ${target}`;
  }
  const name = displayName ?? bundleName;
  if (name === undefined || name.toLowerCase() === target.toLowerCase()) return undefined;
  return `has ${displayName === undefined ? 'CFBundleName' : 'CFBundleDisplayName'} ${name}, but app.bundleId is ${target}`;
}
