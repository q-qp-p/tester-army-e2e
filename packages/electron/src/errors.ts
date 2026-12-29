import { EngineError, isE2EError, translateCallFailure } from '@e2e-dev/core/engine';

export function stale(message: string, cause?: unknown): EngineError {
  return new EngineError('NODE_STALE', message, { retryable: true, ...(cause === undefined ? {} : { cause }) });
}

export function notActionable(message: string): EngineError {
  return new EngineError('NOT_ACTIONABLE', message, { retryable: false });
}

export function invalidState(message: string): EngineError {
  return new EngineError('INVALID_STATE', message, { retryable: false });
}

export function unsupported(message: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', message, { retryable: false });
}

export function lostFocus(): EngineError {
  return notActionable('the element did not keep keyboard focus (the app moved it), so the input would reach another element');
}

export const GONE = /No node found|Could not find node|Node is detached|No node with given id|Cannot find context with specified id|Execution context was destroyed|Inspected target navigated or closed|Cannot find object with id|Could not find object with given id|Node is not an element|does not belong to the document|frame was detached/i;
const TORN_DOWN = /Cannot find context with specified id|Execution context was destroyed|Inspected target navigated or closed|frame was detached/i;
const CLOSED = /session detached|connection closed|Target closed|No target with given id|Session with given id not found|No session with given id/i;

export function closedWindow(cause: unknown): boolean {
  return CLOSED.test(cause instanceof Error ? cause.message : String(cause));
}

export function tornDown(cause: unknown): boolean {
  return TORN_DOWN.test(cause instanceof Error ? cause.message : String(cause));
}

export function translate(cause: unknown, label: string, committed: boolean): Error {
  if (cause instanceof EngineError || isE2EError(cause)) return translateCallFailure(cause, label, committed);
  const message = cause instanceof Error ? cause.message : String(cause);
  if (CLOSED.test(message)) {
    if (committed) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the window closed while the input was sent`, { retryable: false, cause });
    return new EngineError('INVALID_STATE', `${label}: the window closed (${message.split('\n')[0]})`, { retryable: false, cause });
  }
  if (GONE.test(message)) {
    if (committed) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the node went away while the input was sent`, { retryable: false, cause });
    return stale(`${label}: the node is no longer in the window`, cause);
  }
  return translateCallFailure(cause, label, committed);
}
