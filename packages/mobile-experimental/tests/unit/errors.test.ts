import { describe, expect, it } from 'vitest';
import { EngineError, TestError } from '@e2e-dev/core/engine';
import { DriverCallError, staleOr, translateError } from '../../src/errors.ts';
import type { DriverErrorCode, DriverFailure } from '../../src/wire.ts';
import { Refusal, unreadable } from '../helpers/fake-driver.ts';
import { named, screenRootOf } from '../helpers/engine.ts';
import { harness, IOS_TARGET, openHandle, operation } from '../helpers/harness.ts';

const failed = (code: DriverErrorCode, message: string, rest: Partial<DriverFailure> = {}) => new DriverCallError({ code, message, delivered: false, retryable: false, ...rest });

describe('error translation', () => {
  it('passes classified errors through untouched', () => {
    const engine = new EngineError('NOT_ACTIONABLE', 'no', { retryable: false });
    expect(translateError(engine, 'perform')).toBe(engine);
    const runner = new TestError('POLICY_DENIED', 'no');
    expect(staleOr(runner, 'perform')).toBe(runner);
  });

  it.each<[DriverErrorCode, string]>([
    ['TIMEOUT', 'OPERATION_TIMEOUT'],
    ['CANCELLED', 'CANCELLED'],
    ['INVALID_CONFIG', 'INVALID_CONFIG'],
    ['INVALID_ARGUMENT', 'INVALID_ARGUMENT'],
    ['APP_NOT_OPEN', 'INVALID_STATE'],
    ['APP_CRASHED', 'INVALID_STATE'],
    ['APP_NOT_INSTALLED', 'TEST_SETUP_FAILED'],
    ['ELEMENT_NOT_FOUND', 'NOT_ACTIONABLE'],
    ['ELEMENT_NOT_ACTIONABLE', 'NOT_ACTIONABLE'],
    ['UNSUPPORTED_CAPABILITY', 'UNSUPPORTED_CAPABILITY'],
    ['DEVICE_BUSY', 'ENGINE_FAILURE'],
    ['ENGINE_FAILURE', 'ENGINE_FAILURE'],
  ])('maps %s to %s, and to ACTION_MAY_HAVE_COMMITTED once input was delivered', (code, expected) => {
    const cause = failed(code, 'the device said no');
    expect(translateError(cause, 'tap')).toMatchObject({ code: expected, retryable: false, cause });
    const delivered = failed(code, 'the device said no', { delivered: true, retryable: true });
    expect(translateError(delivered, 'tap')).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false, cause: delivered });
  });

  it('gives the driver\'s text and hint, and names the session of an engine failure alone', () => {
    const where = 'session e2e-0 on iPhone 17';
    expect(translateError(failed('ENGINE_FAILURE', 'the runner stopped', { hint: ' Run doctor ' }), 'tap', where).message).toBe('tap failed (session e2e-0 on iPhone 17): the runner stopped. Hint: Run doctor');
    expect(translateError(failed('TIMEOUT', 'no answer in 5 s'), 'tap', where).message).toBe('tap failed: no answer in 5 s');
    expect(translateError(new Error('socket hang up'), 'snapshot')).toMatchObject({ code: 'ENGINE_FAILURE', message: 'snapshot failed: socket hang up' });
  });

  it('asks for the locator again only when the element was gone before anything was sent', () => {
    const gone = failed('ELEMENT_NOT_FOUND', 'no Cell "About" is where it was');
    expect(staleOr(gone, 'perform tap')).toMatchObject({ code: 'NODE_STALE', retryable: true, message: 'perform tap: no Cell "About" is where it was', cause: gone });
    expect(staleOr(failed('ELEMENT_NOT_FOUND', 'gone', { delivered: true }), 'perform tap')).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
    expect(staleOr(failed('ELEMENT_NOT_ACTIONABLE', 'disabled'), 'perform tap')).toMatchObject({ code: 'NOT_ACTIONABLE', retryable: false });
  });

  it('turns an AbortError into CANCELLED', () => {
    expect(translateError(new DOMException('aborted', 'AbortError'), 'snapshot')).toMatchObject({ code: 'CANCELLED' });
  });
});

describe('driver failures through the engine', () => {
  const where = `(session e2e-run_1-${IOS_TARGET}-0 on iPhone 17)`;

  it('names the session and device when a node action or the screen scroll fails, and sends neither again', async () => {
    const h = harness({ device: 'iPhone 17' });
    await openHandle(h);
    const screen = await screenRootOf(h);
    const about = named(screen, 'About');
    const refuse = () => {
      throw new Refusal('ENGINE_FAILURE', 'the runner is busy');
    };
    h.fake.respond('tap', refuse);
    h.fake.respond('swipe', refuse);
    await expect(h.handle.perform!(about.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: `perform tap failed ${where}: the runner is busy`,
    });
    await expect(h.handle.perform!(screen.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation())).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining(`${where}: the runner is busy`),
    });
    expect(h.fake.of('tap')).toHaveLength(1);
    expect(h.fake.of('swipe')).toHaveLength(1);
  });

  it('reads a failed observation once', async () => {
    const h = harness();
    await openHandle(h);
    for (const refusal of [unreadable(), new Refusal('ENGINE_FAILURE', 'the runner is busy')]) {
      h.fake.respond('snapshot', () => {
        throw refusal;
      });
      const before = h.fake.calls.length;
      await expect(h.handle.observe!({}, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: `snapshot failed ${where}: ${refusal.message}` });
      expect(h.fake.methods(before)).toEqual(['snapshot']);
    }
  });
});
