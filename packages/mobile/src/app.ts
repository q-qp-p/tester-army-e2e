import { ConfigurationError, rejectUnknownKeys } from '@e2e-dev/core/engine';
import { assertLaunchArgumentsFor, checkLaunchArguments, type ResolvedLaunchArguments } from './launch-arguments.ts';
import { checkLinkBase, isLink } from './links.ts';
import { obj } from './objects.ts';
import type { MobileAppOptions, MobilePlatform } from './options.ts';
import { assertPermissions } from './permissions.ts';

export interface MobileAppDeclaration extends Omit<MobileAppOptions, 'launchArguments'> {
  readonly launchArguments?: ResolvedLaunchArguments | undefined;
}

export type NamedMobileApp = MobileAppDeclaration & ({ readonly bundleId: string } | { readonly bundleId?: undefined; readonly appPath: string });

const LOOPBACK_NOTES: Readonly<Record<MobilePlatform, string>> = {
  ios: "a simulator shares this machine's loopback, and a hosted device cannot reach it at all",
  android: "127.0.0.1 on an Android emulator is the emulator itself (this machine is 10.0.2.2), and a hosted device cannot reach this machine's loopback at all",
};

const APP_KEYS = Object.keys({ bundleId: true, appPath: true, launchArguments: true, permissions: true, linkBase: true } satisfies Record<keyof MobileAppOptions, true>);

function nonBlank(declared: MobileAppOptions, field: keyof MobileAppDeclaration): void {
  const value = declared[field];
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', `app.${field} must be a non-empty string`);
  }
}

export function validateApp(declared: MobileAppOptions, platform: MobilePlatform): NamedMobileApp {
  if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "mobile() needs app.bundleId or app.appPath in its options, such as mobile({ platform: 'ios', app: { bundleId: 'com.example.app' } }). If app is set in the target, move it into mobile().",
    );
  }
  const url = 'url' in declared ? declared.url : undefined;
  if (typeof url === 'string' && url.startsWith('file:')) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.url names a file on this machine, and a mobile() target drives an installed app, not a local file; test the app with app.bundleId or app.appPath",
    );
  }
  if (url !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `app.url is declared, but a mobile() target cannot open a website in the device's browser yet; test the installed app with app.bundleId or app.appPath. When it lands, note that ${LOOPBACK_NOTES[platform]}`,
    );
  }
  for (const [appKey, targetKey] of Object.entries({ identity: 'appIdentity', appIdentity: 'appIdentity', environment: 'environment' })) {
    if (Object.hasOwn(declared, appKey)) {
      throw new ConfigurationError('INVALID_CONFIG', `app.${appKey} belongs on the target: { engine: mobile({ platform, app }), ${targetKey} }`);
    }
  }
  if (Object.hasOwn(declared, 'command')) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'app.command belongs in services: define const frontend = server({ executable, args, host, port, autoStart: false }), with server imported from e2e and the host and port from app.readyUrl. Then add services: { frontend } to the config and needs: { frontend } to the target.',
    );
  }
  if (Object.hasOwn(declared, 'readyUrl')) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.readyUrl belongs in services: use its path as readyPath in server({ executable, args, host, port, readyPath, autoStart: false }). If the runner does not start the app's server, remove app.readyUrl.",
    );
  }
  rejectUnknownKeys('app', declared, APP_KEYS);
  nonBlank(declared, 'bundleId');
  nonBlank(declared, 'appPath');
  const { bundleId, appPath, linkBase, permissions } = declared;
  const launchArguments = checkLaunchArguments('app.launchArguments', declared.launchArguments);
  if (bundleId !== undefined && isLink(bundleId)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'app.bundleId names an app by bundle id, package, or display name, not a link; a test opens a deep link or web link with screen.navigate',
    );
  }
  checkLinkBase(linkBase);
  assertLaunchArgumentsFor(platform, 'app.launchArguments', launchArguments);
  if (permissions !== undefined) assertPermissions('app.permissions', permissions, 'INVALID_CONFIG');
  const settings = { linkBase, launchArguments, permissions: typeof permissions === 'object' ? obj(permissions) : permissions };
  if (bundleId !== undefined) return { bundleId, appPath, ...settings };
  if (appPath === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "mobile() needs app.bundleId or app.appPath: it launches an installed app, such as app: { bundleId: 'com.example.app' }",
    );
  }
  return { appPath, ...settings };
}
