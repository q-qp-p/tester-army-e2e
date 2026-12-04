/** The `snapshotPathTemplate` config key: where `toHaveScreenshot` keeps each stored screenshot. */

import path from 'node:path';
import { ConfigurationError } from '../internal/errors.ts';
import { didYouMean } from '../internal/suggest.ts';
import { describeValue } from './validate.ts';

/** Beside the test file, one file per target and operating system. */
export const DEFAULT_SNAPSHOT_PATH_TEMPLATE = '{testFilePath}-snapshots/{arg}-{target}-{platform}{ext}';

/** What a template's tokens stand for in one `toHaveScreenshot` call. */
export interface SnapshotPathValues {
  /** The test file, project-relative with `/` separators. */
  readonly testFile: string;
  /** The screenshot's name, without `.png`. */
  readonly arg: string;
  readonly target: string;
}

const TOKENS = ['testFilePath', 'testFileDir', 'testFileName', 'arg', 'target', 'platform', 'ext'] as const;
type Token = (typeof TOKENS)[number];
const TOKEN = /\{([^{}]*)\}/g;
const EXTENSION = '.png';
/** Characters the template's own text may not hold: controls, and what Windows refuses in a file name. */
const UNSAFE_TEXT = /[<>:"|?*\p{Cc}]/u;

/** Validates the `snapshotPathTemplate` config before any test runs; the default when it is absent. */
export function resolveSnapshotPathTemplate(value: unknown): string {
  if (value === undefined) return DEFAULT_SNAPSHOT_PATH_TEMPLATE;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', `snapshotPathTemplate must be a non-empty string, got ${describeValue(value)}`);
  }
  for (const [, name] of value.matchAll(TOKEN)) {
    if (!(TOKENS as readonly string[]).includes(name!)) {
      const known = TOKENS.map((token) => `{${token}}`).join(', ');
      throw new ConfigurationError(
        'INVALID_CONFIG',
        `snapshotPathTemplate has unknown token {${name}}${didYouMean(name!, TOKENS) || `; expected one of ${known}`}`,
      );
    }
  }
  if (!value.includes('{arg}')) {
    throw new ConfigurationError('INVALID_CONFIG', 'snapshotPathTemplate must contain {arg}, the screenshot\'s name, or every screenshot of a test file would share one file');
  }
  if (!value.endsWith('{ext}') && !value.endsWith(EXTENSION)) {
    throw new ConfigurationError('INVALID_CONFIG', `snapshotPathTemplate must end with {ext} or ${EXTENSION}, got ${describeValue(value)}`);
  }
  if (UNSAFE_TEXT.test(value.replace(TOKEN, ''))) {
    throw new ConfigurationError('INVALID_CONFIG', `snapshotPathTemplate must not contain <, >, :, ", |, ?, *, or a control character, which Windows refuses in a file name, got ${describeValue(value)}`);
  }
  const literal = value.replace(TOKEN, 'x');
  // A token can be empty (`{testFileDir}` of a test file at the root), which turns `.{testFileDir}.` into `..`.
  const climbs = [literal, value.replace(TOKEN, '')].some((text) => text.split(/[\\/]/).includes('..'));
  if (path.posix.isAbsolute(literal) || path.win32.isAbsolute(literal) || climbs) {
    throw new ConfigurationError('INVALID_CONFIG', `snapshotPathTemplate must be a path inside the project, relative to its root, got ${describeValue(value)}`);
  }
  return value;
}

/**
 * The stored screenshot of one call, project-relative with `/` separators.
 * An empty token, such as `{testFileDir}` of a test file at the root, leaves
 * no empty segment behind.
 */
export function renderSnapshotPath(template: string, values: SnapshotPathValues): string {
  const file = path.posix.parse(values.testFile);
  const tokens: Readonly<Record<Token, string>> = {
    testFilePath: values.testFile,
    testFileDir: file.dir,
    testFileName: file.base,
    arg: values.arg,
    target: values.target,
    platform: process.platform,
    ext: EXTENSION,
  };
  return template
    .replace(TOKEN, (_, name: Token) => tokens[name])
    .split(/[\\/]/)
    .filter((segment) => segment !== '')
    .join('/');
}
