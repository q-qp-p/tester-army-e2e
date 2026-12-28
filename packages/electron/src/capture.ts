import { ConfigurationError, TestError, type EngineScreenshotOptions, type EngineSnapshot, type ObservationPixels } from '@e2e-dev/core/engine';
import { emulateTouch, touchEmulationError } from './devtools.ts';
import { closedWindow } from './errors.ts';
import { placeMasks, removeMasks } from '@e2e-dev/dom';
import { pixelRatio, viewportSize } from './in-page/node-ops.ts';
import { inDocument, type WindowRead } from './locate.ts';
import type { PageTarget } from './page.ts';
import type { AppWindow } from './windows.ts';

type Region = EngineScreenshotOptions | undefined;

interface Shot {
  readonly image: Buffer;
  readonly logicalWidth?: number;
  readonly scroll?: { readonly x: number; readonly y: number };
}

const captures = new WeakMap<PageTarget, Promise<unknown>>();

function capture(window: AppWindow, scale: 'css' | 'device', region: Region): Promise<Shot> {
  const turn = (captures.get(window.page) ?? Promise.resolve()).then(() => captureStill(window, scale, region));
  captures.set(window.page, turn.catch(() => undefined));
  return turn;
}

async function captureStill(window: AppWindow, scale: 'css' | 'device', region: Region): Promise<Shot> {
  const { page } = window;
  await page.evaluate(placeMasks);
  try {
    return region === undefined ? await captureViewport(window, scale) : await capturePage(window, scale, region);
  } finally {
    await page.evaluate(removeMasks).catch(() => undefined);
  }
}

async function captureViewport(window: AppWindow, scale: 'css' | 'device'): Promise<Shot> {
  const { page } = window;
  let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
  let logicalWidth: number | undefined;
  if (scale === 'css') {
    const [{ cssVisualViewport: scrolled }, { width, height }, ratio] = await Promise.all([page.session.send('Page.getLayoutMetrics'), page.evaluate(viewportSize), page.evaluate(pixelRatio)]);
    logicalWidth = width;
    if (ratio !== 1) clip = { x: scrolled.pageX, y: scrolled.pageY, width, height, scale: 1 / ratio };
  }
  const { data } = await page.captured(() => page.session.send('Page.captureScreenshot', { format: 'png', ...(clip === undefined ? {} : { clip }) }));
  return { image: Buffer.from(data, 'base64'), ...(logicalWidth === undefined ? {} : { logicalWidth }) };
}

async function capturePage(window: AppWindow, scale: 'css' | 'device', region: EngineScreenshotOptions): Promise<Shot> {
  const { page } = window;
  const [{ cssContentSize: content, cssVisualViewport: scrolled }, ratio] = await Promise.all([page.session.send('Page.getLayoutMetrics'), page.evaluate(pixelRatio)]);
  const whole = { x: 0, y: 0, width: Math.ceil(content.width), height: Math.ceil(content.height) };
  let kept = whole;
  if (region.clip !== undefined) {
    const inside = overlap(region.clip, whole);
    const { x, y, width, height } = region.clip;
    if (inside === undefined) throw new TestError('INVALID_ARGUMENT', `screenshot clip { x: ${x}, y: ${y}, width: ${width}, height: ${height} } is outside the ${whole.width}x${whole.height} page`);
    kept = inside;
  }
  const output = { width: kept.width * (scale === 'css' ? 1 : ratio), height: kept.height * (scale === 'css' ? 1 : ratio) };
  if (Math.max(output.width, output.height) > MAX_CAPTURE_PIXELS) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `a ${Math.ceil(output.width)}x${Math.ceil(output.height)} capture is past the ${MAX_CAPTURE_PIXELS} pixels on a side Electron paints in one screenshot; capture a clip of the page`,
    );
  }
  const zoom = scrolled.zoom ?? 1;
  const clip = { x: kept.x * zoom, y: kept.y * zoom, width: kept.width * zoom, height: kept.height * zoom, scale: scale === 'css' ? 1 / ratio : 1 };
  try {
    const { data } = await page.captured(() => page.session.send('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: true }));
    return { image: Buffer.from(data, 'base64'), logicalWidth: kept.width, scroll: { x: scrolled.pageX, y: scrolled.pageY } };
  } finally {
    if (page.emulatesTouch && !page.isClosed()) {
      await emulateTouch(page.session).catch((cause: unknown) => {
        if (!closedWindow(cause) && !page.isClosed()) page.failTouchEmulation('window', touchEmulationError('window', cause));
      });
    }
  }
}

const MAX_CAPTURE_PIXELS = 16_384;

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

export async function withPixels(
  raw: WindowRead,
  snapshot: EngineSnapshot,
  { fullPage = false, scale = 'css' }: { readonly fullPage?: boolean; readonly scale?: 'css' | 'device' } = {},
): Promise<EngineSnapshot> {
  const shot = await inDocument(raw.window, raw.generation, () => capture(raw.window, scale, fullPage ? { fullPage: true } : undefined));
  const pixels: ObservationPixels = {
    data: new Uint8Array(shot.image),
    mediaType: 'image/png',
    ...(shot.logicalWidth === undefined ? {} : { logicalWidth: shot.logicalWidth }),
    ...(shot.scroll === undefined ? {} : { scroll: shot.scroll }),
  };
  return { ...snapshot, pixels };
}

export async function screenshotBytes(window: AppWindow, refused: () => string | undefined, region?: Region): Promise<Uint8Array<ArrayBuffer>> {
  const before = refused();
  if (before !== undefined) throw new ConfigurationError('POLICY_DENIED', before);
  const generation = window.page.generation;
  const { image } = await capture(window, 'device', region);
  if (window.page.generation !== generation) throw new ConfigurationError('POLICY_DENIED', 'the window loaded another document while the screenshot was taken, so the screenshot is withheld');
  const after = refused();
  if (after !== undefined) throw new ConfigurationError('POLICY_DENIED', after);
  return new Uint8Array(image);
}
