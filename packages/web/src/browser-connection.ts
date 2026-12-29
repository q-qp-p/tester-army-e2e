/** Every browser the engine launches, in the order the CLI lists them. */
export const BROWSER_NAMES = ['chromium', 'firefox', 'webkit'] as const;

export type BrowserName = (typeof BROWSER_NAMES)[number];

export const BROWSER_TITLES: Readonly<Record<BrowserName, string>> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' };

/** A CDP connection endpoint and its handshake headers, resolved together. */
export interface CdpTarget {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export type CdpEndpointResolver = (signal: AbortSignal) => string | CdpTarget | Promise<string | CdpTarget>;

export interface BrowserLaunchOptions {
  readonly args?: readonly string[];
}

export function isBrowserName(name: string): name is BrowserName {
  return (BROWSER_NAMES as readonly string[]).includes(name);
}

export function browserOfProduct(product: string): BrowserName {
  if (/^firefox\//i.test(product)) return 'firefox';
  return /^webkit\//i.test(product) ? 'webkit' : 'chromium';
}

export const CHROMIUM_SANDBOX_FAILURE = /Chromium sandboxing failed!|No usable sandbox|Running as root without --no-sandbox|Failed to move to new namespace|namespace.*Operation not permitted/i;

export const CHROMIUM_SANDBOX_PROBLEM = 'Chromium failed to launch because its sandbox cannot start on this host. Pass web({ chromiumSandbox: false }) to launch without the sandbox.';

export function defaultChromiumSandbox(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'linux';
}
