import { AsyncLocalStorage } from 'node:async_hooks';
import { InfrastructureError, type TestError } from '@e2e-dev/core/lib/internal/errors';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import type { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import type { PassOptions } from '@e2e-dev/core/lib/types';
import type { TimeoutChange, TimeoutUpdate } from '../internal/test-timeout.ts';
import type { SoftFailures } from './soft.ts';

export interface PublishedAttempt {
  readonly attemptId: string;
  readonly testKind: 'test' | 'setup';
  readonly assertionTimeout: number;
  readonly toPass: Readonly<Required<PassOptions>>;
  readonly pollIntervals: readonly number[];
  readonly recordSecondaryError: (error: TestError) => void;
  readonly budget: AttemptBudget;
  readonly soft: SoftFailures;
  readonly expectFailure?: (reason: string) => void;
  readonly setTimeout?: (update: TimeoutUpdate) => TimeoutChange;
  readonly step?: <T>(title: string, body: () => T | Promise<T>) => Promise<T>;
}

const slot = realmSlot<PublishedAttempt>('e2e.attempt.v1');

const outsideSlot = realmSlot<AsyncLocalStorage<boolean>>('e2e.attempt-outside.v1');

function outside(): AsyncLocalStorage<boolean> {
  const shared = outsideSlot.get(globalThis);
  if (shared !== undefined) return shared;
  const local = new AsyncLocalStorage<boolean>();
  outsideSlot.set(globalThis, local);
  return local;
}

export function outsideAttempt<T>(run: () => T): T {
  return outside().run(true, run);
}

export function insideAttempt<T>(run: () => T): T {
  return isOutsideAttempt() ? outside().run(false, run) : run();
}

export function isOutsideAttempt(): boolean {
  return outsideSlot.get(globalThis)?.getStore() === true;
}

export function publishAttempt(context: PublishedAttempt, until: AbortSignal): void {
  const current = slot.get(globalThis);
  if (current !== undefined) {
    throw new InfrastructureError(
      'WORKER_PROTOCOL',
      `attempt ${context.attemptId} started while attempt ${current.attemptId} was still running`,
    );
  }
  if (until.aborted) return;
  slot.set(globalThis, context);
  until.addEventListener(
    'abort',
    () => {
      if (slot.get(globalThis) === context) slot.delete(globalThis);
    },
    { once: true },
  );
}

export function currentAttempt(): PublishedAttempt | undefined {
  if (isOutsideAttempt()) return undefined;
  return slot.get(globalThis);
}

export function processAttempt(): PublishedAttempt | undefined {
  return slot.get(globalThis);
}
