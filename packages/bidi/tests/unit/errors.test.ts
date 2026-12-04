import { EngineError } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { translate } from '../../src/errors.ts';
import { BidiError } from '../../src/protocol/connection.ts';

describe('translate', () => {
  it("reads Firefox's failure on a call whose document was replaced as a stale node", () => {
    const cause = new BidiError('script.callFunction', 'unknown error', "TypeError: right-hand side of 'in' should be an object, got null");
    const error = translate(cause, 'locate', false);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe('NODE_STALE');
    expect((error as EngineError).retryable).toBe(true);
  });

  it('says input may have reached the app when the document went while it was sent', () => {
    const cause = new BidiError('script.callFunction', 'unknown error', "TypeError: right-hand side of 'in' should be an object, got null");
    expect((translate(cause, 'tap', true) as EngineError).code).toBe('ACTION_MAY_HAVE_COMMITTED');
  });

  it('keeps any other unknown error an engine failure', () => {
    const cause = new BidiError('script.callFunction', 'unknown error', 'TypeError: x is not a function');
    expect((translate(cause, 'locate', false) as EngineError).code).toBe('ENGINE_FAILURE');
  });

  it('reads a protocol code before any text', () => {
    expect((translate(new BidiError('script.callFunction', 'no such node', ''), 'locate', false) as EngineError).code).toBe('NODE_STALE');
    expect((translate(new BidiError('browsingContext.activate', 'no such frame', ''), 'switch tab', false) as EngineError).code).toBe('INVALID_STATE');
    // Firefox gives a closed tab's code to a document a navigation replaced: that text makes it a stale node.
    const discarded = "DiscardedBrowsingContextError: Actor 'MessageHandlerFrame' destroyed before query 'MessageHandlerFrameParent:sendCommand' was resolved";
    expect((translate(new BidiError('script.callFunction', 'no such frame', discarded), 'tap', false) as EngineError).code).toBe('NODE_STALE');
    expect((translate(new BidiError('browsingContext.activate', 'no such frame', 'Browsing Context with id 12 not found'), 'switch tab', false) as EngineError).code).toBe('INVALID_STATE');
    // Another code is an engine failure whatever its text names.
    expect((translate(new BidiError('script.callFunction', 'invalid argument', 'Execution context was destroyed'), 'locate', false) as EngineError).code).toBe('ENGINE_FAILURE');
  });

  it('reads the DevTools text the chromium-bidi mapper passes on in an unknown error', () => {
    const cause = new BidiError('script.callFunction', 'unknown error', 'Execution context was destroyed.');
    expect((translate(cause, 'locate', false) as EngineError).code).toBe('NODE_STALE');
  });

  it('keeps an abort that names no gone document an engine failure, not a stale node', () => {
    const cause = new BidiError('script.callFunction', 'unknown error', 'AbortError: The operation was aborted.');
    expect((translate(cause, 'locate', false) as EngineError).code).toBe('ENGINE_FAILURE');
  });

  it("still reads Firefox's actor teardown as a gone document", () => {
    const cause = new BidiError('script.callFunction', 'unknown error', "AbortError: Actor 'MessageHandlerFrame' destroyed before query 'MessageHandlerFrameParent:sendCommand' was resolved");
    expect((translate(cause, 'locate', false) as EngineError).code).toBe('NODE_STALE');
  });
});
