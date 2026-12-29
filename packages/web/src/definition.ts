import {
  ConfigurationError,
  defineEngine,
  isSecret,
  portableAppPath,
  rejectUnknownKeys,
  validateRedactionValue,
  type Engine,
} from '@e2e-dev/core/engine';
import { browserApp, type BrowserApp } from '@e2e-dev/dom/browser-app';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_TITLES } from './browser-connection.ts';
import type { WebExtension } from './fixtures.ts';
import { contextSettings, isPlainObject, persistentMode, type WebAppBaseOptions, type WebLaunchOptions, type WebOptions } from './options.ts';
import type { WebResource } from './provider.ts';
import { validatePermissions } from './permissions.ts';
import { DEFAULT_VIEWPORT } from './support.ts';
import { doctorWeb, prepareWeb, type WebSettings } from './worker.ts';

export const MISSING_APP_MESSAGE =
  "web() needs app.url or app.service in its options, such as web({ app: { url: 'http://localhost:3000' } }). If app is set in the target, move it into web().";

const NATIVE_APP_KEYS = ['bundleId', 'appPath', 'launchArguments', 'linkBase'] as const;

const WEB_APP_KEYS = ['url', 'service', 'basicAuth', 'permissions', 'headers', 'credentialOrigins'] as const;

const MISSING_PASSWORD_MESSAGE = 'app.basicAuth.password is undefined or empty; set the value it reads, such as an environment variable, before running this target';

type WebBasicAuth = { readonly username: string; readonly password: string };

interface ValidatedWebApp {
  readonly destination: BrowserApp | string;
  readonly username: string | undefined;
  readonly basicAuth: WebBasicAuth | undefined;
  readonly permissions: WebAppBaseOptions['permissions'];
}

export type ResolvedWebApp = BrowserApp & Pick<WebAppBaseOptions, 'permissions'> & { readonly basicAuth?: WebBasicAuth | undefined };

export function defineWebEngine(settings: WebSettings, options: WebOptions): Engine<WebResource, 'web', WebExtension, WebLaunchOptions> {
  const { destination, username, basicAuth, permissions } = validateWebApp(options, settings);
  const missingPassword = username !== undefined && basicAuth === undefined;
  return defineEngine({
    name: 'web',
    version: ownVersion(),
    platform: 'web',
    ...(typeof destination === 'string' ? { service: destination } : {}),
    appIdentity({ projectRoot }) {
      if (typeof destination === 'string') return `service:${destination}`;
      const { base, file } = destination;
      if (!file) return base.origin + base.basePath;
      const filePath = portableAppPath(fileURLToPath(base.href), projectRoot);
      return path.isAbsolute(filePath) ? base.href : filePath;
    },
    ...(basicAuth === undefined ? {} : { redactions: () => authRedactions(basicAuth) }),
    validateOverrides: (overrides) => { contextSettings(settings, overrides); },
    replayProfile: (overrides) => {
      const { viewport, locale, timezoneId } = contextSettings(settings, overrides);
      const { colorScheme, reducedMotion } = settings.media;
      const defaultSize = viewport?.width === DEFAULT_VIEWPORT.width && viewport.height === DEFAULT_VIEWPORT.height;
      const defaultBrowser = settings.browserName === 'chromium' && !settings.touchscreen;
      const defaultMedia = colorScheme === undefined && reducedMotion === undefined;
      const defaultProfile = defaultSize && defaultMedia && locale === undefined && timezoneId === undefined;
      if (defaultBrowser && defaultProfile) return undefined;
      return {
        browser: settings.browserName,
        viewport,
        locale,
        timezoneId,
        ...(settings.touchscreen ? { touchscreen: true } : {}),
        ...(colorScheme === undefined ? {} : { colorScheme }),
        ...(reducedMotion === undefined ? {} : { reducedMotion }),
      };
    },
    provision: (provisionOptions) => prepareWeb(settings, provisionOptions),
    doctor: async (doctorOptions) => {
      const checks = await doctorWeb(settings, doctorOptions);
      return missingPassword ? [{ id: 'basic-auth', status: 'fail', message: MISSING_PASSWORD_MESSAGE }, ...checks] : checks;
    },
    start: async (startOptions) => {
      if (missingPassword) throw new ConfigurationError('INVALID_CONFIG', MISSING_PASSWORD_MESSAGE);
      const app = typeof destination === 'string' ? serviceApp(destination, startOptions.services) : destination;
      const { ChromiumWorker } = await import('./chromium/worker.ts');
      return ChromiumWorker.start(settings, startOptions, { ...app, basicAuth, permissions });
    },
  });
}

function validateWebApp(options: WebOptions, settings: WebSettings): ValidatedWebApp {
  const { app } = options;
  if (!isPlainObject(app)) throw new ConfigurationError('INVALID_CONFIG', MISSING_APP_MESSAGE);
  for (const key of NATIVE_APP_KEYS) {
    if (Reflect.get(app, key) !== undefined) {
      throw new ConfigurationError('INVALID_CONFIG', `app.${key} is declared, which describes an installed device app; a web() target opens app.url`);
    }
  }
  for (const [appKey, targetKey] of Object.entries({ identity: 'appIdentity', appIdentity: 'appIdentity', environment: 'environment' })) {
    if (Object.hasOwn(app, appKey)) {
      throw new ConfigurationError('INVALID_CONFIG', `app.${appKey} belongs on the target: { engine: web({ app }), ${targetKey} }`);
    }
  }
  if (Object.hasOwn(app, 'command')) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.command belongs in services: define const frontend = server({ executable, args, host, port, autoStart: false }), with server imported from e2e and the host and port from app.url. Then add services: { frontend } to the config and use web({ app: { service: 'frontend' } }) in place of app.url. If app.url has a path, keep app.url, use its path as readyPath in server(), and add needs: { frontend } to the target.",
    );
  }
  if (Object.hasOwn(app, 'readyUrl')) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "app.readyUrl belongs in services: use its path as readyPath in server({ executable, args, host, port, readyPath, autoStart: false }). If the runner does not start the app's server, remove app.readyUrl.",
    );
  }
  rejectUnknownKeys('app', app, WEB_APP_KEYS);
  if ((app.url === undefined) === (app.service === undefined)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web() needs exactly one of app.url or app.service');
  }
  const { service, basicAuth, permissions } = app;
  if (service !== undefined && (typeof service !== 'string' || service.trim() === '')) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.service must be a non-empty string');
  }
  const destination: BrowserApp | string = service ?? browserApp(app.url);
  const file = typeof destination !== 'string' && destination.file;
  if (file) validateFileApp(settings);
  let credentials: WebBasicAuth | undefined;
  if (basicAuth !== undefined) {
    if (!isPlainObject(basicAuth)) throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth must contain a username and password');
    rejectUnknownKeys('app.basicAuth', basicAuth, ['username', 'password']);
    const { username, password } = basicAuth;
    if (typeof username !== 'string' || username.trim() === '' || username.includes(':')) {
      throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth.username must be a non-empty string without a colon');
    }
    if (isSecret(password)) {
      throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth.password takes a plain string, not secrets.get(...). Pass the string value directly (it is redacted automatically)');
    }
    if (password !== undefined && password !== '') validateRedactionValue(password, 'app.basicAuth.password');
    if (file) throw new ConfigurationError('INVALID_CONFIG', 'app.basicAuth requires an HTTP origin');
    credentials = password === undefined || password === '' ? undefined : { username, password };
  }
  if (settings.credentialOrigins !== undefined && settings.headers === undefined && basicAuth === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.credentialOrigins requires app.headers or app.basicAuth: it lists more origins that receive them');
  }
  const persistent = persistentMode(settings);
  if (persistent !== undefined && basicAuth !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `${persistent} uses a persistent context; app.basicAuth requires a newly created context`);
  }
  validatePermissions(settings.browserName, permissions);
  return { destination, username: basicAuth?.username, basicAuth: credentials, permissions: structuredClone(permissions) };
}

function authRedactions({ username, password }: WebBasicAuth) {
  const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return [{ name: 'basicAuth.password', values: [password, encoded, encoded.replace(/=+$/, '')] }];
}

function serviceApp(name: string, services: Readonly<Record<string, unknown>> | undefined): BrowserApp {
  const service = services && Object.hasOwn(services, name) ? services[name] : undefined;
  const url = isPlainObject(service) && 'url' in service ? service.url : undefined;
  if (typeof url !== 'string' || url.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', `web() needs service "${name}" to return an object with a non-empty string url`);
  }
  let app: BrowserApp;
  try {
    app = browserApp(url);
  } catch (cause) {
    if (!(cause instanceof ConfigurationError)) throw cause;
    throw new ConfigurationError('INVALID_CONFIG', `service "${name}" returned an invalid url. ${cause.message}`);
  }
  if (app.file) throw new ConfigurationError('INVALID_CONFIG', `service "${name}" must return an HTTP(S) url. A file URL cannot identify a running service`);
  return app;
}

function validateFileApp(settings: WebSettings): void {
  const where = 'opens a file app.url';
  if (settings.provider !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where}, which browser provider "${settings.provider.name}" cannot read: its browsers run on another machine; serve the app over http(s), or launch the browser locally`,
    );
  }
  if (settings.connect !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where}, and web({ connect }) attaches to a browser that may run on another machine, with another disk; serve the app over http(s), or let the engine launch the browser`,
    );
  }
  if (settings.browserName !== 'chromium') {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `${where}, which only Chromium can: ${BROWSER_TITLES[settings.browserName]} opens http(s) URLs only. Serve the app over http(s), or use browser: 'chromium'`,
    );
  }
  if (settings.headers !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `${where}, and app.headers always goes to the app's origin, which a file does not have; remove the option, or serve the app over http(s)`,
    );
  }
}

function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}
