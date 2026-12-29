import path from 'node:path';
import { addMembers } from './context.ts';
import { asEngineError, classifyError, ConfigurationError, E2EError, errorMessage, hasCause, InfrastructureError, isE2EError, TestError } from '../internal/errors.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { stepTimeout } from '../internal/time.ts';
import { navigationLabel, printableUrl, redactUrlsInText } from '../internal/urls.ts';
import type { LocatorEngine } from '../locator/engine.ts';
import type { ResolvedTarget } from '../config/resolve.ts';
import { diagnosticCall } from '../engine/surface.ts';
import type { ActionOptions, App, ScreenScreenshotOptions, RecordedVideo, RecordingOptions } from '../types.ts';
import { captureAppScreenshot, describeAppScreenshot, parseAppScreenshotCall } from './app-screenshot.ts';
import type { ClientEnvironment } from './client.ts';
import { recordedPageEnding, sessionRecordings } from './recordings.ts';
import { adoptSecrets, sessionLedger } from './secrecy.ts';
import { rememberStorage, restorableStorage } from './storage-blob.ts';

export interface AppLifecycle extends App {
  openInitial(): Promise<boolean>;
  navigate(url: string, options?: ActionOptions): Promise<void>;
  clear(): Promise<void>;
  back(options?: ActionOptions): Promise<void>;
  screenshot(labelOrOptions?: string | ScreenScreenshotOptions, options?: ScreenScreenshotOptions): Promise<string>;
  startRecording(options?: RecordingOptions): Promise<void>;
  stopRecording(): Promise<readonly [RecordedVideo, ...RecordedVideo[]]>;
  readStorage(): Promise<Blob>;
  writeStorage(storage: unknown): Promise<void>;
}

function unreachableApp(cause: unknown, url: string, hint = 'check that the app is running at this URL'): InfrastructureError | undefined {
  const error = isE2EError(cause) && cause.code === 'APP_UNREACHABLE' ? cause : asEngineError(cause);
  if (error?.code !== 'APP_UNREACHABLE') return undefined;
  const trimmed = error.message.trim();
  const detail = /^[A-Za-z0-9_.-]{1,64}$/.test(trimmed) ? trimmed : '';
  return new InfrastructureError(
    'APP_UNREACHABLE',
    detail === '' ? `nothing answered at ${url}; ${hint}` : `nothing answered at ${url} (${detail}); ${hint}`,
    { cause: new Error(detail === '' ? 'APP_UNREACHABLE' : detail) },
  );
}

function stackWithoutModuleFrames(stack: string): string {
  return stack
    .split('\n')
    .map((line) => (/^\s+at\s/.test(line) ? line.replace(/file:\/\/[^\s)]+:\d+:\d+/g, '') : line))
    .join('\n');
}

function hasSensitiveUrl(text: string): boolean {
  return redactUrlsInText(text) !== text;
}

function causeHasSensitiveUrl(cause: unknown, seen = new WeakSet<object>()): boolean {
  if (cause === null || cause === undefined) return false;
  if (typeof cause === 'object') {
    if (seen.has(cause)) return false;
    seen.add(cause);
  }
  if (hasSensitiveUrl(errorMessage(cause))) return true;
  if (cause instanceof Error) {
    if (cause.stack !== undefined && hasSensitiveUrl(stackWithoutModuleFrames(cause.stack))) return true;
    if ('cause' in cause && cause.cause !== undefined && causeHasSensitiveUrl(cause.cause, seen)) return true;
    if (cause instanceof AggregateError && cause.errors.some((each) => causeHasSensitiveUrl(each, seen))) return true;
  }
  return false;
}

function echoesNavigation(message: string, input: string): boolean {
  if (message.includes(input)) return true;
  return ['?', '#'].some((delimiter) => {
    const start = input.indexOf(delimiter);
    return start !== -1 && message.includes(input.slice(start));
  });
}

const SETUP_DIAGNOSTICS = new Set(['APP_URL_REQUIRED', 'TEST_SETUP_FAILED', 'POLICY_DENIED', 'INVALID_ARGUMENT']);

const BROWSER_ERROR_TEXT = /^(?:net::ERR_[A-Z0-9_]{1,64}|Download is starting|Navigation failed \([A-Z0-9_]{1,64}\))$/;

function navigationReason(cause: unknown): string | undefined {
  if (asEngineError(cause)?.code === 'OPERATION_TIMEOUT') return classifyError(cause).message;
  let reason: string | undefined;
  hasCause(cause, (error) => {
    const { errorText, replacement } = error as { readonly errorText?: unknown; readonly replacement?: unknown };
    if (typeof errorText !== 'string' || !BROWSER_ERROR_TEXT.test(errorText)) return false;
    reason = replacement === undefined ? errorText : `${errorText}: the page replaced it with its own navigation`;
    return true;
  });
  return reason;
}

function failedOpen(target: Pick<ResolvedTarget, 'unreachableHint'>, base: LocatorEngine['session']['baseUrl'], url: string, cause: unknown): unknown {
  const resolved = URL.parse(url, base?.href);
  if (resolved !== null && ['http:', 'https:'].includes(resolved.protocol)) {
    const unreachable = unreachableApp(cause, printableUrl(resolved.href), target.unreachableHint);
    if (unreachable !== undefined) return unreachable;
  }
  const label = navigationLabel(url, base?.href);
  const trimmed = url.trim();
  const resolvedSensitive =
    resolved !== null && (resolved.username !== '' || resolved.password !== '' || resolved.search !== '' || resolved.hash !== '');
  const sensitiveInput = label !== trimmed || resolvedSensitive;
  const setupDiagnostic = isE2EError(cause) && SETUP_DIAGNOSTICS.has(cause.code) && !echoesNavigation(cause.message, trimmed);
  if ((!sensitiveInput || setupDiagnostic) && !causeHasSensitiveUrl(cause)) return cause;
  const { category, code, retryable } = classifyError(cause);
  const reason = navigationReason(cause);
  const fallback = `navigation${label === '' ? '' : ` to ${label}`} failed${reason === undefined ? '' : `: ${reason}`}`;
  if (sensitiveInput) return new E2EError(category, code, fallback, { retryable });
  const scrubbed = redactUrlsInText(errorMessage(cause));
  return new E2EError(category, code, scrubbed.trim() === '' ? fallback : scrubbed, { retryable });
}

const SHOWN_SCREEN_BUDGET_MS = 250;
const PAGE_KEEPING_CODES: ReadonlySet<string> = new Set(['SESSION_INVALID', 'UNSUPPORTED_CAPABILITY']);

export type LifecycleEnvironment = Pick<ClientEnvironment, 'config' | 'steps' | 'target' | 'session' | 'artifacts'>;

export function appLifecycle(environment: LifecycleEnvironment, engine: LocatorEngine): AppLifecycle {
  const { config, steps, target } = environment;
  const base = engine.session.baseUrl;
  const recordings = sessionRecordings(environment.session, target.name);
  const recordingOperation = () => {
    const { screenId: _screen, ...operation } = engine.operation();
    return operation;
  };
  const shownScreen = () => {
    const operation = recordingOperation();
    const timeoutMs = Math.min(operation.timeoutMs, SHOWN_SCREEN_BUDGET_MS);
    return engine.session.windows.list(diagnosticCall({ ...operation, timeoutMs })).then(({ activeId }) => activeId, () => undefined);
  };
  const replacingPage = async (replace: () => Promise<void>): Promise<void> => {
    const pageStayed = recordedPageEnding(engine.session);
    if (pageStayed === undefined) return replace();
    const shown = await shownScreen();
    try {
      await replace();
    } catch (cause) {
      if (isE2EError(cause) && PAGE_KEEPING_CODES.has(cause.code) && shown !== undefined && shown === (await shownScreen())) pageStayed();
      throw cause;
    }
  };
  const lifecycleMs = (): number => engine.lifecycleTimeout ?? config.timeout;

  const storage = (operation: 'get' | 'set') => {
    const { captureState, restoreState } = engine.session;
    if (captureState === undefined || restoreState === undefined) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `context.storage.${operation}() cannot run on target "${target.name}": engine ${target.engine.name} has no storage capability`);
    }
    return { capture: captureState, restore: restoreState };
  };

  const { logs, errors } = steps.appLogs.streams({ owner: 'app', steps, session: environment.session });

  return {
    async openInitial() {
      if (engine.session.app.hasOpen) {
        await this.open();
        return true;
      }
      if (base !== undefined) {
        if (engine.session.verbs.has('navigate')) {
          await this.navigate(base.href);
          return true;
        }
        throw new ConfigurationError(
          'UNSUPPORTED_CAPABILITY',
          `target "${target.name}" has a base URL, but engine ${target.engine.name} can neither open the app nor navigate to ${base.href}`,
        );
      }
      return false;
    },
    async open(options) {
      if (typeof options === 'string') {
        const hint = engine.session.verbs.has('navigate') ? ': open one with screen.navigate(path)' : '';
        throw new TestError('INVALID_ARGUMENT', `app.open() takes an options object, not a path${hint}`);
      }
      if (options !== undefined && !isPlainObject(options)) throw new TestError('INVALID_ARGUMENT', 'app.open() takes an options object');
      if (options?.restart !== undefined && typeof options.restart !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'app.open() option restart must be a boolean');
      const { timeout: requested, ...given } = options ?? {};
      const timeout = stepTimeout(requested, 'app.open') ?? lifecycleMs();
      await steps.run('app', 'app.open', options?.restart === true ? '{ restart: true }' : '', async () => {
        if (options?.restart === true) recordedPageEnding(engine.session);
        try {
          await engine.session.app.open(engine.operation(timeout), options === undefined ? undefined : given);
        } catch (cause) {
          throw base === undefined ? cause : failedOpen(target, base, base.href, cause);
        }
      });
    },
    async close(options) {
      rejectUnknownOptions('app.close', options, ['timeout']);
      const timeout = stepTimeout(options?.timeout, 'app.close') ?? lifecycleMs();
      await steps.run('app', 'app.close', '', () => {
        recordedPageEnding(engine.session);
        return engine.session.app.close(engine.operation(timeout));
      });
    },
    navigate: (url, options) => {
      const api = 'screen.navigate';
      return steps.run('app', api, navigationLabel(url, base?.href), async () => {
        if (typeof url !== 'string') throw new TestError('INVALID_ARGUMENT', `${api} takes the URL to open, as a string`);
        if (options !== undefined && !isPlainObject(options)) throw new TestError('INVALID_ARGUMENT', `${api} takes an options object`);
        if (!engine.session.verbs.has('navigate')) {
          throw new ConfigurationError(
            'UNSUPPORTED_CAPABILITY',
            `${api}() cannot run on target "${target.name}": engine ${target.engine.name} opens no URL or link, it launches the app and takes no path`,
          );
        }
        const { timeout: requested, ...given } = (options ?? {}) as ActionOptions & Record<string, unknown>;
        const extra = Object.keys(given).length > 0 ? given : undefined;
        try {
          await engine.session.app.navigate(
            url,
            engine.operation(stepTimeout(requested, api) ?? engine.navigationTimeout ?? lifecycleMs()),
            extra,
          );
        } catch (cause) {
          throw failedOpen(target, base, url, cause);
        }
      });
    },
    clear: () => steps.run('app', 'context.storage.clear', '', () =>
      replacingPage(() => engine.session.app.reset(engine.operation(lifecycleMs())))),
    back: (options) => steps.run('app', 'screen.back', '', async () => {
      const api = 'screen.back';
      rejectUnknownOptions(api, options, ['timeout']);
      if (!engine.session.verbs.has('back')) {
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api}() is unavailable on target "${target.name}"`);
      }
      await engine.session.app.back(engine.operation(stepTimeout(options?.timeout, api) ?? engine.actionTimeout));
    }),
    screenshot: async (labelOrOptions, options) => {
      const call = parseAppScreenshotCall(labelOrOptions, options);
      return steps.run('app', 'screen.screenshot', describeAppScreenshot(call), async () => {
        const relative = await captureAppScreenshot(engine, environment.artifacts.dir, call);
        environment.steps.attachArtifact(environment.artifacts.register('screenshot', relative));
        return path.join(environment.artifacts.dir, relative);
      });
    },
    startRecording: (options) => {
      const name = options?.name;
      return steps.run('app', 'screen.startRecording', typeof name === 'string' ? name : '', async () => {
        await recordings.startSpan(name, recordingOperation());
      });
    },
    stopRecording: () =>
      steps.run('app', 'screen.stopRecording', '', async () => {
        const { ids, videos } = await recordings.stopSpan(recordingOperation(), environment.artifacts);
        for (const id of ids) environment.steps.attachArtifact(id);
        engine.session.throwPending();
        return videos;
      }),
    readStorage: () =>
      steps.run('app', 'context.storage.get', '', async () => {
        const { capture } = storage('get');
        const { data, expiresAt } = await capture(engine.operation(lifecycleMs()));
        rememberStorage(data, sessionLedger(environment.session, config.allSecrets), target, expiresAt);
        return data;
      }),
    writeStorage: (data) =>
      steps.run('app', 'context.storage.set', '', async () => {
        const api = 'context.storage.set';
        if (!(data instanceof Blob)) throw new TestError('INVALID_ARGUMENT', `${api}() takes the Blob storage.get() returned`);
        const secrets = restorableStorage(`${api}()`, data, target);
        const { restore } = storage('set');
        adoptSecrets(sessionLedger(environment.session, config.allSecrets), secrets);
        await replacingPage(() => restore({ data }, engine.operation(lifecycleMs())));
      }),
    logs,
    errors,
  };
}

const lifecycles = new WeakMap<object, AppLifecycle>();

export async function openInitialApp(app: App): Promise<boolean> {
  return (await lifecycles.get(app)?.openInitial()) ?? false;
}

export function createApp(lifecycle: AppLifecycle, members: object | undefined): App {
  const app: App = { open: lifecycle.open.bind(lifecycle), close: lifecycle.close.bind(lifecycle), logs: lifecycle.logs, errors: lifecycle.errors };
  if (members !== undefined) addMembers(app, members, 'app');
  lifecycles.set(app, lifecycle);
  return app;
}
