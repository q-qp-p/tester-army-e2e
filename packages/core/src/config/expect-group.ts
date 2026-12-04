/** The `expect` config key: the defaults of the matchers. */

import { ConfigurationError } from '../internal/errors.ts';
import type { ImageTolerance } from '../internal/image.ts';
import { isPlainObject, rejectUnknownKeys } from '../internal/options.ts';
import type { PassOptions, ProjectConfig } from '../types.ts';
import { resolveScreenshotTolerance } from './screenshot-tolerance.ts';
import { checkIntervals, DEFAULT_PASS_OPTIONS, describeValue, timerMs } from './validate.ts';

/** The `expect` config with every default filled in. */
export interface ResolvedExpectConfig {
  /** The config's matcher deadline, unset when it names none. */
  readonly timeout: number | undefined;
  readonly toPass: Readonly<Required<PassOptions>>;
  /** The tolerance a `toHaveScreenshot` call starts from. */
  readonly toHaveScreenshot: ImageTolerance;
}

/**
 * Validates the `expect` config and resolves its defaults before any test
 * runs. `timeout` and `toPass` are also read from their older top-level
 * spellings, `assertionTimeout` and `toPass`.
 */
export function resolveExpectConfig(raw: Pick<ProjectConfig, 'expect' | 'assertionTimeout' | 'toPass'>): ResolvedExpectConfig {
  const group = raw.expect;
  const given: unknown = group;
  if (given !== undefined) {
    if (!isPlainObject(given)) throw new ConfigurationError('INVALID_CONFIG', `expect must be an object, got ${describeValue(given)}`);
    rejectUnknownKeys('expect', given, ['timeout', 'toPass', 'toHaveScreenshot']);
  }
  const { timeout, toPass } = group ?? {};
  if (timeout !== undefined && raw.assertionTimeout !== undefined) throw setTwice('assertionTimeout', 'expect.timeout');
  if (toPass !== undefined && raw.toPass !== undefined) throw setTwice('toPass', 'expect.toPass');
  return {
    timeout: timerMs(timeout, 'expect.timeout') ?? timerMs(raw.assertionTimeout, 'assertionTimeout'),
    toPass: toPass === undefined ? resolvePassOptions(raw.toPass, 'toPass') : resolvePassOptions(toPass, 'expect.toPass'),
    toHaveScreenshot: resolveScreenshotTolerance(group?.toHaveScreenshot),
  };
}

/** The error of a default set under both of its spellings. */
function setTwice(older: string, current: string): ConfigurationError {
  return new ConfigurationError('INVALID_CONFIG', `${older} and ${current} are both set; keep ${current}`);
}

/** Validates a `toPass` config and resolves its defaults. */
function resolvePassOptions(value: PassOptions | undefined, label: string): Readonly<Required<PassOptions>> {
  if (value === undefined) return DEFAULT_PASS_OPTIONS;
  if (!isPlainObject(value)) {
    throw new ConfigurationError('INVALID_CONFIG', `${label} must be an object, got ${describeValue(value)}`);
  }
  rejectUnknownKeys(label, value, ['timeout', 'intervals']);

  const { timeout, intervals } = value;
  const timeoutMs = timeout === 0 ? 0 : timerMs(timeout, `${label}.timeout`);
  checkIntervals(`${label}.intervals`, intervals);

  return {
    timeout: timeoutMs ?? DEFAULT_PASS_OPTIONS.timeout,
    intervals: intervals === undefined ? DEFAULT_PASS_OPTIONS.intervals : [...intervals],
  };
}
