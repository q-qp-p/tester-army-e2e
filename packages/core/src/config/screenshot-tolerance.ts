/** The `expect.toHaveScreenshot` config key: the tolerance every call starts from. */

import { ConfigurationError } from '../internal/errors.ts';
import type { ImageTolerance } from '../internal/image.ts';
import { isPlainObject, rejectUnknownKeys } from '../internal/options.ts';
import { describeValue } from './validate.ts';

const DEFAULT_TOLERANCE: ImageTolerance = Object.freeze({ threshold: 0.2, maxDiffPixels: undefined, maxDiffPixelRatio: undefined });

/** Validates the `expect.toHaveScreenshot` config and resolves its defaults before any test runs. */
export function resolveScreenshotTolerance(value: unknown): ImageTolerance {
  if (value === undefined) return DEFAULT_TOLERANCE;
  if (!isPlainObject(value)) {
    throw new ConfigurationError('INVALID_CONFIG', `expect.toHaveScreenshot must be an object, got ${describeValue(value)}`);
  }
  rejectUnknownKeys('expect.toHaveScreenshot', value, ['threshold', 'maxDiffPixels', 'maxDiffPixelRatio']);
  const maxDiffPixels: unknown = value['maxDiffPixels'];
  if (maxDiffPixels !== undefined && !isPixelCount(maxDiffPixels)) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `expect.toHaveScreenshot.maxDiffPixels must be a whole number of pixels, 0 or more, got ${describeValue(maxDiffPixels)}`,
    );
  }
  return {
    threshold: fraction('threshold', value['threshold']) ?? DEFAULT_TOLERANCE.threshold,
    maxDiffPixels,
    maxDiffPixelRatio: fraction('maxDiffPixelRatio', value['maxDiffPixelRatio']),
  };
}

/** Whether `value` is a `maxDiffPixels`: a whole number of pixels, 0 or more. */
export function isPixelCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Whether `value` is a `threshold` or a `maxDiffPixelRatio`: a number from 0 to 1. */
export function isFraction(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

/** A number key from 0 to 1. */
function fraction(key: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (isFraction(value)) return value;
  throw new ConfigurationError('INVALID_CONFIG', `expect.toHaveScreenshot.${key} must be a number from 0 to 1, got ${describeValue(value)}`);
}
