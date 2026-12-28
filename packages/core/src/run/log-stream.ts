import { FIRST_SCREEN } from '../engine/contract.ts';
import type { AppLogEntry, TargetSession } from '../engine/surface.ts';
import { cutField, redactErrorParts } from '../engine/session-routes.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import type { AppError, LogEntry, LogStream } from '../types.ts';
import type { StepRecorder } from './steps.ts';

const LOG_STREAM_LIMIT = 500;

export const FIRST_UNCAUGHT = 3;

const logStreams = new WeakSet<object>();

interface Kept<T> {
  readonly index: number;
  readonly value: T;
  readonly screenId: string | undefined;
  readonly firstScreen: boolean;
}

export type AppLogLine = ({ readonly kind: 'log' } & LogEntry) | ({ readonly kind: 'error' } & AppError);

interface Kind<T> {
  readonly name: 'logs' | 'errors';
  readonly buffers: readonly Kept<T>[][];
  readonly listeners: Set<(kept: Kept<T>) => void>;
}

export interface LogViewParts {
  readonly owner: 'app' | 'screen';
  readonly screen?: string | undefined;
  readonly steps: Pick<StepRecorder, 'run'>;
  readonly session: Pick<TargetSession, 'reportsLogs' | 'reportsErrors'>;
}

export class AppLogStore {
  private readonly errorsAndWarnings: Kept<LogEntry>[] = [];
  private readonly infoAndDebug: Kept<LogEntry>[] = [];
  private readonly uncaught: Kept<AppError>[] = [];
  private readonly logs: Kind<LogEntry> = {
    name: 'logs',
    buffers: [this.errorsAndWarnings, this.infoAndDebug],
    listeners: new Set(),
  };
  private readonly errors: Kind<AppError> = {
    name: 'errors',
    buffers: [this.uncaught],
    listeners: new Set(),
  };
  private readonly ended = new AbortController();
  private last = 0;
  private readonly deliveries: (() => void)[] = [];
  private delivering = false;
  private uncaughtCount = 0;
  private readonly firstUncaught: AppError[] = [];

  constructor(private readonly redact: (text: string) => string) {}

  push(entry: AppLogEntry, at: string): void {
    if (this.ended.signal.aborted || entry.traceOnly === true || (entry.source !== 'console' && entry.source !== 'error')) {
      return;
    }

    this.last += 1;
    const origin = { index: this.last, screenId: entry.screenId, firstScreen: entry.firstScreen === true };
    const clean = (text: string): string => cutField(this.redact(text));
    if (entry.source === 'console') {
      const { level, location } = entry;
      const buffer = level === 'error' || level === 'warning' ? this.errorsAndWarnings : this.infoAndDebug;
      const value = { at, level, text: clean(entry.text), ...(location === undefined ? {} : { location: { ...location, url: clean(location.url) } }) };
      this.keep(this.logs, buffer, { ...origin, value });
      return;
    }

    const { name, message, stack } = redactErrorParts(entry.error ?? { name: '', message: entry.text, stack: '' }, this.redact);
    const value = { at, name: cutField(name), message: cutField(message), stack: cutField(stack) };
    this.uncaughtCount += 1;
    if (this.firstUncaught.length < FIRST_UNCAUGHT) {
      this.firstUncaught.push(value);
    }

    this.keep(this.errors, this.uncaught, { ...origin, value });
  }

  uncaughtErrors(): { readonly count: number; readonly first: readonly AppError[] } {
    return { count: this.uncaughtCount, first: [...this.firstUncaught] };
  }

  close(): void {
    this.ended.abort();
  }

  lines(): readonly AppLogLine[] {
    return [
      ...this.logs.buffers.flat().map((kept) => ({ index: kept.index, line: { kind: 'log', ...kept.value } satisfies AppLogLine })),
      ...this.uncaught.map((kept) => ({ index: kept.index, line: { kind: 'error', ...kept.value } satisfies AppLogLine })),
    ]
      .toSorted((a, b) => a.index - b.index)
      .map(({ line }) => line);
  }

  streams({ owner, screen, steps, session }: LogViewParts): { readonly logs: LogStream<LogEntry>; readonly errors: LogStream<AppError> } {
    const matches = (kept: Kept<unknown>): boolean => screen === undefined || (screen === FIRST_SCREEN ? kept.firstScreen : kept.screenId === screen);
    const stream = <T>(kind: Kind<T>, after: number): LogStream<T> => {
      const api = `${owner}.${kind.name}`;
      const inView = (kept: Kept<T>): boolean => kept.index > after && matches(kept);
      const held = (): Kept<T>[] => kind.buffers.flat().filter(inView).toSorted((a, b) => a.index - b.index);
      const require = (): void => {
        if (kind.name === 'logs' ? session.reportsLogs : session.reportsErrors) {
          return;
        }

        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api} needs an engine that declares ${kind.name}, and the engine of this target does not`);
      };
      const view: LogStream<T> = {
        snapshot: (...args: readonly unknown[]): Promise<readonly T[]> => {
          if (args.length > 0) {
            return Promise.reject(new TestError('INVALID_ARGUMENT', `${api}.snapshot() takes no arguments`));
          }

          return steps.run('resource', `${api}.snapshot`, '', async () => {
            require();
            return held().map((kept) => structuredClone(kept.value));
          });
        },
        watch: (...args: readonly unknown[]): LogStream<T> => {
          if (args.length > 0) {
            throw new TestError('INVALID_ARGUMENT', `${api}.watch() takes no arguments`);
          }

          require();
          return stream(kind, this.last);
        },
        subscribe: (listener: (entry: T) => void, options?: { readonly signal?: AbortSignal }): (() => void) => {
          require();
          if (typeof listener !== 'function') {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() takes the function to call with each entry`);
          }

          rejectUnknownOptions(`${api}.subscribe`, options, ['signal']);
          const signal: unknown = options?.signal;
          if (signal !== undefined && !isAbortSignal(signal)) {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() options.signal must be an AbortSignal`);
          }

          let active = true;
          let replaying = false;
          let had = after;
          const initial = held();
          const early: Kept<T>[] = [];
          const unsubscribe = (): void => {
            active = false;
            initial.length = 0;
            early.length = 0;
            kind.listeners.delete(call);
            signal?.removeEventListener('abort', unsubscribe);
            this.ended.signal.removeEventListener('abort', unsubscribe);
          };
          const call = (kept: Kept<T>): void => {
            if (!replaying) {
              early.push(kept);
              return;
            }

            if (!active || signal?.aborted === true || kept.index <= had || !inView(kept)) {
              return;
            }

            had = kept.index;
            try {
              const result: unknown = listener(structuredClone(kept.value));
              if (typeof result === 'object' && result !== null && 'then' in result) {
                Promise.resolve(result).catch(() => undefined);
              }
            } catch {
            }
          };

          if (signal?.aborted !== true && !this.ended.signal.aborted) {
            signal?.addEventListener('abort', unsubscribe, { once: true });
            this.ended.signal.addEventListener('abort', unsubscribe, { once: true });
            kind.listeners.add(call);
          }

          queueMicrotask(() => {
            replaying = true;
            const replay = [...initial, ...early];
            initial.length = 0;
            early.length = 0;
            this.deliver(replay.map((kept) => () => call(kept)));
          });
          return unsubscribe;
        },
      };
      logStreams.add(view);
      return view;
    };
    return { logs: stream(this.logs, 0), errors: stream(this.errors, 0) };
  }

  private keep<T>(kind: Kind<T>, buffer: Kept<T>[], kept: Kept<T>): void {
    buffer.push(kept);
    if (buffer.length > LOG_STREAM_LIMIT) {
      buffer.shift();
    }

    this.deliver(Array.from(kind.listeners, (call) => () => call(kept)));
  }

  private deliver(calls: readonly (() => void)[]): void {
    this.deliveries.push(...calls);
    if (this.delivering) {
      return;
    }

    this.delivering = true;
    try {
      for (let next = this.deliveries.shift(); next !== undefined; next = this.deliveries.shift()) {
        next();
      }
    } finally {
      this.delivering = false;
    }
  }
}

export function isLogStream(value: unknown): boolean {
  return typeof value === 'object' && value !== null && logStreams.has(value);
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'aborted' in value &&
    typeof value.aborted === 'boolean' &&
    'addEventListener' in value &&
    typeof value.addEventListener === 'function' &&
    'removeEventListener' in value &&
    typeof value.removeEventListener === 'function'
  );
}
