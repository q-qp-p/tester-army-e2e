import { describe, expect, it } from 'vitest';
import { ConfigurationError, EngineError, TestError } from '@e2e-dev/core/engine';
import { ProtocolError } from '@e2e-dev/dom/cdp';
import { classifyCdpActionError, PageScriptError, pageCrashed, translateCdpError, translateReadError } from '../../src/chromium/errors.ts';

const protocol = (message: string) => new ProtocolError('Runtime.callFunctionOn', message, -32000);

describe('translateCdpError', () => {
  it('passes classified errors through untouched, from this module copy or another', () => {
    for (const original of [
      new EngineError('NODE_STALE', 'gone', { retryable: true }),
      new EngineError('ENGINE_FAILURE', 'Execution context was destroyed', { retryable: false }),
      new ConfigurationError('POLICY_DENIED', 'origin not allowed'),
      new TestError('INVALID_ARGUMENT', 'not JSON'),
      Object.assign(new Error('stale'), { name: 'EngineError', code: 'NODE_STALE', retryable: true }),
    ]) {
      expect(translateCdpError(original, 'observe')).toBe(original);
    }
  });

  it.each([
    'Execution context was destroyed.',
    'Cannot find context with specified id',
    'Inspected target navigated or closed',
    'No node with given id found',
    'Node is detached from document',
  ])('reports "%s" as a retryable stale node, and as a possible commit once input went out', (text) => {
    expect(translateCdpError(protocol(text), 'read')).toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringContaining('read:') });
    expect(translateCdpError(protocol(text), 'tap', true)).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
  });

  it.each(['session detached', 'Target closed', 'Session with given id not found.'])('reports "%s" as a closed tab, never as a stale node to retry', (text) => {
    expect(translateCdpError(protocol(text), 'read')).toMatchObject({ code: 'INVALID_STATE', retryable: false });
    expect(translateCdpError(protocol(text), 'tap', true)).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
  });

  it('reports a crash as a possible commit only when the input was already sent', () => {
    expect(translateCdpError(pageCrashed(true), 'tap', true)).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    expect(translateCdpError(pageCrashed(false), 'tap', true)).toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('keeps any other protocol failure a non-retryable ENGINE_FAILURE', () => {
    expect(translateCdpError(protocol('Internal error'), 'observe')).toMatchObject({ code: 'ENGINE_FAILURE', retryable: false });
  });
});

describe('translateReadError', () => {
  it('blames the page for an exception its replaced built-ins caused, and the browser for the rest', () => {
    expect(translateReadError(new PageScriptError('TypeError: Map is not a constructor'), 'locate')).toMatchObject({
      code: 'EVALUATE_FAILED', category: 'test', message: expect.stringContaining('Map is not a constructor'),
    });
    expect(translateReadError(protocol('Internal error'), 'locate')).toMatchObject({ code: 'ENGINE_FAILURE' });
  });
});

describe('classifyCdpActionError', () => {
  it('removes a sensitive value from the failure and its cause, in its plain and its JSON form', () => {
    const value = 'pa"ss\\word';
    const fill = { kind: 'fill', value, sensitive: true } as const;
    for (const cause of [new Error(`cannot insert ${value} as ${JSON.stringify(value)}`), new TestError('ACTION_FAILED', `rejected ${value}`)]) {
      const failure = classifyCdpActionError(cause, fill, false);
      expect(failure.message).toContain('[redacted]');
      expect(failure.message).not.toContain('word');
      expect(failure.cause).toBeUndefined();
    }
  });
});
