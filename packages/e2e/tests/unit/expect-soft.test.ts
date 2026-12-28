import { describe, expect as vexpect, it } from 'vitest';
import { z } from 'zod';
import { publishAttempt } from '../../src/expect/attempt.ts';
import { expect as e2eExpect } from '../../src/expect/index.ts';
import { SoftFailures, soften } from '../../src/expect/soft.ts';
import { DEFAULT_PASS_OPTIONS } from '@e2e-dev/core/lib/config/validate';
import { serializeError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';

function attempt(): { soft: SoftFailures; end: () => void } {
  const end = new AbortController();
  const soft = new SoftFailures();
  publishAttempt(
    {
      attemptId: 'attempt',
      testKind: 'test',
      assertionTimeout: 5000,
      budget: new AttemptBudget(new AbortController().signal, new Deadline(10_000)),
      soft,
      toPass: DEFAULT_PASS_OPTIONS, pollIntervals: DEFAULT_PASS_OPTIONS.intervals, recordSecondaryError: () => undefined,
    },
    end.signal,
  );
  return { soft, end: () => end.abort() };
}

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('expect.soft', () => {
  it('throws like expect outside an attempt', () => {
    const error = thrownBy(() => e2eExpect.soft(1).toBe(2));
    vexpect(error).toBeInstanceOf(TestError);
    vexpect((error as TestError).message).toBe('expected 1 to be 2');
    e2eExpect.soft(1).toBe(1);
  });

  it('keeps failures on the attempt, lets the caller continue, and fails once with every message in order', () => {
    const live = attempt();
    try {
      e2eExpect.soft(1).toBe(2);
      e2eExpect.soft('a', 'the label').not.toBe('a');
      e2eExpect.soft(3).toBe(3);
      e2eExpect.soft({ a: 1 }).toMatchObject({ b: 2 });
      const error = live.soft.close(String);
      vexpect(error).toBeInstanceOf(TestError);
      vexpect(error?.code).toBe('ASSERTION_FAILED');
      vexpect(error?.message.split('\n')).toEqual([
        '3 soft assertions failed',
        '1. expected 1 to be 2',
        '2. the label: expected "a" not to be "a"',
        '3. expected {"a":1} to match object {"b":2}',
      ]);
    } finally {
      live.end();
    }
  });

  it('closes with nothing when every soft matcher passed, and a lone failure reads in the singular', () => {
    const live = attempt();
    try {
      e2eExpect.soft(1).toBe(1);
      vexpect(live.soft.close(String)).toBeUndefined();
    } finally {
      live.end();
    }
    const again = attempt();
    try {
      e2eExpect.soft(1).toBe(2);
      vexpect(again.soft.close(String)?.message).toMatch(/^1 soft assertion failed\n1\. expected 1 to be 2$/);
    } finally {
      again.end();
    }
  });

  it('indents a multi-line failure under its number', () => {
    const live = attempt();
    try {
      live.soft.keep(new TestError('ASSERTION_FAILED', 'expect.toHaveText failed\nlocator: getByRole(\'status\')'));
      vexpect(live.soft.close(String)?.message).toBe(
        "1 soft assertion failed\n1. expect.toHaveText failed\n   locator: getByRole('status')",
      );
    } finally {
      live.end();
    }
  });

  it('redacts each message before indenting it, so a secret that spans lines is still matched whole', () => {
    const key = '-----BEGIN KEY-----\nMIIBOgIBAAJBAKj34GkxFhD9\n-----END KEY-----';
    const ledger = new SecretLedger([['deployKey', key]]);
    const live = attempt();
    try {
      live.soft.keep(new TestError('ASSERTION_FAILED', `expected "${key}" to be "x"`));
      const error = live.soft.close(ledger.redact);
      vexpect(error?.message).toBe('1 soft assertion failed\n1. expected "<secret:deployKey>" to be "x"');
      vexpect(error?.stack).toContain('expect-soft.test.ts');
      const serialized = JSON.stringify(serializeError(error!, { projectRoot: process.cwd(), redact: ledger.redact }));
      for (const line of key.split('\n')) vexpect(serialized).not.toContain(line);
    } finally {
      live.end();
    }
  });

  it('carries none of the first failure\'s message into the stack, even a line of it that reads like a frame', () => {
    const key = 'header\n  at token=sk_live_0123456789\nfooter';
    const ledger = new SecretLedger([['token', key]]);
    const live = attempt();
    try {
      live.soft.keep(new TestError('ASSERTION_FAILED', `expected "${key}" to be "x"`));
      const stack = live.soft.close(ledger.redact)?.stack ?? '';
      vexpect(stack.split('\n').slice(0, 3)).toEqual(['TestError: 1 soft assertion failed', '1. expected "<secret:token>" to be "x"', vexpect.stringMatching(/^\s+at .*expect-soft\.test\.ts/)]);
      vexpect(stack).not.toContain('sk_live_0123456789');
    } finally {
      live.end();
    }
  });

  it('carries no line of the first failure\'s message into the stack when that failure kept no frames', () => {
    const live = attempt();
    const limit = Error.stackTraceLimit;
    try {
      Error.stackTraceLimit = 0;
      const failure = new TestError('ASSERTION_FAILED', 'msg line 1\n    at fakeFrame (x.ts:1:1)\nmsg line 3');
      Error.stackTraceLimit = limit;
      live.soft.keep(failure);
      const stack = live.soft.close(String)?.stack ?? '';
      vexpect(stack).toContain('1. msg line 1');
      vexpect(stack.split('\n').filter((line) => line.includes('fakeFrame'))).toHaveLength(1);
    } finally {
      Error.stackTraceLimit = limit;
      live.end();
    }
  });

  it('unwinds through the first failure, so the error points at the first expect.soft line', () => {
    const live = attempt();
    try {
      e2eExpect.soft(1).toBe(2);
      e2eExpect.soft(2).toBe(3);
      const error = live.soft.close(String);
      vexpect(error?.stack?.startsWith(`TestError: ${error.message}\n`)).toBe(true);
      vexpect(error?.stack).toContain('expect-soft.test.ts');
    } finally {
      live.end();
    }
  });

  it('throws once the collection is closed, as an afterEach hook finds it', () => {
    const live = attempt();
    try {
      live.soft.close(String);
      const error = thrownBy(() => e2eExpect.soft(1).toBe(2));
      vexpect((error as TestError).message).toBe('expected 1 to be 2');
    } finally {
      live.end();
    }
  });

  it('hands each failure out once, so a second close after a timed-out body returns nothing', () => {
    const live = attempt();
    try {
      e2eExpect.soft(1).toBe(2);
      vexpect(live.soft.close(String)?.message).toContain('expected 1 to be 2');
      vexpect(live.soft.close(String)).toBeUndefined();
    } finally {
      live.end();
    }
  });

  it('keeps a usage failure too, since the matcher could not pass', () => {
    const live = attempt();
    try {
      e2eExpect.soft(42 as unknown as string).toContain('x');
      vexpect(live.soft.close(String)?.message).toContain('toContain requires a string or collection');
    } finally {
      live.end();
    }
  });

  it('does not collect a late asynchronous failure on the next attempt', async () => {
    const first = attempt();
    let reject!: (cause: unknown) => void;
    const matcher = soften({
      toBeVisible: () => new Promise<void>((_resolve, fail) => { reject = fail; }),
    });
    const pending = matcher.toBeVisible();
    first.soft.close(String);
    first.end();
    const second = attempt();
    try {
      const rejected = vexpect(pending).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
      reject(new TestError('ASSERTION_FAILED', 'late first attempt failure'));
      await rejected;
      vexpect(second.soft.close(String)).toBeUndefined();
    } finally {
      second.end();
    }
  });

  it('soften keeps an async assertion failure and an ambiguous locator, softens .not, and lets other errors through', async () => {
    const live = attempt();
    try {
      const calls: string[] = [];
      const fake = {
        get not() {
          calls.push('not');
          return fake;
        },
        async toBeVisible(): Promise<void> {
          calls.push('toBeVisible');
          throw new TestError('ASSERTION_FAILED', 'expect.toBeVisible failed');
        },
        async toHaveCount(n: number): Promise<number> {
          calls.push(`toHaveCount ${n}`);
          return n;
        },
        async toHaveText(): Promise<void> {
          calls.push('toHaveText');
          throw new TestError('LOCATOR_AMBIGUOUS', 'locator matched 2 nodes, expected exactly one: getByText(/saved/i)');
        },
        boom(): void {
          throw new Error('not an assertion');
        },
        label: 'plain',
      };
      const soft = soften(fake);
      await soft.not.toBeVisible();
      vexpect(await soft.toHaveCount(3)).toBe(3);
      await soft.toHaveText();
      vexpect(soft.label).toBe('plain');
      vexpect(thrownBy(() => soft.boom())).toMatchObject({ message: 'not an assertion' });
      vexpect(calls).toEqual(['not', 'toBeVisible', 'toHaveCount 3', 'toHaveText']);
      vexpect(live.soft.close(String)?.message).toBe(
        '2 soft assertions failed\n1. expect.toBeVisible failed\n2. locator matched 2 nodes, expected exactly one: getByText(/saved/i)',
      );
    } finally {
      live.end();
    }
  });
});

describe('expect.soft toMatchSchema', () => {
  it('returns the output on a pass and undefined after a kept failure', () => {
    const live = attempt();
    try {
      vexpect(e2eExpect.soft<unknown>(1).toMatchSchema(z.number())).toBe(1);
      vexpect(e2eExpect.soft<unknown>('1').toMatchSchema(z.number())).toBeUndefined();
      vexpect(live.soft.close(String)?.message).toMatch(/^1 soft assertion failed\n1\. expected "1" to match the schema:/);
    } finally {
      live.end();
    }
  });
});
