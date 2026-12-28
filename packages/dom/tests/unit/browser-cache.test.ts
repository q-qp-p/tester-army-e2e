import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { browserCacheDirectory } from '../../src/browser-cache.ts';

describe('browserCacheDirectory', () => {
  it('takes E2E_BROWSERS_PATH, resolved, before the default for the system', () => {
    expect(browserCacheDirectory({ E2E_BROWSERS_PATH: 'browsers' })).toBe(path.resolve('browsers'));
    expect(browserCacheDirectory({ E2E_BROWSERS_PATH: '' })).toMatch(/e2e[\\/]browsers$/);
  });
});
