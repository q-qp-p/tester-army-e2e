import { createRequire } from 'node:module';
import path from 'node:path';
import { EngineError, isTimeoutReason } from '@e2e-dev/core/engine';
import type * as native from './native.ts';
import type { Rect } from './nodes.ts';

export type { ActOptions, LaunchOptions, MouseMoveOptions, PointerTarget, PressOptions } from './native.ts';

type Native = typeof native;

interface Disposition {
  readonly delivery?: string;
}

export interface DriverError {
  readonly code: string;
  readonly message: string;
  readonly disposition?: Disposition;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type Envelope<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: DriverError };

export interface RawMenuItem {
  readonly title: string;
  readonly enabled: boolean;
  readonly checked: boolean;
  readonly shortcut?: string;
  readonly submenu?: readonly RawMenuItem[];
}

export interface RawMenuLevelItem {
  readonly title: string;
  readonly enabled: boolean;
  readonly hasSubmenu: boolean;
}

export interface RawWindow {
  readonly id: string;
  readonly title?: string;
  readonly is_focused?: boolean;
  readonly sheet_focused?: boolean;
  readonly sheet_id?: string;
  readonly is_main?: boolean;
  readonly visible?: boolean;
  readonly accessible?: boolean;
  readonly minimized?: boolean;
  readonly pid?: number;
  readonly bounds?: Rect;
  readonly system?: boolean;
}

export interface Launched {
  readonly pid: number;
  readonly app: string;
  readonly bundle_id?: string;
  readonly started?: number;
  readonly running_before: readonly number[];
}

export interface Pressed {
  readonly copied?: string;
}

export interface RunningCopy {
  readonly pid: number;
  readonly app: string;
  readonly bundle_id: string;
  readonly started?: number;
  readonly active: boolean;
}

export interface Reopened {
  readonly sent: boolean;
  readonly window: boolean;
}

export type DesktopDriver = Native & {
  readonly version: string;
};

const PLATFORM_PACKAGES: Readonly<Record<string, string>> = {
  'darwin-arm64': '@e2e-dev/desktop-darwin-arm64',
  'darwin-x64': '@e2e-dev/desktop-darwin-x64',
  'win32-x64': '@e2e-dev/desktop-win32-x64',
};

const ownRequire = createRequire(import.meta.url);

export function loadNativeDriver(): DesktopDriver {
  const platform = `${process.platform}-${process.arch}`;
  const packageName = PLATFORM_PACKAGES[platform];
  if (packageName === undefined) {
    const remedy =
      process.platform === 'win32'
        ? '; run under x64 Node.js or use another engine'
        : '';
    throw new EngineError(
      'UNSUPPORTED_CAPABILITY',
      `@e2e-dev/desktop has no native driver for ${process.platform} on ${process.arch}: it drives macOS apps, and Windows apps on x64${remedy}`,
      { retryable: false },
    );
  }
  const failures: string[] = [];
  let dlopenFailed = false;
  const builds: readonly [string, () => string][] = [
    [path.join(import.meta.dirname, '..', `desktop.${platform}.node`), () => 'checkout build'],
    [packageName, () => (ownRequire(`${packageName}/package.json`) as { version: string }).version],
  ];
  for (const [specifier, version] of builds) {
    try {
      return { ...(ownRequire(specifier) as Native), version: version() };
    } catch (cause) {
      const text = (cause as Error).message;
      if ((cause as { code?: unknown }).code === 'ERR_DLOPEN_FAILED' || /The specified module could not be found/i.test(text)) {
        dlopenFailed = true;
      }
      failures.push(`${specifier}: ${text.split('\n')[0] ?? ''}`);
    }
  }
  const windowsDll =
    process.platform === 'win32' && dlopenFailed
      ? '; on Windows, install the Microsoft Visual C++ Redistributable (x64)'
      : '';
  throw new EngineError(
    'ENGINE_FAILURE',
    `the desktop engine's native driver could not be loaded; install ${packageName}, which npm installs with @e2e-dev/desktop on this platform (reinstall without --omit=optional, or regenerate package-lock.json if it was created on another OS${windowsDll}) (${failures.join('; ')})`,
    { retryable: false },
  );
}

export class DriverFailure extends Error {
  readonly code: string;
  readonly notDelivered: boolean;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(failure: DriverError) {
    super(failure.message);
    this.name = 'DriverFailure';
    this.code = failure.code;
    this.notDelivered = failure.disposition?.delivery === 'not_delivered';
    this.details = failure.details ?? {};
  }

  get runningBefore(): readonly number[] {
    const before = this.details.running_before;
    return Array.isArray(before) ? before.filter((pid): pid is number => typeof pid === 'number') : [];
  }
}

const MIN_INPUT_MS = 500;

export interface DriverCall {
  readonly input: boolean;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly label: string;
  readonly onCutOff?: () => void;
}

export async function call<T>(start: () => Promise<Envelope<T>>, options: DriverCall): Promise<T> {
  if (options.signal.aborted) throw abortError(options.signal, options.label);
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const cutOff = new Promise<'timeout' | 'aborted'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), options.input ? Math.max(options.timeoutMs, MIN_INPUT_MS) : options.timeoutMs);
    onAbort = () => resolve('aborted');
    options.signal.addEventListener('abort', onAbort, { once: true });
  });
  let outcome: Envelope<T> | 'timeout' | 'aborted';
  try {
    outcome = await Promise.race([start(), cutOff]);
  } catch (cause) {
    throw new EngineError('ENGINE_FAILURE', `${options.label}: the native driver failed: ${(cause as Error).message}`, { retryable: false, cause });
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) options.signal.removeEventListener('abort', onAbort);
  }
  if (outcome === 'aborted' || outcome === 'timeout') options.onCutOff?.();
  if (outcome === 'aborted') throw abortError(options.signal, options.label, options.input);
  if (outcome === 'timeout') {
    throw options.input
      ? new EngineError('ACTION_MAY_HAVE_COMMITTED', `${options.label} timed out before the driver answered; its input may have reached the app`, {
        retryable: false,
        cause: new EngineError('OPERATION_TIMEOUT', `${options.label} timed out`, { retryable: false }),
      })
      : new EngineError('OPERATION_TIMEOUT', `${options.label} timed out`, { retryable: false });
  }
  if (!outcome.ok) throw new DriverFailure(outcome.error);
  return outcome.data;
}

export function abortError(signal: AbortSignal, label: string, sent = false): EngineError {
  if (!isTimeoutReason(signal.reason)) return new EngineError('CANCELLED', `${label} was cancelled`, { retryable: false });
  if (sent) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label} timed out before the driver answered; its input may have reached the app`, { retryable: false, cause: signal.reason });
  return new EngineError('OPERATION_TIMEOUT', `${label} timed out`, { retryable: false, cause: signal.reason });
}

const STALE_CODES = new Set(['STALE_REF', 'ELEMENT_NOT_FOUND']);
const UNSUPPORTED_CODES = new Set(['ACTION_NOT_SUPPORTED', 'POLICY_DENIED']);
const GONE_CODES = new Set(['APP_NOT_FOUND']);
const REFUSED_CODES = new Set(['ACTION_FAILED', 'TIMEOUT']);

export function translate(cause: unknown, label: string, input: boolean): Error {
  if (!(cause instanceof DriverFailure)) return cause instanceof Error ? cause : new EngineError('ENGINE_FAILURE', `${label}: ${String(cause)}`, { retryable: false });
  const text = cause.message.startsWith(`${label}: `) ? cause.message : `${label}: ${cause.message}`;
  if (input && !cause.notDelivered) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${text} (the input may have reached the app)`, { retryable: false, cause });
  if (STALE_CODES.has(cause.code)) return new EngineError('NODE_STALE', text, { retryable: true, cause });
  if (cause.code === 'APP_UNRESPONSIVE' && cause.details.retryable === true) return new EngineError('NODE_STALE', text, { retryable: true, cause });
  if (UNSUPPORTED_CODES.has(cause.code)) return new EngineError('UNSUPPORTED_CAPABILITY', text, { retryable: false, cause });
  if (GONE_CODES.has(cause.code)) return new EngineError('INVALID_STATE', `${text}; open the app with app.open()`, { retryable: false, cause });
  if (cause.code === 'WINDOW_NOT_FOUND') return new EngineError('NOT_ACTIONABLE', text, { retryable: false, cause });
  if (cause.code === 'TIMEOUT' && !input) return new EngineError('OPERATION_TIMEOUT', text, { retryable: false, cause });
  if (REFUSED_CODES.has(cause.code)) return new EngineError('NOT_ACTIONABLE', text, { retryable: false, cause });
  if (cause.code === 'PERM_DENIED') {
    return new EngineError('ENGINE_FAILURE', `${text}. Grant Accessibility (and Screen Recording, for screenshots) to the app that starts e2e, such as your terminal, then run again`, { retryable: false, cause });
  }
  return new EngineError('ENGINE_FAILURE', text, { retryable: false, cause });
}
