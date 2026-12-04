/**
 * Pixels: screenshots of the viewport or the whole page with every password
 * field painted over, in the tab's document and in each of its frames', as
 * `@e2e-dev/electron` paints them (`packages/electron/src/capture.ts`). A
 * capture whose masks did not hold (a navigation under it, a field that
 * appeared or moved) is withheld.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ConfigurationError, readPngSize, TestError, type EngineScreenshotOptions, type EngineSnapshot, type ObservationPixels } from '@e2e-dev/core/engine';
import type { MaskState } from './in-page/masks.ts';
import { SECURE_FIELD_SELECTOR } from './in-page/read-types.ts';
import { pageCall, type PageMetrics } from './page-lib.ts';
import type { Tab } from './tab.ts';

/** A capture's pixels and, on a whole page, how many CSS pixels wide they are and how far the page is scrolled. */
interface Shot {
  readonly image: Buffer;
  readonly cssWidth: number;
  readonly scroll?: { readonly x: number; readonly y: number };
}

/** A capture with its masks painted over, or why it is withheld; `masked` says how many regions the masks cover either way. */
type MaskedCapture = { readonly masked: number } & (Shot | { readonly withheld: string });

/** One capture of a tab at a time: the masks are the page's, and a second capture would take the first one's away. */
const captures = new WeakMap<Tab, Promise<unknown>>();

/** Every browsing context of the tab: its own and each frame's, nested ones too. */
async function documentsOf(tab: Tab): Promise<string[]> {
  const { contexts } = await tab.connection.send('browsingContext.getTree', { root: tab.context });
  const found: string[] = [];
  const walk = (info: { readonly context: string; readonly children?: readonly { readonly context: string; readonly children?: unknown }[] | null }): void => {
    found.push(info.context);
    for (const child of info.children ?? []) walk(child as typeof info);
  };
  for (const context of contexts) walk(context);
  return found;
}

function maskedCapture(tab: Tab, region: EngineScreenshotOptions | undefined): Promise<MaskedCapture> {
  const turn = (captures.get(tab) ?? Promise.resolve()).then(() => captureUnderMasks(tab, region));
  captures.set(tab, turn.catch(() => undefined));
  return turn;
}

async function captureUnderMasks(tab: Tab, region: EngineScreenshotOptions | undefined): Promise<MaskedCapture> {
  const documents = await documentsOf(tab);
  const placed: MaskState[] = [];
  // Frames that took no masks: harmless only when they are gone by the time the pixels are taken.
  const unmasked = new Set<string>();
  let shot: Shot;
  let frames: string[] | undefined;
  const after: (MaskState | undefined)[] = [];
  try {
    for (const context of documents) {
      placed.push(
        await pageCall(tab.connection, context, 'placeMasks', SECURE_FIELD_SELECTOR).catch(() => {
          unmasked.add(context);
          return { count: 0, boxes: '', placed: context !== tab.context };
        }),
      );
    }
    shot = region === undefined ? await captureViewport(tab) : await capturePage(tab, region);
    frames = await documentsOf(tab).catch(() => undefined);
  } finally {
    for (const context of documents) after.push(await pageCall(tab.connection, context, 'removeMasks', SECURE_FIELD_SELECTOR).catch(() => undefined));
  }
  const masked = placed.reduce((sum, state) => sum + state.count, 0);
  if (placed.some((state) => !state.placed)) return { masked, withheld: 'a mask did not cover the password field it was placed over, so the screenshot is withheld' };
  if (frames === undefined) return { masked, withheld: "the tab's frames could not be read after the screenshot, so it is withheld" };
  if (frames.some((context) => unmasked.has(context))) return { masked, withheld: 'a frame that could not be masked was still on the page, so the screenshot is withheld' };
  for (const context of frames.filter((frame) => !documents.includes(frame))) {
    // A frame that appeared during the capture had no masks: its pixels are safe only when it has no password field.
    const fields = await pageCall(tab.connection, context, 'removeMasks', SECURE_FIELD_SELECTOR).catch(() => undefined);
    if (fields === undefined || fields.count > 0) return { masked, withheld: 'a frame appeared while the screenshot was taken, with no mask on it, so the screenshot is withheld' };
  }
  for (let index = 0; index < documents.length; index += 1) {
    const before = placed[index]!;
    const now = after[index];
    if (now === undefined) {
      if (before.count > 0) return { masked, withheld: 'a document with a masked password field could not be read after the screenshot, so it is withheld' };
      // A document still on the page that cannot be read may be another one, loaded under the capture with no masks.
      if (frames.includes(documents[index]!)) return { masked, withheld: 'a document on the page could not be read after the screenshot, so it is withheld' };
      continue;
    }
    // Lost masks mean another document was loaded under the capture, whether or not the first one had a password field.
    if (!now.placed) return { masked, withheld: 'the masks did not last through the screenshot (the page loaded another document, or removed them), so the screenshot is withheld' };
    if (now.count > before.count) return { masked, withheld: 'a password field appeared while the screenshot was taken, after its masks were placed, so the screenshot is withheld' };
    if (now.boxes !== before.boxes) return { masked, withheld: 'a password field moved while the screenshot was taken, out from under its mask, so the screenshot is withheld' };
  }
  return { masked, ...shot };
}

async function captureViewport(tab: Tab): Promise<Shot> {
  const metrics = await tab.call('metrics');
  const { data } = await tab.connection.send('browsingContext.captureScreenshot', { context: tab.context, origin: 'viewport', format: { type: 'image/png' } });
  return { image: Buffer.from(data, 'base64'), cssWidth: metrics.width };
}

/** The whole page, cut to the region's clip. */
async function capturePage(tab: Tab, region: EngineScreenshotOptions): Promise<Shot> {
  const metrics: PageMetrics = await tab.call('metrics');
  const whole = { x: 0, y: 0, width: Math.ceil(metrics.pageWidth), height: Math.ceil(metrics.pageHeight) };
  let kept = whole;
  if (region.clip !== undefined) {
    const inside = overlap(region.clip, whole);
    const { x, y, width, height } = region.clip;
    if (inside === undefined) throw new TestError('INVALID_ARGUMENT', `screenshot clip { x: ${x}, y: ${y}, width: ${width}, height: ${height} } is outside the page (${whole.width}x${whole.height})`);
    kept = inside;
  }
  const { data } = await tab.connection.send('browsingContext.captureScreenshot', {
    context: tab.context,
    origin: 'document',
    format: { type: 'image/png' },
    clip: { type: 'box', x: kept.x, y: kept.y, width: kept.width, height: kept.height },
  });
  return { image: Buffer.from(data, 'base64'), cssWidth: kept.width, scroll: { x: metrics.scrollX, y: metrics.scrollY } };
}

/** The part of `box` inside `bounds`; undefined when none of it is. */
function overlap(
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): { x: number; y: number; width: number; height: number } | undefined {
  const x = Math.max(box.x, bounds.x);
  const y = Math.max(box.y, bounds.y);
  const width = Math.min(box.x + box.width, bounds.x + bounds.width) - x;
  const height = Math.min(box.y + box.height, bounds.y + bounds.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

/** Adds the pixels of the viewport, or with `fullPage` of the whole page, to an observation, or leaves them out when they are withheld. */
export async function withPixels(tab: Tab, snapshot: EngineSnapshot, fullPage: boolean): Promise<EngineSnapshot> {
  const capture = await maskedCapture(tab, fullPage ? { fullPage: true } : undefined);
  if ('withheld' in capture) return { ...snapshot, maskedRegionCount: capture.masked };
  const data = new Uint8Array(capture.image);
  const size = readPngSize(data);
  if (size === undefined) throw new Error('the tab capture is not a PNG');
  const pixels: ObservationPixels = {
    data,
    mediaType: 'image/png',
    width: size.width,
    height: size.height,
    scale: capture.cssWidth > 0 ? size.width / capture.cssWidth : 1,
    ...(capture.scroll === undefined ? {} : { scroll: capture.scroll }),
  };
  return { ...snapshot, pixels, maskedRegionCount: capture.masked };
}

/**
 * `app.screenshot(label)`: the viewport, or the whole page the region asks
 * for, with its masks painted over, written under the attempt's artifacts as
 * `screenshots/<n>-<label>.png`. Refused with `POLICY_DENIED` when the
 * capture is withheld.
 */
export async function screenshotFile(tab: Tab, artifactsDir: string, name: string, region?: EngineScreenshotOptions): Promise<string> {
  const capture = await maskedCapture(tab, region);
  if ('withheld' in capture) throw new ConfigurationError('POLICY_DENIED', capture.withheld);
  const relative = path.posix.join('screenshots', name);
  const absolute = path.join(artifactsDir, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, capture.image);
  return relative;
}

/** A screenshot's file name: its number in the attempt and a label that cannot turn into a path (letters, digits, dashes). */
export function screenshotName(counter: number, label: string | undefined): string {
  const safe = label === undefined ? '' : label.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60);
  return `${String(counter).padStart(3, '0')}${safe === '' ? '' : `-${safe}`}.png`;
}
