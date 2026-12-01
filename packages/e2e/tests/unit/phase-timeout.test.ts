/**
 * A step that fails as the deadline of the race it runs under arrives: the
 * race times out and the step is recorded as cut, whichever timer fired
 * first. On a clock that stands still, so a deadline 1 ms away stays within a
 * timer's reach and the race's own timer never fires.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestError, TestTimeoutError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget, AttemptTimeout } from '@e2e-dev/core/lib/run/budget';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';

/** A step whose engine call timed out, raced against a timeout of `timeoutMs`. */
function failingStep(timeoutMs: number, prepare?: (timeout: AttemptTimeout) => void) {
  const steps = new StepRecorder('a');
  const timeout = new AttemptTimeout(new AttemptBudget(new AbortController().signal, new Deadline(timeoutMs)), timeoutMs, steps);
  prepare?.(timeout);
  const onTimeout = vi.fn(() => new TestTimeoutError('test timed out'));
  const race = timeout.race(
    steps.run('locator', 'locator.waitFor', 'button', async () => {
      throw new TestError('ACTION_FAILED', 'operation timed out');
    }),
    onTimeout,
  );
  return { race, onTimeout, steps, record: () => steps.all()[0]! };
}

describe('a step that fails as its race times out', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('times the race out and is recorded as cut, over what it failed with', async () => {
    const { race, onTimeout, record } = failingStep(1);
    await expect(race).rejects.toMatchObject({ code: 'TEST_TIMEOUT' });
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(record()).toMatchObject({ status: 'cancelled', error: { code: 'CANCELLED' } });
  });

  it('keeps its failure with time left', async () => {
    const { race, onTimeout, record } = failingStep(60_000);
    await expect(race).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(onTimeout).not.toHaveBeenCalled();
    expect(record()).toMatchObject({ status: 'failed', error: { code: 'ACTION_FAILED' } });
  });

  it('keeps its failure while the clock is stopped', async () => {
    const { race, record } = failingStep(1, (timeout) => timeout.stop());
    await expect(race).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(record()).toMatchObject({ status: 'failed', error: { code: 'ACTION_FAILED' } });
  });

  it('keeps a failure the work caught, and one that lands after the work settled the race', async () => {
    const steps = new StepRecorder('a');
    const timeout = new AttemptTimeout(new AttemptBudget(new AbortController().signal, new Deadline(60_000)), 60_000, steps);
    const onTimeout = vi.fn(() => new TestTimeoutError('test timed out'));
    const failing = (label: string): Promise<void> =>
      steps.run('locator', 'locator.tap', label, async () => {
        throw new TestError('ACTION_FAILED', 'operation timed out');
      });
    const race = timeout.race(failing('caught').catch(() => 'went on'), onTimeout);
    await expect(race).resolves.toBe('went on');
    // The deadline arrives with the race settled by its work, before anything awaiting the race has ended it.
    const settledFirst = new AttemptTimeout(new AttemptBudget(new AbortController().signal, new Deadline(1)), 1, steps);
    const late = settledFirst.race(Promise.resolve('done'), onTimeout);
    await Promise.resolve();
    await expect(failing('late')).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await expect(late).resolves.toBe('done');
    expect(onTimeout).not.toHaveBeenCalled();
    expect(steps.all().map((step) => step.status)).toEqual(['failed', 'failed']);
  });

  it('keeps its failure once the race is over', async () => {
    const { race, onTimeout, steps } = failingStep(60_000);
    await expect(race).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    vi.setSystemTime(Date.now() + 60_000);
    await expect(
      steps.run('locator', 'locator.tap', 'late', async () => {
        throw new TestError('ACTION_FAILED', 'operation timed out');
      }),
    ).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(onTimeout).not.toHaveBeenCalled();
  });
});
