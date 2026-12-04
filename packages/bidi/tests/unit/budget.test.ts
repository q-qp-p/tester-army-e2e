import { EngineError, sleep, type OperationContext } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import { Budget } from '../../src/budget.ts';

function operation(timeoutMs: number): OperationContext {
  return { signal: new AbortController().signal, timeoutMs, runId: 'run', attemptId: 'attempt' } as OperationContext;
}

async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  const error = await work.then(() => undefined, (cause: unknown) => cause);
  return error instanceof EngineError ? error.code : undefined;
}

describe('Budget', () => {
  it('sends nothing after its timeout fired, even while the clock still reads before the deadline', async () => {
    const start = Date.now();
    // Timers run on a monotonic clock and the deadline on the wall clock, which can lag the timer by a millisecond.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const budget = new Budget(operation(20), 'type');
      expect(await codeOf(budget.run(() => sleep(200)))).toBe('OPERATION_TIMEOUT');
      let sent = false;
      expect(() => budget.send(async () => { sent = true; })).toThrow(/timed out after 20ms/);
      expect(sent).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });
});
