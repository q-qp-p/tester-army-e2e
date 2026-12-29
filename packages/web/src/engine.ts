import { ConfigurationError, EngineError, rejectUnknownKeys, type Engine, type EngineService } from '@e2e-dev/core/engine';
import type { Session } from '@e2e-dev/dom/cdp';
import type { ChromiumSurface } from './chromium/surface.ts';
import { isChromiumSurface, WEB_SURFACE } from './chromium/surface-symbol.ts';
import { defineWebEngine, MISSING_APP_MESSAGE } from './definition.ts';
import type { WebExtension } from './fixtures.ts';
import { isPlainObject, validateContextOptions, validatePixelSize, type WebAppBaseOptions, type WebAppOptions, type WebLaunchOptions, type WebOptions } from './options.ts';
import { asBrowserProvider, type BrowserProvider, type WebResource } from './provider.ts';
import { validateInitScripts } from './init-scripts.ts';
import { MEDIA_KEYS, mediaProblem } from './media.ts';
import { browserOwned, FIELD_VALUE_CONTROL, headerProblem, originProblem } from './protected-app.ts';
import { BROWSER_NAMES, isBrowserName } from './browser-connection.ts';
import { invalidState, isClassified, message, type BackgroundHandlers } from './support.ts';
import { webSettings, type WebSettings } from './worker.ts';

/**
 * One Chrome DevTools Protocol session: commands and events of a tab or of
 * the browser. It is the session the engine itself uses, so disabling a
 * domain or changing emulation through it also affects the engine. It ends
 * with the context it was read from: its listeners stop, and every later call
 * fails with `INVALID_STATE`.
 */
export interface CdpSession {
  readonly sessionId: string;
  /** Sends one command, such as `Performance.getMetrics`, and resolves with its result. */
  send<T = Record<string, unknown>>(method: string, params?: object): Promise<T>;
  /** Listens to one event and returns the function that stops listening. An event whose domain is not enabled never arrives. An error the handler throws fails the test. */
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- T lets a caller type the event in its handler
  on<T = Record<string, unknown>>(event: string, handler: (params: T) => void): () => void;
  /** Resolves with the next event the predicate accepts, and rejects when the session or the context ends first. */
  once<T = Record<string, unknown>>(event: string, predicate?: (params: T) => boolean): Promise<T>;
}

/**
 * The live browser behind a `web()` context, for code that drives it over
 * the Chrome DevTools Protocol. Each accessor reads the context when it is
 * called, so read `page` and `targetId` again after the shown tab changes:
 * both exist from the first `screen.navigate()` or `app.open()`. Each throws
 * `INVALID_STATE` when the context has closed. A caller here acts out of
 * band: the runner records none of it.
 */
export interface CdpLiveSurface {
  /** The session of the shown tab. */
  readonly page: () => CdpSession;
  /** The session of the browser itself, for browser-wide domains such as `Target`. */
  readonly browser: () => CdpSession;
  /** The browser context's id. */
  readonly contextId: () => string;
  /** The shown tab's target id. */
  readonly targetId: () => string;
}

/**
 * The live CDP surface bound to a `web()` context or an open web handle.
 * Passing the engine itself is an error. Other unbound values return
 * `undefined`.
 */
export function surfaceOf(context: unknown): CdpLiveSurface | undefined {
  const surface = boundSurface(context);
  if (surface) {
    return {
      page: () => liveSession(surface.requirePageSession(), surface),
      browser: () => liveSession(surface.requireBrowserSession(), surface),
      contextId: () => surface.requireContextId(),
      targetId: () => surface.requireTargetId(),
    };
  }
  if (!isPlainObject(context) || !('name' in context) || context.name !== 'web') return undefined;
  if ('platform' in context && context.platform === 'web' && 'start' in context && typeof context.start === 'function') {
    throw new ConfigurationError('INVALID_CONFIG', 'Use surfaceOf(context) instead of surfaceOf(engine). One web() engine can serve multiple contexts.');
  }
  return undefined;
}

interface UntypedSession extends CdpSession {
  once<T>(event: string, predicate?: (params: T) => boolean, signal?: AbortSignal): Promise<T>;
}

function liveSession(session: Session, { closed, handlers }: ChromiumSurface): CdpSession {
  const untyped = session as UntypedSession;
  const ended = () => invalidState('the context this CDP session belongs to has closed');
  return Object.freeze<CdpSession>({
    sessionId: session.sessionId,
    send: (method, params) => closed.aborted ? Promise.reject(ended()) : untyped.send(method, params),
    on: (event, handler) => {
      if (closed.aborted) throw ended();
      const off = untyped.on<Parameters<typeof handler>[0]>(event, (params) => {
        if (!closed.aborted) runListener(handlers, event, () => handler(params));
      });
      const stop = (): void => {
        closed.removeEventListener('abort', stop);
        off();
      };
      closed.addEventListener('abort', stop, { once: true });
      return stop;
    },
    once: async (event, predicate) => {
      if (closed.aborted) throw ended();
      try {
        return await untyped.once(event, predicate, closed);
      } catch (cause) {
        throw closed.aborted ? ended() : cause;
      }
    },
  });
}

function runListener(handlers: BackgroundHandlers, event: string, listener: () => unknown): void {
  const failed = (cause: unknown): void => handlers.fail(
    isClassified(cause) ? cause : new EngineError('ENGINE_FAILURE', `${event} listener failed: ${message(cause)}`, { retryable: false, cause }),
  );
  try {
    const running = listener();
    if (running instanceof Promise) handlers.track('CDP event', running.then(() => undefined, failed));
  } catch (cause) {
    failed(cause);
  }
}

function boundSurface(value: unknown): ChromiumSurface | undefined {
  if (isChromiumSurface(value)) return value;
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, WEB_SURFACE)) return undefined;
  const surface = (value as { readonly [WEB_SURFACE]?: unknown })[WEB_SURFACE];
  return isChromiumSurface(surface) ? surface : undefined;
}

/**
 * The handle `web()` returns. Declared here so a config's inferred type
 * names this package: a project sees `@e2e-dev/core` only through its
 * dependencies, and TypeScript cannot write that path in a declaration.
 */
export interface WebEngine extends Engine<WebResource, 'web', WebExtension, WebLaunchOptions> {}
/** A `web()` engine configured with `app: { service }`: `service` is required so `defineConfig` distinguishes it from a broadly-typed `WebEngine`. */
export interface WebServedEngine<ServiceName extends string = string> extends WebEngine, EngineService<ServiceName, { readonly url: string }> {
  readonly service: ServiceName;
}

/** Each `app` and `app.basicAuth` key `WebAppOptions` doesn't declare, refused as in a plain object literal. */
type ExactApp<App> = App extends unknown
  ? { readonly [Key in Exclude<keyof App, keyof WebAppBaseOptions | 'url' | 'service'>]: never } & ExactBasicAuth<App>
  : never;

type ExactBasicAuth<App> = App extends { readonly basicAuth?: infer Auth }
  ? { readonly basicAuth?: { readonly [Key in Exclude<keyof NonNullable<Auth>, 'username' | 'password'>]: never } | undefined }
  : unknown;

/**
 * The engine `web()` returns for each `app` a condition can give: one with
 * `service` names it, so `defineConfig` checks it, and one with `url` has none.
 * An `app` typed as broadly as `WebAppOptions` gives a broadly typed `WebEngine`.
 */
type WebEngineFor<App> = WebAppOptions extends App ? WebEngine : WebEngineOfApp<App>;

type WebEngineOfApp<App> = App extends { readonly service: infer Name extends string }
  ? WebServedEngine<Name>
  : WebEngine & { readonly service?: undefined };

/**
 * Creates a browser engine with a fresh browser context per launch, driving
 * Chromium, Firefox, or WebKit over the Chrome DevTools Protocol.
 */
export function web<const App extends WebAppOptions>(options: Omit<WebOptions, 'app'> & { readonly app: App & ExactApp<App> }): WebEngineFor<App>;
export function web(options: WebOptions): WebEngine {
  return defineWebEngine(resolveWebSettings(options), options);
}

function resolveWebSettings(options: WebOptions): WebSettings {
  if (!isRecord(options)) throw new ConfigurationError('INVALID_CONFIG', MISSING_APP_MESSAGE);
  if ('allowedOrigins' in options) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'web({ allowedOrigins }) is gone: navigation and secret fills are not gated by origin; remove the option',
    );
  }
  if ('video' in options) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "web({ video }) was renamed web({ screencast }): it takes { size?, quality? } for the page screencast; which attempts record is the video mode on the config or a target",
    );
  }
  if ('basicAuth' in options) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      "use web({ app: { url, basicAuth: { username, password } } })",
    );
  }
  const appKey = ['headers', 'credentialOrigins'].find((key) => key in options);
  if (appKey !== undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `web({ ${appKey} }) belongs on the app: web({ app: { url, ${appKey} } })`);
  }
  rejectUnknownKeys('web()', options, WEB_OPTION_KEYS);
  const provider = resolveBrowser(options.browser);
  if (provider !== undefined && options.connect !== undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ browser, connect }) names two browser sources; browser provider "${provider.name}" leases its own browsers, so remove connect`,
    );
  }
  if (options.connect !== undefined) validateConnect(options.connect);
  const launched = typeof options.browser === 'string' ? options.browser : 'chromium';
  if (options.connect !== undefined && launched !== 'chromium') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ browser, connect }) names two browser sources; connect drives whichever browser answers at cdpEndpoint, so remove browser: "${launched}"`,
    );
  }
  if (options.testIdAttribute !== undefined) validateTestIdAttribute(options.testIdAttribute);
  if (options.chromiumSandbox !== undefined) validateChromiumSandbox(options.chromiumSandbox);
  if (options.touchscreen !== undefined && typeof options.touchscreen !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `web({ touchscreen }) must be a boolean, got ${kindOf(options.touchscreen)}`);
  }
  if (options.touchscreen === true && launched !== 'chromium') {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `web({ touchscreen: true }) is only supported on Chromium, got "${launched}". Use browser: 'chromium'`,
    );
  }
  validateMedia(options);
  if (options.initScripts !== undefined) validateInitScripts(options.initScripts);
  if (options.deviceScaleFactor !== undefined) validateDeviceScaleFactor(options);
  if (options.screencast !== undefined) validateScreencast(options.screencast);
  if (options.webMcp !== undefined) validateWebMcp(options, provider);
  const app: WebAppBaseOptions = isPlainObject(options.app) ? options.app : {};
  const { headers, credentialOrigins } = app;
  if (headers !== undefined) validateHeaders(headers);
  if (credentialOrigins !== undefined) validateCredentialOrigins(credentialOrigins);
  if (options.userAgent !== undefined) validateUserAgent(options.userAgent, headers);
  const settings = webSettings(options, app, provider);
  validateContextOptions(settings);
  return settings;
}

const WEB_OPTION_KEYS: readonly string[] = Object.keys({
  app: true,
  browser: true,
  dedicatedProcess: true,
  chromiumSandbox: true,
  viewport: true,
  deviceScaleFactor: true,
  screencast: true,
  connect: true,
  testIdAttribute: true,
  touchscreen: true,
  userAgent: true,
  locale: true,
  timezoneId: true,
  colorScheme: true,
  reducedMotion: true,
  initScripts: true,
  webMcp: true,
} satisfies Record<keyof WebOptions, true>);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  const type = typeof value;
  return type === 'object' ? 'an object' : `a ${type}`;
}

function validateConnect(connect: unknown): void {
  if (!isRecord(connect)) {
    throw new ConfigurationError('INVALID_CONFIG', `web({ connect }) must be a plain object: { cdpEndpoint, reconnectEndpoint? }, got ${kindOf(connect)}`);
  }
  rejectUnknownKeys('web({ connect })', connect, ['cdpEndpoint', 'reconnectEndpoint']);
  const { cdpEndpoint, reconnectEndpoint } = connect;
  if (cdpEndpoint === undefined) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ connect }) requires cdpEndpoint, the resolver that provisions the browser: (signal) => url${
        reconnectEndpoint === undefined ? '' : '; reconnectEndpoint only reconnects to the browser cdpEndpoint provisioned'
      }`,
    );
  }
  if (typeof cdpEndpoint !== 'function') {
    throw new ConfigurationError('INVALID_CONFIG', `web({ connect: { cdpEndpoint } }) must be a resolver function (signal) => url, got ${kindOf(cdpEndpoint)}`);
  }
  if (reconnectEndpoint !== undefined && typeof reconnectEndpoint !== 'function') {
    throw new ConfigurationError('INVALID_CONFIG', `web({ connect: { reconnectEndpoint } }) must be a resolver function (signal) => url, got ${kindOf(reconnectEndpoint)}`);
  }
}

function validateHeaders(headers: unknown): void {
  if (!isRecord(headers)) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.headers must be an object of header name to value');
  }
  for (const [name, value] of Object.entries(headers)) {
    const problem = headerProblem(name, value);
    if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `app.headers ${problem}`);
    const lower = name.toLowerCase();
    if (browserOwned(lower) && lower !== 'accept-encoding') {
      throw new ConfigurationError('INVALID_CONFIG', `app.headers cannot set "${name}": the browser sets it on each request and drops a configured value`);
    }
  }
}

function validateCredentialOrigins(credentialOrigins: unknown): void {
  if (!Array.isArray(credentialOrigins)) {
    throw new ConfigurationError('INVALID_CONFIG', 'app.credentialOrigins must be an array of origins such as "https://preview.example.com"');
  }
  for (const [index, origin] of credentialOrigins.entries()) {
    const problem = originProblem(origin);
    if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', `app.credentialOrigins[${index}] ${problem}`);
  }
}

function validateUserAgent(userAgent: unknown, headers: Readonly<Record<string, string>> | undefined): void {
  if (typeof userAgent !== 'string' || userAgent === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ userAgent }) must be a non-empty string');
  }
  if (FIELD_VALUE_CONTROL.test(userAgent)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ userAgent }) must not contain a control character');
  }
  if (headers !== undefined && Object.keys(headers).some((name) => name.toLowerCase() === 'user-agent')) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ userAgent }) and a user-agent header in app.headers conflict; set userAgent only');
  }
}

function validateWebMcp(options: WebOptions, provider: BrowserProvider | undefined): void {
  if (typeof options.webMcp !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `web({ webMcp }) must be true or false, got ${JSON.stringify(options.webMcp)}`);
  }
  if (!options.webMcp) return;
  if (provider !== undefined || options.connect !== undefined) {
    const elsewhere = provider !== undefined ? `browser provider "${provider.name}"` : 'connect';
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ webMcp }) is a launch setting, and with ${elsewhere} the engine does not launch the browser; start that browser with --enable-features=WebMCP and remove webMcp`,
    );
  }
  if (typeof options.browser === 'string' && options.browser !== 'chromium') {
    throw new ConfigurationError('INVALID_CONFIG', `web({ webMcp }) launches Chromium with a flag of its own, got browser "${options.browser}". Use browser: 'chromium'`);
  }
}

function validateMedia(options: WebOptions): void {
  for (const key of MEDIA_KEYS) {
    const problem = mediaProblem((name) => `web({ ${name} })`, key, options[key]);
    if (problem !== undefined) throw new ConfigurationError('INVALID_CONFIG', problem);
  }
}

const ATTRIBUTE_NAME = /^[A-Za-z_:][A-Za-z0-9_:.-]*$/;

function resolveBrowser(browser: unknown): BrowserProvider | undefined {
  if (browser === undefined || (typeof browser === 'string' && isBrowserName(browser))) return undefined;
  if (isRecord(browser)) return asBrowserProvider(browser);
  throw new ConfigurationError(
    'INVALID_CONFIG',
    `web({ browser }) must be one of ${BROWSER_NAMES.join(', ')}, or a browser provider, got ${typeof browser === 'string' ? JSON.stringify(browser) : kindOf(browser)}`,
  );
}

function validateDeviceScaleFactor(options: WebOptions): void {
  const factor: unknown = options.deviceScaleFactor;
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ deviceScaleFactor }) must be a number above 0');
  }
}

function validateScreencast(screencast: unknown): void {
  if (!isPlainObject(screencast)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ screencast }) must be a plain object: { size?, quality? }');
  }
  for (const key of Object.keys(screencast)) {
    if (key !== 'size' && key !== 'quality') {
      throw new ConfigurationError('INVALID_CONFIG', `web({ screencast }) has unknown key "${key}"; it is { size?, quality? }, and which attempts record is the config's video`);
    }
  }
  const { size, quality } = screencast as { size?: unknown; quality?: unknown };
  if (size !== undefined) validatePixelSize('web({ screencast: { size } })', size);
  if (quality !== undefined && (!Number.isInteger(quality) || (quality as number) < 0 || (quality as number) > 100)) {
    throw new ConfigurationError('INVALID_CONFIG', 'web({ screencast: { quality } }) must be an integer from 0 through 100');
  }
}

function validateTestIdAttribute(attribute: unknown): void {
  if (typeof attribute !== 'string' || !ATTRIBUTE_NAME.test(attribute)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ testIdAttribute }) must be an attribute name such as "data-testid", got ${JSON.stringify(attribute)}`,
    );
  }
}

function validateChromiumSandbox(chromiumSandbox: unknown): void {
  if (typeof chromiumSandbox !== 'boolean') {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `web({ chromiumSandbox }) must be a boolean, got ${JSON.stringify(chromiumSandbox)}`,
    );
  }
}
