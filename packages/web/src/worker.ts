import { ConfigurationError, type EngineDoctorCheck, type EngineDoctorOptions, type EngineProvisionOptions, type EngineProvisionResult, type ViewportSize } from '@e2e-dev/core/engine';
import { obj } from './objects.ts';
import { defaultChromiumSandbox, type BrowserLaunchOptions, type BrowserName } from './browser-connection.ts';
import { ConfiguredInitScripts } from './init-scripts.ts';
import { browserCheck, ensureBrowsersInstalled, launchSupportProblem, projectEnv } from './install.ts';
import type { WebMedia } from './media.ts';
import { contextSettings, type WebAppBaseOptions, type WebConnectOptions, type WebOptions, type WebScreencastOptions } from './options.ts';
import { lowercaseNames } from './protected-app.ts';
import { prepareLeases, type BrowserProvider, type WebResource } from './provider.ts';
import { DEFAULT_VIEWPORT } from './support.ts';
import { WEBMCP_LAUNCH_ARG } from './webmcp.ts';

const DEFAULT_TEST_ID_ATTRIBUTE = 'data-testid';

export interface WebSettings {
  readonly browserName: BrowserName;
  readonly dedicatedProcess: boolean;
  readonly provider: BrowserProvider | undefined;
  readonly connect: WebConnectOptions | undefined;
  readonly chromiumSandbox: boolean;
  readonly launch: BrowserLaunchOptions;
  readonly viewport: ViewportSize | null;
  readonly deviceScaleFactor: number | undefined;
  readonly screencast: WebScreencastOptions;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly credentialOrigins: readonly string[] | undefined;
  readonly testIdAttribute: string;
  readonly touchscreen: boolean;
  readonly userAgent: string | undefined;
  readonly locale: string | undefined;
  readonly timezoneId: string | undefined;
  readonly media: WebMedia;
  readonly initScripts: NonNullable<WebOptions['initScripts']>;
}

export function webSettings(
  options: Omit<WebOptions, 'app'>,
  app: Pick<WebAppBaseOptions, 'headers' | 'credentialOrigins'>,
  provider: BrowserProvider | undefined,
): WebSettings {
  const { dedicatedProcess = false, viewport = DEFAULT_VIEWPORT } = options;
  return {
    browserName: typeof options.browser === 'string' ? options.browser : 'chromium',
    dedicatedProcess,
    provider,
    connect: options.connect,
    chromiumSandbox: options.chromiumSandbox ?? defaultChromiumSandbox(),
    launch: options.webMcp === true ? { args: [WEBMCP_LAUNCH_ARG] } : {},
    viewport,
    deviceScaleFactor: options.deviceScaleFactor,
    screencast: options.screencast ?? {},
    headers: app.headers === undefined ? undefined : lowercaseNames(app.headers),
    credentialOrigins: app.credentialOrigins,
    testIdAttribute: options.testIdAttribute ?? DEFAULT_TEST_ID_ATTRIBUTE,
    touchscreen: options.touchscreen ?? false,
    userAgent: options.userAgent,
    locale: options.locale,
    timezoneId: options.timezoneId,
    media: obj({ colorScheme: options.colorScheme, reducedMotion: options.reducedMotion }),
    initScripts: options.initScripts ?? [],
  };
}

export async function prepareWeb(settings: WebSettings, options: EngineProvisionOptions): Promise<EngineProvisionResult<WebResource>> {
  contextSettings(settings, options.overrides);
  await new ConfiguredInitScripts(settings.initScripts).load(options.projectRoot);
  if (settings.provider !== undefined) return prepareLeases(settings.provider, options);
  if (settings.connect === undefined) {
    const problem = launchSupportProblem(settings.browserName, options.headed);
    if (problem !== undefined) throw new ConfigurationError('UNSUPPORTED_CAPABILITY', problem);
    await ensureBrowsersInstalled([settings.browserName], { env: projectEnv(options.projectRoot), signal: options.signal, log: (line) => options.onEvent({ type: 'notice', message: line }), headed: options.headed });
  }
  return {};
}

export async function doctorWeb(settings: WebSettings, options: EngineDoctorOptions): Promise<readonly EngineDoctorCheck[]> {
  const scripts = await new ConfiguredInitScripts(settings.initScripts).doctor(options.projectRoot);
  if (settings.provider !== undefined) return [...scripts, { id: 'browser', status: 'skip', message: `browsers come from the "${settings.provider.name}" provider` }];
  if (settings.connect !== undefined) return [...scripts, { id: 'browser', status: 'skip', message: 'the browser is attached over CDP' }];
  return [...scripts, ...(await browserCheck(settings.browserName, projectEnv(options.projectRoot), options.headed, { sandbox: settings.chromiumSandbox, signal: options.signal }))];
}
