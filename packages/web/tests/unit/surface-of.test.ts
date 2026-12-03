/**
 * `surfaceOf` hands agent-side code the live page and context behind a
 * `web()` handle, and nothing for any other engine. Without an
 * attempt there is nothing live, so both accessors refuse with INVALID_STATE.
 */

import { describe, expect, it } from 'vitest';
import { EngineError, defineEngine } from '@e2e-dev/core/engine';
import { web, surfaceOf } from '../../src/index.ts';

it('declares support for blur, multiTap, and scrollTo on web', () => {
  expect(web().actions).toContain('blur');
  expect(web().actions).toContain('multiTap');
  expect(web().actions).toContain('scrollTo');
});

describe('surfaceOf', () => {
  it('returns a live surface for a playwright handle and undefined for a foreign one', () => {
    const handle = web();
    expect(surfaceOf(handle)).toBeDefined();
    const other = defineEngine({ name: 'other', version: '1', spiVersion: 1, platform: 'other' });
    expect(surfaceOf(other)).toBeUndefined();
  });

  it('refuses the page and the context before an attempt is running', () => {
    const live = surfaceOf(web());
    expect(live).toBeDefined();
    for (const read of [() => live?.context(), () => live?.page()]) {
      try {
        read();
        throw new Error('expected INVALID_STATE');
      } catch (error) {
        expect(error).toBeInstanceOf(EngineError);
        expect((error as EngineError).code).toBe('INVALID_STATE');
        // The handle of a second web() is the usual cause inside a test, so the message names it.
        expect((error as EngineError).message).toContain('use the handle the target runs on');
      }
    }
  });
});
