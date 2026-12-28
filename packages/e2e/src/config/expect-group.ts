import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { isPlainObject, rejectUnknownKeys } from '@e2e-dev/core/lib/internal/options';
import type { PassOptions } from '@e2e-dev/core/lib/types';
import type { ExpectConfig, ProjectConfig } from '../types/project.ts';
import { resolveScreenshotTolerance, type ScreenshotDefaults } from '@e2e-dev/core/lib/config/screenshot-tolerance';
import { checkIntervals, DEFAULT_PASS_OPTIONS, describeValue, timerMs } from '@e2e-dev/core/lib/config/validate';

export interface ResolvedExpectConfig {
  readonly timeout: number | undefined;
  readonly toPass: Readonly<Required<PassOptions>>;
  readonly pollIntervals: readonly number[];
  readonly toHaveScreenshot: ScreenshotDefaults;
}

export function resolveExpectConfig(raw: Pick<ProjectConfig, 'expect' | 'assertionTimeout' | 'toPass'>): ResolvedExpectConfig {
  const group = raw.expect;
  const given: unknown = group;
  if (given !== undefined) {
    if (!isPlainObject(given)) throw new ConfigurationError('INVALID_CONFIG', `expect must be an object, got ${describeValue(given)}`);
    rejectUnknownKeys('expect', given, ['timeout', 'toPass', 'poll', 'toHaveScreenshot']);
  }
  const { timeout, toPass } = group ?? {};
  if (timeout !== undefined && raw.assertionTimeout !== undefined) throw setTwice('assertionTimeout', 'expect.timeout');
  if (toPass !== undefined && raw.toPass !== undefined) throw setTwice('toPass', 'expect.toPass');
  return {
    timeout: timerMs(timeout, 'expect.timeout') ?? timerMs(raw.assertionTimeout, 'assertionTimeout'),
    toPass: toPass === undefined ? resolvePassOptions(raw.toPass, 'toPass') : resolvePassOptions(toPass, 'expect.toPass'),
    pollIntervals: resolvePollIntervals(group?.poll),
    toHaveScreenshot: resolveScreenshotTolerance(group?.toHaveScreenshot),
  };
}

function setTwice(older: string, current: string): ConfigurationError {
  return new ConfigurationError('INVALID_CONFIG', `${older} and ${current} are both set; keep ${current}`);
}

function resolvePollIntervals(value: ExpectConfig['poll']): readonly number[] {
  if (value === undefined) return DEFAULT_PASS_OPTIONS.intervals;
  if (!isPlainObject(value)) {
    throw new ConfigurationError('INVALID_CONFIG', `expect.poll must be an object, got ${describeValue(value)}`);
  }
  rejectUnknownKeys('expect.poll', value, ['intervals']);
  const { intervals } = value;
  checkIntervals('expect.poll.intervals', intervals);
  return intervals === undefined ? DEFAULT_PASS_OPTIONS.intervals : [...intervals];
}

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
