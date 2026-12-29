import type { LocatorExpression } from '@e2e-dev/core/lib/engine/surface';
import { isFraction, isPixelCount, isScreenshotScale } from '@e2e-dev/core/lib/config/screenshot-tolerance';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import type { ImageBox, ImageTolerance } from '@e2e-dev/core/lib/internal/image';
import { checkStepTimeout } from '@e2e-dev/core/lib/internal/time';
import { isPlainObject, rejectUnknownOptions } from '@e2e-dev/core/lib/internal/options';
import { parseMaskRegions, parseScreenshotRegion, type ScreenshotRegion } from '@e2e-dev/core/lib/internal/screenshot-region';
import { locatorInternals, ownedLocator, type ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import type { ScreenshotScale } from '@e2e-dev/core/lib/types';
import { unnamedScreenshotTitle, type ScreenshotContext } from '../run/screenshots.ts';
import type { ScreenshotAssertionOptions } from '../types/expect.ts';

export interface ScreenshotCall {
  readonly stem: string;
  readonly tolerance: ImageTolerance;
  readonly scale: ScreenshotScale;
  readonly masks: readonly LocatorExpression[];
  readonly maskRegions: readonly ImageBox[];
  readonly maskColor: readonly [number, number, number];
  readonly timeout: number | undefined;
  readonly target: ScreenshotTarget;
}

export type ScreenshotTarget =
  | { readonly kind: 'locator'; readonly expression: LocatorExpression }
  | { readonly kind: 'screen'; readonly region: ScreenshotRegion };

const OPTION_KEYS = ['threshold', 'maxDiffPixels', 'maxDiffPixelRatio', 'scale', 'mask', 'maskRegions', 'maskColor', 'timeout', 'fullPage', 'clip'] as const;
const DEFAULT_MASK_COLOR: readonly [number, number, number] = [255, 0, 255];
const UNSAFE_NAME = /[\\/<>:"|?*\p{Cc}]/u;
const MAX_NAME_BYTES = 150;

const unnamedCalls = new WeakMap<ScreenshotContext, number>();

export function parseScreenshotCall(
  api: string,
  context: ScreenContext,
  store: ScreenshotContext,
  subject: LocatorExpression | undefined,
  nameOrOptions: string | ScreenshotAssertionOptions | undefined,
  maybeOptions: ScreenshotAssertionOptions | undefined,
): ScreenshotCall {
  const named = typeof nameOrOptions === 'string';
  if (!named && nameOrOptions !== undefined && !isPlainObject(nameOrOptions)) {
    throw new TestError('INVALID_ARGUMENT', `${api} takes a name, options, or both`);
  }
  const options: ScreenshotAssertionOptions | undefined = named ? maybeOptions : (nameOrOptions ?? maybeOptions);
  rejectUnknownOptions(api, options, OPTION_KEYS);
  if (subject !== undefined && (options?.fullPage !== undefined || options?.clip !== undefined)) {
    throw new TestError('INVALID_ARGUMENT', `${api} on a locator compares the match's box and takes no ${options.fullPage === undefined ? 'clip' : 'fullPage'}; call it on screen for the whole page or a part of it`);
  }
  const maxDiffPixels: unknown = options?.maxDiffPixels;
  if (maxDiffPixels !== undefined && !isPixelCount(maxDiffPixels)) {
    throw new TestError('INVALID_ARGUMENT', `${api} option maxDiffPixels must be a whole number of pixels, 0 or more`);
  }
  const scale: unknown = options?.scale;
  if (scale !== undefined && !isScreenshotScale(scale)) {
    throw new TestError('INVALID_ARGUMENT', `${api} option scale must be "css" or "device"`);
  }
  const timeout: unknown = options?.timeout;
  checkStepTimeout(timeout, `${api} option`);
  const maxDiffPixelRatio = fraction(api, 'maxDiffPixelRatio', options?.maxDiffPixelRatio);
  const budget = maxDiffPixels === undefined && maxDiffPixelRatio === undefined ? store.tolerance : { maxDiffPixels, maxDiffPixelRatio };
  return {
    stem: named ? namedStem(api, nameOrOptions) : unnamedStem(store),
    tolerance: {
      threshold: fraction(api, 'threshold', options?.threshold) ?? store.tolerance.threshold,
      maxDiffPixels: budget.maxDiffPixels,
      maxDiffPixelRatio: budget.maxDiffPixelRatio,
    },
    scale: scale ?? store.scale ?? 'css',
    masks: maskExpressions(api, context, options?.mask),
    maskRegions: parseMaskRegions(api, options?.maskRegions),
    maskColor: options?.maskColor === undefined ? DEFAULT_MASK_COLOR : parseColor(api, options.maskColor),
    timeout,
    target: subject === undefined
      ? { kind: 'screen', region: parseScreenshotRegion(api, options) }
      : { kind: 'locator', expression: subject },
  };
}

function fraction(api: string, option: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (isFraction(value)) return value;
  throw new TestError('INVALID_ARGUMENT', `${api} option ${option} must be a number from 0 to 1`);
}

function namedStem(api: string, name: string): string {
  const stem = name.toLowerCase().endsWith('.png') ? name.slice(0, -'.png'.length) : name;
  if (stem.trim() === '' || stem === '.' || stem === '..' || UNSAFE_NAME.test(stem)) {
    throw new TestError('INVALID_ARGUMENT', `${api} name must be a file name with no path separators, got ${JSON.stringify(name)}`);
  }
  if (Buffer.byteLength(stem) > MAX_NAME_BYTES) {
    throw new TestError('INVALID_ARGUMENT', `${api} name must take at most ${MAX_NAME_BYTES} bytes, got ${Buffer.byteLength(stem)}`);
  }
  return stem;
}

function unnamedStem(store: ScreenshotContext): string {
  const count = (unnamedCalls.get(store) ?? 0) + 1;
  unnamedCalls.set(store, count);
  const context = store.context === undefined ? '' : `--${store.context.toLowerCase()}`;
  return `${unnamedScreenshotTitle(store.titlePath, store.titleShared)}${context}-${count}`;
}

function maskExpressions(api: string, context: ScreenContext, mask: unknown): readonly LocatorExpression[] {
  if (mask === undefined) return [];
  if (!Array.isArray(mask)) throw new TestError('INVALID_ARGUMENT', `${api} option mask must be an array of locators`);
  return mask.map((entry: unknown) => {
    if (locatorInternals(entry) === undefined) throw new TestError('INVALID_ARGUMENT', `${api} option mask must be an array of locators`);
    return ownedLocator(context, entry, `${api} option mask`).expression;
  });
}

function parseColor(api: string, color: unknown): readonly [number, number, number] {
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) {
    throw new TestError('INVALID_ARGUMENT', `${api} option maskColor must be a color written #rrggbb`);
  }
  return [Number.parseInt(color.slice(1, 3), 16), Number.parseInt(color.slice(3, 5), 16), Number.parseInt(color.slice(5, 7), 16)];
}
