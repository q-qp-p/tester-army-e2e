import { ConfigurationError, EngineError, InfrastructureError, raceAbort, TestError } from '@e2e-dev/core/engine';
import type { DriverFailure, Envelope } from './wire.ts';

export function cancelled(text: string): EngineError {
  return new EngineError('CANCELLED', text, { retryable: false });
}

export class DriverCallError extends Error {
  constructor(readonly failure: DriverFailure) {
    super(failure.message);
    this.name = 'DriverCallError';
  }
}

export function answered<T>(envelope: Envelope<T>): T {
  if (envelope.ok) return envelope.value;
  throw new DriverCallError(envelope.error);
}

export function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function driverFailure(error: unknown): DriverFailure | undefined {
  if (error instanceof DriverCallError) return error.failure;
  return error instanceof Error && error.cause instanceof DriverCallError ? error.cause.failure : undefined;
}

function isClassified(cause: unknown): cause is Error {
  if (cause instanceof EngineError || cause instanceof TestError) return true;
  if (cause instanceof ConfigurationError || cause instanceof InfrastructureError) return true;
  return cause instanceof Error && cause.name === 'EngineError';
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function failureText({ message: text, hint }: DriverFailure): string {
  return hint === undefined || hint.trim() === '' ? text : `${sentence(text)} Hint: ${hint.trim()}`;
}

function described(operation: string, where: string | undefined, failure: DriverFailure): string {
  const place = where === undefined || failure.code !== 'ENGINE_FAILURE' ? '' : ` (${where})`;
  return `${operation} failed${place}: ${failureText(failure)}`;
}

export function translateError(cause: unknown, operation: string, where?: string): Error {
  if (isClassified(cause)) return cause;
  if (cause instanceof Error && cause.name === 'AbortError') return cancelled(`${operation} cancelled`);
  const options = { retryable: false, cause };
  const failure = driverFailure(cause);
  if (failure === undefined) return new EngineError('ENGINE_FAILURE', `${operation} failed: ${message(cause)}`, options);
  const text = described(operation, where, failure);
  if (failure.delivered) return new EngineError('ACTION_MAY_HAVE_COMMITTED', text, options);
  switch (failure.code) {
    case 'TIMEOUT':
      return new EngineError('OPERATION_TIMEOUT', text, options);
    case 'CANCELLED':
      return new EngineError('CANCELLED', text, options);
    case 'INVALID_CONFIG':
      return new ConfigurationError('INVALID_CONFIG', text, { cause });
    case 'INVALID_ARGUMENT':
      return new TestError('INVALID_ARGUMENT', text, options);
    case 'APP_NOT_OPEN':
    case 'APP_CRASHED':
      return new EngineError('INVALID_STATE', text, options);
    case 'APP_NOT_INSTALLED':
      return new ConfigurationError('TEST_SETUP_FAILED', text, { cause });
    case 'ELEMENT_NOT_FOUND':
    case 'ELEMENT_NOT_ACTIONABLE':
      return new EngineError('NOT_ACTIONABLE', text, options);
    case 'UNSUPPORTED_CAPABILITY':
      return new EngineError('UNSUPPORTED_CAPABILITY', text, options);
    case 'DEVICE_BUSY':
    case 'ENGINE_FAILURE':
      return new EngineError('ENGINE_FAILURE', text, options);
  }
}

export function staleOr(cause: unknown, operation: string, where?: string): Error {
  if (isClassified(cause)) return cause;
  const failure = driverFailure(cause);
  if (failure?.code === 'ELEMENT_NOT_FOUND' && !failure.delivered) {
    return new EngineError('NODE_STALE', `${operation}: ${failure.message}`, { retryable: true, cause });
  }
  return translateError(cause, operation, where);
}

export function isHeldElsewhere(error: unknown): boolean {
  return driverFailure(error)?.code === 'DEVICE_BUSY';
}

export function isUnreadableScreen(error: unknown): boolean {
  const failure = driverFailure(error);
  return failure !== undefined && !failure.delivered && failure.retryable;
}

export function isAppCrashed(error: unknown): boolean {
  return driverFailure(error)?.code === 'APP_CRASHED';
}

export function isAppNotOpen(error: unknown): boolean {
  return driverFailure(error)?.code === 'APP_NOT_OPEN';
}

class CoveredError extends EngineError {}

export function covered(text: string): EngineError {
  return new CoveredError('NOT_ACTIONABLE', text, { retryable: false });
}

export function isCoveredRefusal(cause: unknown): boolean {
  return cause instanceof CoveredError;
}

export function afterCover(failure: Error, cover: Error): Error {
  if (!(failure instanceof EngineError)) return failure;
  return new EngineError(failure.code, `${sentence(failure.message)} Earlier tries were refused: ${cover.message}`, { retryable: failure.retryable, cause: failure });
}

export function isAppNotInstalled(error: unknown): error is Error {
  return driverFailure(error)?.code === 'APP_NOT_INSTALLED';
}

export function appNotInstalled(error: unknown, app: string, where: string | undefined, operation = 'open'): unknown {
  if (!isAppNotInstalled(error)) return error;
  const location = where === undefined ? '' : ` (${where})`;
  return new ConfigurationError(
    'TEST_SETUP_FAILED',
    `${operation} ${app} failed: ${app} is not installed on the device${location}. Check the bundle id or package name. Install the build with app.install(path), or set the engine's app.appPath and call app.install().`,
    { cause: error instanceof DriverCallError ? error : error.cause },
  );
}

export async function runCommand<T>(label: string, work: () => Promise<T>, signal: AbortSignal, where?: string): Promise<T> {
  try {
    return await raceAbort(work, signal, label);
  } catch (cause) {
    throw translateError(cause, label, where);
  }
}
