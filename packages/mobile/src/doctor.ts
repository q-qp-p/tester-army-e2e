import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { isAgentDeviceError } from 'agent-device';
import type { EngineDoctorCheck } from '@e2e-dev/core/engine';
import { obj } from './objects.ts';
import type { MobileAppDeclaration } from './app.ts';
import { runCommand } from './errors.ts';
import type { AgentDeviceClient, MobileOptions } from './options.ts';
import { deviceSelection, type SlotBinding } from './bindings.ts';
import { parsePlistDict } from './plist.ts';
import { attachTarget, type AttachedSession } from './attach.ts';
import { bindConfiguredDevices, isDeviceList, listDevices } from './pool.ts';
import type { MobileRuntime } from './worker.ts';

const MACHINE_CHECKS = new Set(['agent-device', 'toolchain', 'ios-runner-cache']);

const DROPPED_CHECKS = new Set(['metro', 'target-app-device']);

const CHECK_ID = /^[a-z][a-z0-9-]*$/;

function reportedVersion(identity: unknown): string | undefined {
  if (typeof identity !== 'object' || identity === null || !('version' in identity)) return undefined;
  const { version } = identity;
  return typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version) ? version : undefined;
}

function versionConflict(cause: unknown): string | undefined {
  if (!isAgentDeviceError(cause) || cause.details?.reason !== 'daemon-incompatible') return undefined;
  const daemon = reportedVersion(cause.details.daemon);
  const client = reportedVersion(cause.details.client);
  if (!daemon || !client || daemon === client) return undefined;
  return `The running agent-device daemon (${daemon}) cannot serve the client used by e2e (${client}).`;
}

function attachFailure(cause: unknown): EngineDoctorCheck {
  const conflict = versionConflict(cause instanceof Error ? cause.cause : undefined);
  if (conflict === undefined) return { id: 'attach-session', status: 'fail', message: cause instanceof Error ? cause.message : String(cause) };
  return {
    id: 'attach-session',
    status: 'fail',
    message: `${conflict} Leave it running to keep its sessions. To use a separate daemon, unset AGENT_DEVICE_SESSION and set AGENT_DEVICE_STATE_DIR to a separate directory for e2e doctor and e2e run.`,
  };
}

export interface DoctorInfo {
  readonly app: MobileAppDeclaration;
  readonly projectRoot: string;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

export async function mobileDoctor(runtime: MobileRuntime, info: DoctorInfo): Promise<readonly EngineDoctorCheck[]> {
  const { options, createClient } = runtime;
  const { device } = options;
  if (device !== undefined && typeof device !== 'string' && !isDeviceList(device)) {
    return [{ id: 'device', status: 'skip', message: `devices and the build come from the "${device.name}" provider` }];
  }
  const devices = isDeviceList(device) ? device : [device];
  let found: AttachedSession | undefined;
  try {
    found = await attachTarget(runtime, info.signal);
  } catch (cause) {
    if (info.signal.aborted) throw cause;
    const build = await buildCheck(options, info, async () => 'unknown');
    return [attachFailure(cause), ...build];
  }
  if (found === undefined) {
    try {
      await runtime.ensureDaemon(info.signal);
    } catch (cause) {
      if (info.signal.aborted) throw cause;
      const conflict = versionConflict(cause);
      if (conflict !== undefined) {
        return [{ id: 'daemon-version', status: 'fail', message: `${conflict} Set AGENT_DEVICE_STATE_DIR to a separate directory for e2e doctor and e2e run.` }, ...(await buildCheck(options, info, async () => 'unknown'))];
      }
      if (isAgentDeviceError(cause) && cause.details?.reason === 'daemon-incompatible') throw cause;
      return [{ id: 'agent-device', status: 'fail', message: daemonFailureMessage(options.platform, cause) }, ...(await buildCheck(options, info, async () => 'unknown'))];
    }
  }
  const client = createClient(found !== undefined ? 'e2e-doctor' : options.session ?? 'e2e-doctor');
  const checks: EngineDoctorCheck[] = found === undefined
    ? []
    : [{ id: 'attach-session', status: 'pass', message: `agent-device session "${found.requested}" is open on ${found.deviceName}` }];
  const classify = found === undefined
    ? () => classifyIosTarget(devices, client, info)
    : async (): Promise<IosTargetKind> => (found.kind === 'simulator' || found.kind === 'device' ? found.kind : 'unknown');
  checks.push(...(await buildCheck(options, info, classify)));
  const targets = found === undefined
    ? (await doctorBindings(devices, options, client, info.signal)).map((binding, index) => ({ name: devices[index], binding }))
    : [{ name: found.deviceName, binding: { deviceId: found.deviceId } }];
  const targetApp = info.app.appPath === undefined ? info.app.bundleId : undefined;
  const reported = new Set<string>();
  for (const { name, binding } of targets) {
    info.log(`agent-device doctor${name === undefined ? '' : ` for "${name}"`}`);
    const result = await runCommand(
      'doctor',
      () => client.command.doctor(obj({ ...deviceSelection(options.platform, binding), targetApp, signal: info.signal })),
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
      const baseSummary = status === 'pass' || check.hint === undefined ? check.summary : `${check.summary} ${check.hint}`;
      const iosNote =
        options.platform === 'ios' && process.platform !== 'darwin' && check.id === 'toolchain' && status === 'fail'
          ? '; local iOS simulators require macOS - use a cloud device provider or run "e2e doctor --target <name>"'
          : '';
      const foundSummary = `${baseSummary}${iosNote}`;
      checks.push({ id: check.id, status, message: name === undefined || MACHINE_CHECKS.has(check.id) ? foundSummary : `"${name}": ${foundSummary}` });
    }
  }
  return checks;
}

function daemonFailureMessage(platform: MobileOptions['platform'], cause: unknown): string {
  const detail = cause instanceof Error ? cause.message : String(cause);
  if (platform === 'ios' && process.platform !== 'darwin') {
    return `local iOS simulators require macOS (this machine is ${process.platform}); run on macOS, use a cloud device provider, or run "e2e doctor --target <name>" (${detail})`;
  }
  return `agent-device daemon failed to start: ${detail}; try "npx agent-device daemon stop" and re-run "e2e doctor"`;
}

async function doctorBindings(
  devices: readonly (string | undefined)[],
  options: MobileOptions,
  client: AgentDeviceClient,
  signal: AbortSignal,
): Promise<readonly (SlotBinding | undefined)[]> {
  const named = devices.filter((device): device is string => device !== undefined);
  if (named.length === 0) return devices.map(() => undefined);
  let bound: readonly SlotBinding[];
  try {
    bound = await bindConfiguredDevices(named, options.platform, () => listDevices(client, options.platform, signal));
  } catch (cause) {
    if (signal.aborted) throw cause;
    bound = named.map((device) => ({ device }));
  }
  return bound;
}

function statusOf(status: string): EngineDoctorCheck['status'] | undefined {
  return status === 'pass' || status === 'warn' || status === 'fail' ? status : undefined;
}

type IosTargetKind = 'simulator' | 'device' | 'unknown';

async function classifyIosTarget(
  devices: readonly (string | undefined)[],
  client: AgentDeviceClient,
  { signal }: DoctorInfo,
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
    if (matched.some((entry) => entry.kind === 'simulator')) return 'simulator';
    if (matched.every((entry) => entry.kind === 'device')) return 'device';
    return 'unknown';
  }
  const booted = entries.filter((entry) => entry.platform === 'ios' && entry.booted === true);
  if (booted.length === 0) return 'simulator';
  const free = booted.filter((entry) => typeof entry.claimedBy?.session !== 'string');
  if (free.length === 0) return 'unknown';
  if (free.every((entry) => entry.kind === 'simulator')) return 'simulator';
  if (free.every((entry) => entry.kind === 'device')) return 'device';
  return 'unknown';
}

function normalizeDeviceName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_]+/g, ' ');
}

const SIMULATOR_SDK: Readonly<Record<string, string>> = {
  iPhoneOS: 'iphonesimulator',
  AppleTVOS: 'appletvsimulator',
  XROS: 'xrsimulator',
};

async function buildCheck(
  options: MobileOptions,
  info: DoctorInfo,
  classify: () => Promise<IosTargetKind>,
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
  if (platforms !== undefined && !platforms.some((platform) => platform.endsWith('Simulator'))) {
    const targetKind = await classify();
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
