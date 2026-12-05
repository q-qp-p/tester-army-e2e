/** The engine errors this surface raises, and the translation of a protocol failure into them. */

import { ConfigurationError, EngineError, InfrastructureError, TestError } from '@e2e-dev/core/engine';
import { BidiClosedError, BidiError } from './protocol/connection.ts';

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

/**
 * The texts of failures that mean the node, or the document it was in, is
 * gone, read only where no protocol code says it: an `unknown error` and a
 * failure of the engine's own page call. The engine's own "detached" texts;
 * what Chrome's DevTools protocol answers for a call a navigation overtook,
 * which the chromium-bidi mapper passes on as an `unknown error` with the
 * DevTools message; Firefox's actor teardown; and Firefox's script module
 * failing to read the result of a call whose document was just replaced
 * ("right-hand side of 'in' should be an object, got null").
 */
const GONE = /Node is detached|no longer in the document|Execution context was destroyed|Cannot find context with specified id|Inspected target navigated|Actor '.*' destroyed|was destroyed before|navigated away|DiscardedBrowsingContext|no such node|stale element|detached while handling|right-hand side of 'in' should be an object, got null/i;
/** The texts of failures that mean the tab closed, read where `GONE` is: a closed connection's or a protocol code's text in a failure that wraps it, and the DevTools texts the mapper passes on. */
const CLOSED = /browser connection closed|no such frame|Browsing context .* not found|Target closed|No target with given id|Session with given id not found/i;

/**
 * Firefox's texts for a document whose actor a navigation tore down while
 * the tab stays open. Firefox answers such a call with `no such frame`, the
 * code it also gives for a closed tab, so for that code this text decides.
 */
const DISCARDED = /DiscardedBrowsingContext|Actor '.*' destroyed/;

/** What a failure says about where it happened. */
type FailureKind = 'gone' | 'closed' | 'other';

/**
 * What a failure means: by its protocol code where it has one, else by its
 * text. An `unknown error` says nothing in its code, so its text decides.
 */
function kindOf(cause: unknown): FailureKind {
  if (cause instanceof BidiClosedError) return 'closed';
  if (cause instanceof EngineError) return cause.code === 'NODE_STALE' ? 'gone' : 'other';
  if (cause instanceof BidiError && cause.error !== 'unknown error') {
    if (cause.error === 'no such node' || cause.error === 'no such handle' || cause.error === 'stale element reference') return 'gone';
    if (cause.error === 'no such frame') return DISCARDED.test(cause.message) ? 'gone' : 'closed';
    return 'other';
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  if (GONE.test(message)) return 'gone';
  return CLOSED.test(message) ? 'closed' : 'other';
}

/** Whether a failure means the tab, or the whole browser, closed. */
export function closedTab(cause: unknown): boolean {
  return kindOf(cause) === 'closed';
}

/** Whether a failure says the node, or its document, is no longer there. */
export function isGone(cause: unknown): boolean {
  return kindOf(cause) === 'gone';
}

/**
 * Whether a call into a frame failed because the frame navigated or went
 * away: the browser's `no such frame`, or a call a navigation overtook. A
 * session or connection failure is not one, even when its message names a
 * target.
 */
export function frameGone(cause: unknown): boolean {
  return (cause instanceof BidiError && cause.error === 'no such frame') || isGone(cause);
}

/**
 * Translates a failure into the engine error taxonomy. `committed` says
 * input may already have reached the app: then a timeout or a vanished node
 * is `ACTION_MAY_HAVE_COMMITTED`, never something the harness retries.
 */
export function translate(cause: unknown, label: string, committed: boolean): Error {
  if (cause instanceof ConfigurationError || cause instanceof TestError || cause instanceof InfrastructureError) return cause;
  if (cause instanceof EngineError) {
    if (committed && (cause.code === 'OPERATION_TIMEOUT' || cause.code === 'CANCELLED' || cause.retryable)) {
      return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: ${cause.message}; its input may have reached the app`, { retryable: false, cause });
    }
    return cause;
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  const kind = kindOf(cause);
  if (kind === 'gone') {
    if (committed) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the page changed while the input was sent`, { retryable: false, cause });
    return stale(`${label}: the node is no longer in the page`, cause);
  }
  if (kind === 'closed') {
    if (committed) return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label}: the tab closed while the input was sent`, { retryable: false, cause });
    return new EngineError('INVALID_STATE', `${label}: the tab closed (${message.split('\n')[0]})`, { retryable: false, cause });
  }
  return new EngineError(committed ? 'ACTION_MAY_HAVE_COMMITTED' : 'ENGINE_FAILURE', `${label} failed: ${message.split('\n')[0]}`, { retryable: false, cause });
}
