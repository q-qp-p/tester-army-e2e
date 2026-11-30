import { describe, expect, it } from 'vitest';
import { DialogRouter } from '../../src/dialogs.ts';

describe('DialogRouter', () => {
  it('keeps a handler that outlives its attempt from failing the next one', async () => {
    const router = new DialogRouter();
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    router.add(async () => {
      await blocked;
      throw new Error('failed in the earlier attempt');
    });
    router.dispatch({ type: 'confirm', message: 'Delete?', answer: () => Promise.resolve() });
    const earlier = router.settled();
    // The attempt ended while its handler still ran.
    router.reset();
    await router.settled();
    release();
    await earlier;
    expect(router.take()).toBeUndefined();
  });
});
