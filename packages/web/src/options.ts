import { ConfigurationError, rejectUnknownOptions, TestError, type ViewportSize } from '@e2e-dev/core/engine';
import type { BrowserName, CdpEndpointResolver } from './browser-connection.ts';
import type { WebInitScript } from './init-scripts.ts';
import type { WebMedia } from './media.ts';
import { obj } from './objects.ts';
import type { BrowserProvider } from './provider.ts';
import type { WebSettings } from './worker.ts';

/**
 * Attach to a remote browser over CDP instead of launching a local one. The
 * seam a hosted-browser engine plugs into: a per-run cloud session (its
 * endpoint provisioned only once the run starts) resolves through
 * `cdpEndpoint` when a worker starts, and again when a handle opens after a
 * disconnect.
 * Supplying `reconnectEndpoint` opts into a persistent context instead.
 */
export interface WebConnectOptions {
  /**
   * Resolves the CDP endpoint (a `ws://`/`wss://` or `http://` DevTools URL)
   * to attach to. Async because a hosted endpoint is not known at config load;
   * called once per worker when it starts, and again when a handle opens and
   * finds the session dropped, so a fresh per-run URL reconnects cleanly.
   * With `reconnectEndpoint`, the worker defers provisioning and every handle
   * (each test's context) calls this resolver for a fresh, dedicated browser
   * instead. `signal` aborts when the worker or handle that needs the browser is
   * cancelled or exceeds its budget: a resolver that provisions a session
   * should stop and release it, since a browser that arrives late is detached.
   */
  readonly cdpEndpoint: CdpEndpointResolver;
  /**
   * Opts into a dedicated persistent remote context. `cdpEndpoint` provisions
   * a fresh browser for each handle; this resolver reconnects to that
   * same browser after a transport drop. Called once before the next
   * operation, within its budget. The original browser and page must survive.
   * Dispatched operations are never retried. The host owns browser cleanup.
   * Context replacement, saved sessions, the app's headers and basicAuth, touchscreen (when `true`), userAgent, locale, timezoneId, and deviceScaleFactor are unavailable in this mode.
   */
  readonly reconnectEndpoint?: CdpEndpointResolver;
}

/** The engine's screencast of the page: the frame size and the JPEG quality of the frames it encodes. */
export interface WebScreencastOptions {
  /** Frame size in pixels; default the viewport's, or the window's under `viewport: null`. A smaller size makes a smaller file. */
  readonly size?: ViewportSize;
  /** JPEG quality of each captured frame, 0 through 100; default 90. */
  readonly quality?: number;
}

/** Credentials, headers, and permissions for either kind of browser destination. */
export interface WebAppBaseOptions {
  /**
   * Plain credentials for the app's HTTP challenge. The password is
   * automatically redacted. An undefined or empty password, such as an unset
   * environment variable, fails with `INVALID_CONFIG` when the target starts,
   * so the config still loads for other targets.
   */
  readonly basicAuth?: { readonly username: string; readonly password: string | undefined } | undefined;
  readonly permissions?: Readonly<Record<string, 'grant' | undefined>> | 'all' | undefined;
  /**
   * HTTP headers added to every request the browser sends to the app's
   * origin (the resolved URL's scheme, host, and port) or one in
   * `credentialOrigins`: a preview-protection bypass token, a tunnel's
   * interstitial skip. A request to any other origin (another port on the
   * same host, a sibling subdomain, a CDN) goes without them.
   * Each redirect is checked again, so a redirect from the app to an
   * identity provider does not carry them there. Add a redirect target that
   * needs them to `credentialOrigins`.
   * Names are case-insensitive; a header the page already
   * sends under the same name is replaced. Applies to every path onto the
   * page, deterministic and agent-driven alike. Injecting headers routes
   * every request of the attempt, which turns the browser's HTTP cache off
   * and blocks service workers (a worker's requests bypass routing, so a
   * page it controlled would reach the gate bare).
   */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /**
   * More origins that receive `headers` and the app's `basicAuth`, beyond
   * the app's own: an API host or a redirect target behind the same gate.
   * Exact origins, such as `https://api.example.com`; requires `headers` or
   * `basicAuth`.
   */
  readonly credentialOrigins?: readonly string[] | undefined;
}

/** Open a fixed URL or the URL a runner service returns. */
export type WebAppOptions<ServiceName extends string = string> = WebAppBaseOptions & (
  | { readonly url: string; readonly service?: undefined }
  | { readonly service: ServiceName; readonly url?: undefined }
);

/** Options of the browser engine. */
export interface WebOptions<ServiceName extends string = string> {
  readonly app: WebAppOptions<ServiceName>;
  /** Give each context its own local browser process. By default contexts share the worker's browser. */
  readonly dedicatedProcess?: boolean | undefined;
  /**
   * Browser to launch: `chromium` (the default), `firefox`, or `webkit`.
   * Firefox and WebKit run headless only, on macOS arm64, Linux x64, Linux
   * arm64, and Windows x64. A `BrowserProvider` leases hosted browsers
   * instead: one per worker slot at `provision`, or one per attempt, each
   * attached to over CDP and released when its scope ends. A provider,
   * `firefox`, and `webkit` each exclude `connect`.
   */
  readonly browser?: BrowserName | BrowserProvider | undefined;
  /**
   * Whether a locally launched Chromium runs with its OS sandbox on; default
   * `true` on macOS and Windows, `false` on Linux. Firefox and WebKit ignore
   * it.
   */
  readonly chromiumSandbox?: boolean | undefined;
  /**
   * Initial viewport of every attempt's page; default 1280 by 720. `null`
   * emulates no size: the page fills the browser window, whatever size the
   * window has (a hosted browser's live view, a headed run), and
   * `context.setViewport` still fixes one for the rest of the attempt.
   */
  readonly viewport?: ViewportSize | null | undefined;
  /**
   * Device pixels per CSS pixel on every attempt's page, as
   * `window.devicePixelRatio` reads it; default 1. At 2 the page renders as
   * on a high-density display, and every saved screenshot
   * (`screen.screenshot()`, a failure's, an `agent.assert`'s) is twice the
   * viewport's size on each side. The factor does not change the image the
   * model reads or the default `'css'` image `toHaveScreenshot` compares; pass
   * `scale: 'device'` to `toHaveScreenshot` to compare native device pixels. It needs a viewport
   * size, so `viewport: null` refuses it, and a persistent context
   * (`connect.reconnectEndpoint`, or a provider with `scope: 'attempt'`)
   * refuses it.
   */
  readonly deviceScaleFactor?: number | undefined;
  /**
   * How the engine's own screencast records an attempt that records video.
   * A browser provider that records (`BrowserProvider.record`) records in
   * its place, and ignores these. Which attempts record is the config's
   * `video`, not an engine option.
   */
  readonly screencast?: WebScreencastOptions | undefined;
  /**
   * Attach to a remote browser over CDP instead of launching locally. Wired
   * by a hosted-browser engine.
   */
  readonly connect?: WebConnectOptions | undefined;
  /**
   * The attribute that carries an element's test id: what the `testId` query
   * (`screen.getByTestId`) resolves and what `SemanticNode.testId` reports.
   * Defaults to `data-testid`.
   */
  readonly testIdAttribute?: string | undefined;
  /**
   * Emulates a touchscreen in every attempt's context. Defaults to `false`.
   *
   * Touch operations (`tap()`, `doubleTap()`, `check()`, `uncheck()`,
   * `longPress()`, `dragTo()`, `swipe()`, `screen.tapAt()`,
   * `screen.doubleTapAt()`, `screen.swipe()`, and file-chooser taps)
   * dispatch touch input. `click()`, `dblclick()`,
   * `hover()`, `secondaryTap()`, and `screen.mouse` stay mouse input.
   *
   * Chromium only: on Firefox or WebKit the config fails to load with
   * `UNSUPPORTED_CAPABILITY`. `touchscreen: true` throws `INVALID_CONFIG` on a
   * persistent context (`connect.reconnectEndpoint`, or a `scope: 'attempt'`
   * provider).
   */
  readonly touchscreen?: boolean | undefined;
  /**
   * The `User-Agent` every attempt's context sends and `navigator.userAgent`
   * reports: for an app that switches into a test mode on a marker in the agent string.
   * Defaults to the browser's own. A `user-agent` entry in `app.headers` beside
   * it is `INVALID_CONFIG`, and so is a persistent context
   * (`connect.reconnectEndpoint`, or a provider with `scope: 'attempt'`).
   */
  readonly userAgent?: string | undefined;
  /**
   * The locale every attempt's context runs in, a BCP 47 tag such as
   * `de-DE`: what `navigator.language`, `Intl` formatting, and the `Accept-Language` header
   * report. Defaults to the browser's own. An `accept-language` entry in
   * `app.headers` beside it is `INVALID_CONFIG`, and so is a persistent context
   * (`connect.reconnectEndpoint`, or a provider with `scope: 'attempt'`).
   */
  readonly locale?: string | undefined;
  /**
   * The IANA time zone every attempt's context runs in, such as
   * `Europe/Berlin`: what `Date` and `Intl` resolve local time against. Defaults to the
   * machine's. WebKit fails with `UNSUPPORTED_CAPABILITY`. A persistent
   * context (`connect.reconnectEndpoint`, or a provider with
   * `scope: 'attempt'`) is `INVALID_CONFIG`.
   */
  readonly timezoneId?: string | undefined;
  /**
   * The `prefers-color-scheme` every page reports from its first paint, to
   * its `@media` rules and to `matchMedia`. Defaults to the browser's own.
   * `context.emulateMedia` changes it for the rest of one attempt.
   */
  readonly colorScheme?: WebMedia['colorScheme'] | undefined;
  /**
   * The `prefers-reduced-motion` every page reports from its first paint:
   * `'reduce'` lets an app's own rule turn its animations off, so none races an
   * assertion. Defaults to the browser's own. `context.emulateMedia`
   * changes it for the rest of one attempt.
   */
  readonly reducedMotion?: WebMedia['reducedMotion'] | undefined;
  /**
   * Scripts every document runs before the page's own, in every tab and
   * frame: JavaScript source, a `{ path }` relative to the project root, or a
   * function, which cannot close over test variables.
   */
  readonly initScripts?: readonly WebInitScript[] | undefined;
  /**
   * Launches the browser with WebMCP, the experimental browser API a page
   * registers tools through (`document.modelContext`), so `screen.webMcp` can list and
   * call them. Off by default: with it the page sees an API most browsers do
   * not have yet. Only for a Chromium the engine launches; one reached through
   * `connect` or a provider has to be started with `--enable-features=WebMCP`
   * itself.
   */
  readonly webMcp?: boolean | undefined;
}

/** Per-context overrides accepted by launch(). */
export type WebLaunchOptions = Pick<WebOptions, 'dedicatedProcess' | 'viewport' | 'locale' | 'timezoneId'>;

type PersistentSettings = {
  readonly connect?: WebConnectOptions | undefined;
  readonly provider?: { readonly name: string; readonly scope?: string | undefined } | undefined;
};

export function isPersistent(settings: PersistentSettings): boolean {
  return persistentMode(settings) !== undefined;
}

export function persistentMode(settings: PersistentSettings): string | undefined {
  if (settings.connect?.reconnectEndpoint !== undefined) return 'connect.reconnectEndpoint';
  if (settings.provider?.scope === 'attempt') return `browser provider "${settings.provider.name}" with scope "attempt"`;
  return undefined;
}

export function persistentContextLimit(settings: PersistentSettings): ConfigurationError {
  const leased = settings.provider !== undefined;
  return new ConfigurationError(
    'UNSUPPORTED_CAPABILITY',
    `context.storage.clear() is unavailable with ${persistentMode(settings) ?? 'a persistent context'}: it replaces the browser context, and the context rides one persistent context${leased ? '; every context already starts on a fresh browser, and scope "worker" can clear one mid-test' : ''}`,
  );
}

const CREATION_OPTION_KEYS = ['headers', 'touchscreen', 'userAgent', 'locale', 'timezoneId', 'deviceScaleFactor'] as const satisfies readonly (keyof WebSettings)[];

export function validateContextOptions(options: WebSettings, launch = false): void {
  const invalid = (key: string, message: string) => launch
    ? new TestError('INVALID_ARGUMENT', `web launch overrides.${key} ${message}`)
    : new ConfigurationError('INVALID_CONFIG', `web({ ${key} }) ${message}`);
  const { dedicatedProcess, locale, timezoneId, viewport, headers } = options;
  if (typeof dedicatedProcess !== 'boolean') throw invalid('dedicatedProcess', 'must be a boolean');
  if (dedicatedProcess && (options.connect !== undefined || options.provider !== undefined)) {
    throw invalid('dedicatedProcess', 'requires a local browser');
  }
  if (locale !== undefined) {
    if (typeof locale !== 'string' || !isLanguageTag(locale)) {
      throw invalid('locale', `must be a BCP 47 language tag such as "de-DE", got ${JSON.stringify(locale)}`);
    }
    if (headers && Object.keys(headers).some((name) => name.toLowerCase() === 'accept-language')) {
      throw invalid('locale', 'and an accept-language header in app.headers conflict; set locale only');
    }
  }
  if (timezoneId !== undefined && (typeof timezoneId !== 'string' || !isTimeZone(timezoneId))) {
    throw invalid('timezoneId', `must be an IANA time zone such as "Europe/Berlin", got ${JSON.stringify(timezoneId)}`);
  }
  if (timezoneId !== undefined && options.browserName === 'webkit') {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `${launch ? 'web launch overrides.timezoneId' : 'web({ timezoneId })'} is not supported on WebKit, where Date strings and workers stay in the time zone of this machine. Use browser: 'chromium' or 'firefox'`,
    );
  }
  if (viewport !== undefined && viewport !== null) {
    const problem = pixelSizeProblem(viewport);
    if (problem) throw invalid('viewport', problem);
  }
  if (options.deviceScaleFactor !== undefined && viewport === null) {
    if (launch) throw invalid('viewport', 'cannot be null when web({ deviceScaleFactor }) is set');
    throw invalid('deviceScaleFactor', 'needs a viewport size; viewport: null leaves the window at its own scale');
  }
  const mode = persistentMode(options);
  const creationOptions = CREATION_OPTION_KEYS.filter((key) => (key === 'touchscreen' ? options.touchscreen : options[key] !== undefined));
  if (mode !== undefined && creationOptions.length > 0) {
    const message = `${mode} uses a persistent context; ${creationOptions.map((key) => (key === 'headers' ? 'app.headers' : key)).join(', ')} ${creationOptions.length === 1 ? 'requires' : 'require'} a newly created context`;
    if (launch) throw new TestError('INVALID_ARGUMENT', `web launch overrides: ${message}`);
    throw new ConfigurationError('INVALID_CONFIG', message);
  }
}

export function contextSettings(settings: WebSettings, overrides?: WebLaunchOptions): WebSettings {
  if (overrides === undefined) return settings;
  rejectUnknownOptions('web launch overrides', overrides, ['dedicatedProcess', 'viewport', 'locale', 'timezoneId']);
  const resolved = { ...settings, ...obj(overrides) };
  validateContextOptions(resolved, true);
  return resolved;
}

function isLanguageTag(tag: string): boolean {
  try {
    const { language } = new Intl.Locale(tag);
    return language !== undefined && language !== 'und';
  } catch {
    return false;
  }
}

function isTimeZone(timeZone: string): boolean {
  if (/^[+-]/.test(timeZone)) return false;
  try {
    canonicalTimeZone(timeZone);
    return true;
  } catch {
    return false;
  }
}

export function canonicalTimeZone(timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
}

export function validatePixelSize(option: string, size: unknown): void {
  const problem = pixelSizeProblem(size);
  if (problem) throw new ConfigurationError('INVALID_CONFIG', `${option} ${problem}`);
}

function pixelSizeProblem(size: unknown): string | undefined {
  const fields = isPlainObject(size) ? size : {};
  const { width, height } = fields as { width?: unknown; height?: unknown };
  const unknownKey = Object.keys(fields).find((key) => key !== 'width' && key !== 'height');
  if (unknownKey !== undefined) {
    return `has unknown key "${unknownKey}"; it is { width, height }`;
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || (width as number) < 1 || (height as number) < 1) {
    return 'must be { width, height } in whole pixels, each at least 1';
  }
  return undefined;
}

export function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
