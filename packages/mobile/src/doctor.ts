/**
 * The checks of `e2e doctor` for a mobile target: agent-device's own doctor
 * (its install, the platform toolchain, the device, the app) for each device
 * the target names, and the build `appPath` points at.
 */

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { obj, type EngineDoctorCheck, type EngineDoctorInfo } from '@e2e-dev/core/engine';
import { runCommand } from './errors.ts';
import type { AgentDeviceClient, ClientFactory, MobileOptions } from './options.ts';
import { deviceSelection } from './bindings.ts';
import { parsePlistDict } from './plist.ts';
import { isDeviceList } from './pool.ts';
import type { DeviceProvider } from './provider.ts';

/** Checks that apply to the whole machine, reported once however many devices the target names. */
const MACHINE_CHECKS = new Set(['agent-device', 'toolchain', 'ios-runner-cache']);

/**
 * Checks e2e drops: `metro` because only the app knows whether it loads its
 * bundle from a dev server, `target-app-device` because it only says the app
 * check had no single booted device to run on, which a run boots.
 */
const DROPPED_CHECKS = new Set(['metro', 'target-app-device']);

const CHECK_ID = /^[a-z][a-z0-9-]*$/;

/**
 * Runs agent-device's doctor once per device the target names (once with no
 * device, for the booted one a run picks) and checks the build `appPath`
 * names. A provider's devices are not on this machine, and the provider
 * reads `appPath` its own way, so neither is checked for one.
 */
export async function mobileDoctor(options: MobileOptions, createClient: ClientFactory, session: string, info: EngineDoctorInfo): Promise<readonly EngineDoctorCheck[]> {
  const { device } = options;
  const devices = device === undefined ? [undefined] : typeof device === 'string' ? [device] : isDeviceList(device) ? device : undefined;
  if (devices === undefined) return [{ id: 'device', status: 'skip', message: `devices and the build come from the "${(device as DeviceProvider).name}" provider` }];
  const targetApp = info.app.appPath === undefined ? info.app.bundleId : undefined;
  const client = createClient(session);
  const build = await buildCheck(options, devices, client, session, info);
  const checks: EngineDoctorCheck[] = [...build];
  const reported = new Set<string>();
  for (const name of devices) {
    info.log(`agent-device doctor${name === undefined ? '' : ` for "${name}"`}`);
    const result = await runCommand(
      'doctor',
      () => client.command.doctor(obj({ ...deviceSelection(options.platform, name === undefined ? undefined : { device: name }), targetApp, signal: info.signal })),
      info.signal,
    );
    for (const check of result.checks) {
      if (DROPPED_CHECKS.has(check.id) || !CHECK_ID.test(check.id)) continue;
      const status = statusOf(check.status);
      if (status === undefined) continue;
      if (MACHINE_CHECKS.has(check.id)) {
        if (reported.has(check.id)) continue;
        reported.add(check.id);
      }
      const found = status === 'pass' || check.hint === undefined ? check.summary : `${check.summary} ${check.hint}`;
      checks.push({ id: check.id, status, message: name === undefined || MACHINE_CHECKS.has(check.id) ? found : `"${name}": ${found}` });
    }
  }
  return checks;
}

/** agent-device's status as an e2e one; `info` is evidence, not a finding, so it reports nothing. */
function statusOf(status: string): EngineDoctorCheck['status'] | undefined {
  return status === 'pass' || status === 'warn' || status === 'fail' ? status : undefined;
}

type IosTargetKind = 'simulator' | 'device' | 'unknown';

/**
 * Whether the target drives simulators or physical devices, from
 * agent-device's inventory alone, which reports each entry's `kind`: a
 * configured device the inventory does not list, or an inventory that cannot
 * be read, is `unknown`, and the build check then trusts the build. With no
 * device configured the engine drives the booted ones, or boots a simulator.
 */
async function classifyIosTarget(
  devices: readonly (string | undefined)[],
  client: AgentDeviceClient,
  session: string,
  signal: AbortSignal,
): Promise<IosTargetKind> {
  const configured = devices.filter((name): name is string => name !== undefined);
  let inventory: unknown;
  try {
    inventory = await runCommand('devices', () => client.devices.list({ platform: 'ios' }), signal);
  } catch (cause) {
    if (signal.aborted) throw cause;
    return 'unknown';
  }
  if (!Array.isArray(inventory)) return 'unknown';
  const entries = inventory.filter(
    (entry): entry is { id?: unknown; name?: unknown; kind?: unknown; platform?: unknown; booted?: unknown; claimedBy?: { session?: unknown } } =>
      typeof entry === 'object' && entry !== null,
  );
  if (configured.length > 0) {
    const matched = configured.map((target) => {
      const normalized = normalizeDeviceName(target);
      return entries.find((entry) => entry.id === target || (typeof entry.name === 'string' && normalizeDeviceName(entry.name) === normalized));
    });
    if (!matched.every((entry) => entry !== undefined)) return 'unknown';
    // One simulator in the configured pool is enough: the build has to install there too.
    if (matched.some((entry) => entry.kind === 'simulator')) return 'simulator';
    if (matched.every((entry) => entry.kind === 'device')) return 'device';
    return 'unknown';
  }
  const booted = entries.filter((entry) => entry.platform === 'ios' && entry.booted === true);
  if (booted.length === 0) return 'simulator';
  const free = booted.filter((entry) => typeof entry.claimedBy?.session !== 'string' || isOwnSlotSession(session, entry.claimedBy.session));
  if (free.length === 0) return 'unknown';
  if (free.every((entry) => entry.kind === 'simulator')) return 'simulator';
  if (free.every((entry) => entry.kind === 'device')) return 'device';
  return 'unknown';
}

function isOwnSlotSession(slot0Session: string, claimedSession: string): boolean {
  const prefix = slot0Session.replace(/-\d+$/, '');
  return claimedSession === slot0Session || (claimedSession.startsWith(`${prefix}-`) && /^\d+$/.test(claimedSession.slice(prefix.length + 1)));
}

function normalizeDeviceName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_]+/g, ' ');
}

/**
 * The simulator SDK for a device platform `CFBundleSupportedPlatforms` names:
 * an iOS simulator target also drives tvOS and visionOS simulators, each
 * built with its own SDK.
 */
const SIMULATOR_SDK: Readonly<Record<string, string>> = {
  iPhoneOS: 'iphonesimulator',
  AppleTVOS: 'appletvsimulator',
  XROS: 'xrsimulator',
};

/**
 * Whether the build `appPath` names is on disk, and for an iOS `.app` bundle
 * whether its `Info.plist` is a simulator build matching `app.bundleId`.
 */
async function buildCheck(
  options: MobileOptions,
  devices: readonly (string | undefined)[],
  client: AgentDeviceClient,
  session: string,
  info: EngineDoctorInfo,
): Promise<readonly EngineDoctorCheck[]> {
  const { appPath } = info.app;
  if (appPath === undefined) return [];
  const resolved = path.resolve(info.projectRoot, appPath);
  try {
    await stat(resolved);
  } catch {
    return [{ id: 'app-path', status: 'fail', message: `app.appPath ${resolved} does not exist; build the app or fix the path` }];
  }
  if (options.platform !== 'ios' || !resolved.toLowerCase().endsWith('.app')) {
    return [{ id: 'app-path', status: 'pass', message: resolved }];
  }

  let plistBytes: Buffer;
  try {
    plistBytes = await readFile(path.join(resolved, 'Info.plist'));
  } catch {
    return [{ id: 'app-path', status: 'pass', message: resolved }];
  }
  const plist = parsePlistDict(plistBytes);
  if (plist === undefined) return [{ id: 'app-path', status: 'pass', message: resolved }];

  const rawPlatforms = plist.CFBundleSupportedPlatforms;
  const platforms = Array.isArray(rawPlatforms) ? rawPlatforms.filter((entry): entry is string => typeof entry === 'string') : undefined;
  // iPhoneSimulator, AppleTVSimulator, XRSimulator: any simulator platform is a simulator build.
  if (platforms !== undefined && !platforms.some((platform) => platform.endsWith('Simulator'))) {
    const targetKind = await classifyIosTarget(devices, client, session, info.signal);
    if (targetKind === 'simulator') {
      const sdk = platforms.map((platform) => SIMULATOR_SDK[platform]).find((entry) => entry !== undefined) ?? 'iphonesimulator';
      const detail = platforms.length > 0
        ? `is a device build (${platforms.join(', ')})`
        : 'is not a simulator build (CFBundleSupportedPlatforms names no simulator)';
      return [{
        id: 'app-path',
        status: 'fail',
        message: `app.appPath ${resolved} ${detail}; build for the simulator (-sdk ${sdk}) or point app.appPath at a Debug-${sdk} build`,
      }];
    }
  }

  const bundleId = typeof plist.CFBundleIdentifier === 'string' && plist.CFBundleIdentifier.length > 0
    ? plist.CFBundleIdentifier
    : undefined;
  const displayName = typeof plist.CFBundleDisplayName === 'string' && plist.CFBundleDisplayName.length > 0
    ? plist.CFBundleDisplayName
    : undefined;
  const bundleName = typeof plist.CFBundleName === 'string' && plist.CFBundleName.length > 0
    ? plist.CFBundleName
    : undefined;
  const targetBundleId = info.app.bundleId?.trim();
  if (targetBundleId !== undefined && targetBundleId.length > 0) {
    if (targetBundleId.includes('.')) {
      if (bundleId !== undefined && bundleId !== targetBundleId) {
        return [{
          id: 'app-path',
          status: 'fail',
          message: `app.appPath ${resolved} has CFBundleIdentifier ${bundleId}, but app.bundleId is ${targetBundleId}`,
        }];
      }
    } else {
      const appName = displayName ?? bundleName;
      if (appName !== undefined && appName.toLowerCase() !== targetBundleId.toLowerCase()) {
        const label = displayName !== undefined ? 'CFBundleDisplayName' : 'CFBundleName';
        return [{
          id: 'app-path',
          status: 'fail',
          message: `app.appPath ${resolved} has ${label} ${appName}, but app.bundleId is ${targetBundleId}`,
        }];
      }
    }
  }

  return [{ id: 'app-path', status: 'pass', message: resolved }];
}
