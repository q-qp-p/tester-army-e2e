import { copyFileSync, rmSync } from 'node:fs';
import path from 'node:path';

export const ROOT = path.join(import.meta.dirname, '..', '..');

interface AddonSpec {
  readonly crate: string;
  readonly package: string;
  readonly file: string;
  readonly targets: Readonly<Record<string, string>>;
  readonly types: string;
  readonly typeImports: readonly string[];
}

const ADDONS: Readonly<Record<string, AddonSpec>> = {
  desktop: {
    crate: 'e2e-desktop-napi',
    package: 'desktop',
    file: 'desktop',
    targets: { 'aarch64-apple-darwin': 'darwin-arm64', 'x86_64-apple-darwin': 'darwin-x64', 'x86_64-pc-windows-msvc': 'win32-x64' },
    types: 'src/native.ts',
    typeImports: ["import type { Envelope, Launched, Pressed, RawMenuItem, RawMenuLevelItem, RawWindow, Reopened, RunningCopy } from './driver.ts';", "import type { RawSnapshot } from './nodes.ts';"],
  },
  'mobile-experimental': {
    crate: 'e2e-mobile-napi',
    package: 'mobile-experimental',
    file: 'mobile-experimental',
    targets: { 'aarch64-apple-darwin': 'darwin-arm64', 'x86_64-apple-darwin': 'darwin-x64', 'x86_64-unknown-linux-gnu': 'linux-x64-gnu', 'x86_64-pc-windows-msvc': 'win32-x64' },
    types: 'src/native.ts',
    typeImports: [
      "import type { AlertAction, AppInstallParams, AppOpenParams, Appearance, BiometricParams, DeviceInfo, DeviceList, DeviceSessionConfig, DoctorReport, DragParams, EnrollBiometricParams, Envelope, FillParams, FoldPose, ForegroundAppInfo, HardwareButton, InstalledAppInfo, LocaleChange, LocationParams, LongPressParams, MultiTapParams, Orientation, PermissionParams, Platform, Point, PressKeyParams, RawSnapshot, RemoteKey, ScreenshotParams, SessionInfo, SettleParams, SettleResult, SnapshotParams, SwipeParams, TapParams, TypeParams, VideoStartParams, VideoStopResult } from './wire.ts';",
    ],
  },
};

export interface Addon extends AddonSpec {
  readonly name: string;
  readonly crateDir: string;
  readonly packageDir: string;
}

export function findAddon(name: string | undefined): Addon {
  const spec = name !== undefined && Object.hasOwn(ADDONS, name) ? ADDONS[name] : undefined;
  if (name === undefined || spec === undefined) throw new Error(`name an addon first: one of ${Object.keys(ADDONS).join(', ')}`);
  return {
    ...spec,
    name,
    crateDir: path.join(ROOT, 'crates', spec.crate),
    packageDir: path.join(ROOT, 'packages', spec.package),
  };
}

export function addonFile(addon: Addon, platform: string): string {
  return `${addon.file}.${platform}.node`;
}

export function platformPackageDir(addon: Addon, platform: string): string {
  return path.join(ROOT, 'packages', addon.package, 'npm', platform);
}

export function scriptArgs(): string[] {
  return process.argv.slice(2).filter((arg) => arg !== '--');
}

export function replaceAddon(from: string, to: string): void {
  rmSync(to, { force: true });
  copyFileSync(from, to);
}
