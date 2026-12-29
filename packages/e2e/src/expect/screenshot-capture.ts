import type { LocatorExpression } from '@e2e-dev/core/lib/engine/surface';
import { asEngineError, isE2EError, translateEngineError } from '@e2e-dev/core/lib/internal/errors';
import { clipBox, cropImage, cropPngToRgba, decodePng, decodePngResized, paintBoxes, type ImageBox, type ImageSize, type RgbaImage } from '@e2e-dev/core/lib/internal/image';
import { clipOutsideViewport, describeClip, type ScreenshotRegion } from '@e2e-dev/core/lib/internal/screenshot-region';
import { SCROLL_INTO_VIEW_LIMIT_MS, scrollIntoViewGaveUp } from '@e2e-dev/core/lib/internal/swipe';
import type { ReadWindow } from '@e2e-dev/core/lib/internal/time';
import { isNodeVisible, translateLocatorError } from '@e2e-dev/core/lib/locator/engine';
import { describeExpression } from '@e2e-dev/core/lib/locator/expression';
import type { ScreenContext } from '@e2e-dev/core/lib/locator/screen';
import type { ScreenshotScale } from '@e2e-dev/core/lib/types';
import type { ScreenshotTarget } from './screenshot-call.ts';

export interface CaptureRequest {
  readonly api: string;
  readonly target: ScreenshotTarget;
  readonly scale: ScreenshotScale;
  readonly masks: readonly LocatorExpression[];
  readonly maskRegions: readonly ImageBox[];
  readonly maskColor: readonly [number, number, number];
}

export interface CapturedImage {
  readonly png?: Uint8Array;
  rgba(): Promise<RgbaImage>;
}

export type Capture = { readonly image: CapturedImage } | { readonly missing: string };

function decodedImage(image: RgbaImage): CapturedImage {
  const resolved = Promise.resolve(image);
  return { rgba: () => resolved };
}

function rawPngImage(png: Uint8Array): CapturedImage {
  let decoded: Promise<RgbaImage> | undefined;
  return { png, rgba: () => (decoded ??= decodePng(png)) };
}

interface Cut {
  readonly fullPage: boolean;
  readonly keep: Keep | undefined;
}

interface Keep {
  readonly box: ImageBox;
  readonly scrolls: boolean;
  outside(size: ImageSize): Capture;
}

interface CaptureState {
  readonly scrolls: boolean;
  scrolled: boolean;
  wholePage: boolean | undefined;
}

export function screenshotCapturer(context: ScreenContext, request: CaptureRequest, reads: ReadWindow): () => Promise<Capture> {
  const state: CaptureState = { scrolls: context.engine.session.actions.has('scrollIntoView'), scrolled: false, wholePage: undefined };
  return () => captureOnce(context, request, reads, state);
}

async function captureOnce(context: ScreenContext, request: CaptureRequest, reads: ReadWindow, state: CaptureState): Promise<Capture> {
  const { engine } = context;
  const { target } = request;
  const first = target.kind === 'locator' ? await matchCut(context, target.expression, reads, state) : regionCut(request.api, target.region);
  if ('missing' in first) return first;
  let cut: Cut = first;
  let observation;
  try {
    observation = await observePixels(context, request, reads, cut.fullPage);
  } catch (cause) {
    if (!cut.fullPage || target.kind !== 'locator' || !refused(cause)) throw cause;
    state.wholePage = false;
    return captureOnce(context, request, reads, state);
  }
  if (target.kind === 'locator' && state.wholePage === undefined && cut.keep !== undefined && exceeds(cut.keep.box, observation.viewport)) {
    state.wholePage = true;
    const whole = await matchCut(context, target.expression, reads, state);
    if ('missing' in whole) return whole;
    try {
      observation = await observePixels(context, request, reads, true);
      cut = whole;
    } catch (cause) {
      if (!refused(cause)) throw cause;
      state.wholePage = false;
    }
  }
  const { pixels } = observation;
  if (pixels === undefined) return { missing: 'the engine returned no screenshot' };
  const masked: ImageBox[] = [];
  for (const mask of request.masks) {
    const hiddenKeepBox = engine.session.domClasses && !inNestedDocument(mask);
    for (const node of await engine.readAllNow(mask, reads)) {
      if (node.rect !== undefined && (hiddenKeepBox || isNodeVisible(node))) masked.push(node.rect);
    }
  }
  const pixelScale = pixels.scale > 0 ? pixels.scale : 1;
  const native = request.scale === 'device' || pixelScale === 1;
  if (native && cut.keep === undefined && request.masks.length === 0 && request.maskRegions.length === 0) {
    return { image: rawPngImage(pixels.data) };
  }
  const boxScale = request.scale === 'device' ? pixelScale : 1;
  const scroll = pixels.scroll ?? { x: 0, y: 0 };
  let image: RgbaImage;
  let whole: ImageSize = pixels;
  let corner = { x: 0, y: 0 };
  if (native) {
    if (cut.keep !== undefined) {
      const box = scrolledBox(cut.keep.box, cut.keep.scrolls, scroll);
      const kept = clipBox(pixels, boxScale === 1 ? box : scaleBox(box, boxScale));
      if (kept === undefined) return cut.keep.outside(logicalSize(pixels, pixelScale));
      image = await cropPngToRgba(pixels.data, kept);
      corner = kept;
    } else {
      image = await decodePng(pixels.data);
    }
  } else {
    image = await decodePngResized(
      pixels.data,
      (raw) => logicalSize(raw, pixelScale),
      pixels,
    );
    whole = { width: image.width, height: image.height };
    if (cut.keep !== undefined) {
      const kept = clipBox(image, scrolledBox(cut.keep.box, cut.keep.scrolls, scroll));
      if (kept === undefined) return cut.keep.outside(image);
      image = cropImage(image, kept);
      corner = kept;
    }
  }
  if (masked.length === 0 && request.maskRegions.length === 0) return { image: decodedImage(image) };
  const boxes: ImageBox[] = masked.map((rect) => {
    const [left, right] = paintedSpan(rect.x + scroll.x, rect.width, boxScale, engine.session.domClasses);
    const [top, bottom] = paintedSpan(rect.y + scroll.y, rect.height, boxScale, engine.session.domClasses);
    return { x: left - corner.x, y: top - corner.y, width: right - left, height: bottom - top };
  });
  const regionsScroll = cut.keep?.scrolls === true;
  for (const region of request.maskRegions) {
    const pixelBox = clipBox(whole, scaleBox(scrolledBox(region, regionsScroll, scroll), boxScale));
    if (pixelBox !== undefined) boxes.push({ ...pixelBox, x: pixelBox.x - corner.x, y: pixelBox.y - corner.y });
  }
  return { image: decodedImage(paintBoxes(image, boxes, request.maskColor)) };
}

function scrolledBox(box: ImageBox, scrolls: boolean, scroll: { readonly x: number; readonly y: number }): ImageBox {
  return scrolls ? { ...box, x: box.x + scroll.x, y: box.y + scroll.y } : box;
}

function paintedSpan(start: number, length: number, scale: number, snapsToLogicalPixels: boolean): readonly [number, number] {
  if (length === 0) return [0, 0];
  const end = start + length;
  const first = Math.round(start * scale);
  const last = Math.round(end * scale);
  if (!snapsToLogicalPixels) return [first, last];
  return [Math.min(first, Math.floor(Math.round(start) * scale)), Math.max(last, Math.ceil(Math.round(end) * scale))];
}

function scaleBox(box: ImageBox, factor: number): ImageBox {
  return { x: box.x * factor, y: box.y * factor, width: box.width * factor, height: box.height * factor };
}

function inNestedDocument(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'custom':
      return expression.source !== undefined || (expression.scope !== undefined && inNestedDocument(expression.scope));
    case 'query':
      return expression.scope !== undefined && inNestedDocument(expression.scope);
    case 'filter':
    case 'index':
      return inNestedDocument(expression.source);
    case 'union':
      return inNestedDocument(expression.left) || inNestedDocument(expression.right);
  }
}

function logicalSize(size: ImageSize, scale: number): ImageSize {
  return scale === 1
    ? size
    : { width: Math.max(1, Math.round(size.width / scale)), height: Math.max(1, Math.round(size.height / scale)) };
}

function regionCut(api: string, { fullPage, clip }: ScreenshotRegion): Cut {
  if (clip === undefined) return { fullPage, keep: undefined };
  return {
    fullPage,
    keep: {
      box: clip,
      scrolls: false,
      outside: (image) => {
        if (!fullPage) throw clipOutsideViewport(api, clip, image);
        return { missing: `clip ${describeClip(clip)} is outside the ${image.width}x${image.height} page` };
      },
    },
  };
}

function observePixels(context: ScreenContext, request: CaptureRequest, reads: ReadWindow, fullPage: boolean) {
  const { engine } = context;
  return reads.read((timeoutMs) => engine.session.observe(engine.readOperation(timeoutMs), {
    pixels: true,
    comparable: true,
    ...(fullPage ? { fullPage: true } : {}),
    ...(request.scale === 'device' ? { scale: 'device' as const } : {}),
  }));
}

function refused(cause: unknown): boolean {
  return translateEngineError(cause).code === 'UNSUPPORTED_CAPABILITY';
}

function exceeds(box: ImageBox, viewport: ImageSize): boolean {
  return box.width > viewport.width || box.height > viewport.height;
}

async function matchCut(context: ScreenContext, expression: LocatorExpression, reads: ReadWindow, state: CaptureState): Promise<Cut | { readonly missing: string }> {
  const { engine } = context;
  const shown = describeExpression(expression);
  let { node } = await engine.tryRead(expression, reads, 'empty');
  if (node !== null && state.scrolls && !state.scrolled) {
    try {
      await engine.performUntil(expression, { kind: 'scrollIntoView' }, reads.deadline);
    } catch (cause) {
      if (!isE2EError(cause) || cause.code !== 'LOCATOR_NOT_FOUND') throw cause;
    }
    state.scrolled = true;
    ({ node } = await engine.tryRead(expression, reads, 'empty'));
  } else if (node !== null && state.scrolls && !reads.deadline.expired()) {
    try {
      await engine.session.perform(node.ref, { kind: 'scrollIntoView' }, engine.readOperation(Math.min(reads.deadline.remaining(), SCROLL_INTO_VIEW_LIMIT_MS)));
    } catch (cause) {
      if (asEngineError(cause)?.code !== 'NODE_STALE' && !scrollIntoViewGaveUp(cause)) throw translateLocatorError(cause, expression);
    }
    ({ node } = await engine.tryRead(expression, reads, 'empty'));
  }
  if (node === null) return { missing: `no node matches ${shown}` };
  if (!isNodeVisible(node) || node.rect === undefined) return { missing: `${shown} is not visible` };
  const wholePage = state.wholePage === true;
  return { fullPage: wholePage, keep: { box: node.rect, scrolls: wholePage, outside: () => ({ missing: `${shown} is outside the ${wholePage ? 'page' : 'viewport'}` }) } };
}
