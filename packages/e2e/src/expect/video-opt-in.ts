import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';

const slot = realmSlot<true>('e2e.videoReview.v1');

export function enableVideoReview(): void {
  slot.set(globalThis, true);
}

export function requireVideoReview(label: string): void {
  if (slot.get(globalThis) === true) return;
  throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${label} is experimental. Add \`import 'e2e/experimental/video-review'\` to the test file.`);
}
