/** The `expect` config key: the defaults of the matchers. */

import { ConfigurationError } from '../internal/errors.ts';
import type { ImageTolerance } from '../internal/image.ts';
import { isPlainObject, rejectUnknownKeys } from '../internal/options.ts';
import { resolveScreenshotTolerance } from './screenshot-tolerance.ts';
import { describeValue } from './validate.ts';

/** The `expect` config with every default filled in. */
export interface ResolvedExpectConfig {
  /** The tolerance a `toHaveScreenshot` call starts from. */
  readonly toHaveScreenshot: ImageTolerance;
}

/** Validates the `expect` config and resolves its defaults before any test runs. */
export function resolveExpectConfig(value: unknown): ResolvedExpectConfig {
  if (value !== undefined && !isPlainObject(value)) {
    throw new ConfigurationError('INVALID_CONFIG', `expect must be an object, got ${describeValue(value)}`);
  }
  if (value !== undefined) rejectUnknownKeys('expect', value, ['toHaveScreenshot']);
  return { toHaveScreenshot: resolveScreenshotTolerance(value?.['toHaveScreenshot']) };
}
