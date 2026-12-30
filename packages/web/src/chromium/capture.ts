import { CallBudget, EngineError, raceAbort, TestError, withTimeout, type EngineCall, type EngineScreenshotOptions, type ObservationPixels, type ScreenshotScale } from '@e2e-dev/core/engine';
import { placeMasks, removeMasks } from '@e2e-dev/dom';
import { stale, translateCdpError } from './errors.ts';
import { withOwnBuiltins } from './own-builtins.ts';
import type { CdpPage } from './page.ts';

const PIXEL_CAPTURE_TIMEOUT_MS = 10_000;

const FRAME_TIMEOUT_MS = 2_000;

const FONTS_TIMEOUT_MS = 5_000;

interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly x: number;
  readonly y: number;
  readonly ratio: number;
}

const HOLD_STILL = `(() => {
  const viewport = { width: innerWidth, height: innerHeight, x: scrollX, y: scrollY, ratio: devicePixelRatio };
  try {
    if (document.documentElement !== null) (${placeMasks.toString()})();
  } catch {}
  return viewport;
})()`;

const LET_GO = `(${removeMasks.toString()})()`;

interface Region {
  readonly fullPage: boolean;
  readonly clip?: EngineScreenshotOptions['clip'];
}

interface Shot {
  readonly image: Uint8Array<ArrayBuffer>;
  readonly logicalWidth: number;
  readonly ratio: number;
  readonly scroll?: { readonly x: number; readonly y: number };
}

const turns = new WeakMap<CdpPage, Promise<unknown>>();

function inTurn<T>(page: CdpPage, budget: CallBudget, work: () => Promise<T>): Promise<T> {
  const turn = (turns.get(page) ?? Promise.resolve()).then(() => {
    budget.check();
    return work();
  });
  turns.set(page, turn.catch(() => undefined));
  return turn;
}

function busy(): EngineError {
  return new EngineError('OPERATION_TIMEOUT', 'the screenshot timed out: the page was too busy to hold still for it', { retryable: false });
}

function inFrame<T>(page: CdpPage, frameId: string, source: string, timeoutMs: number): Promise<T> {
  return withTimeout(page.evaluateEngineWorld<T>(frameId, withOwnBuiltins(source)), Math.max(1, timeoutMs), busy);
}

const FONTS_SETTLED = `(async () => {
  const fonts = document.fonts;
  const loading = () => {
    document.documentElement?.getBoundingClientRect();
    return [...fonts].filter((face) => face.status === 'loading');
  };
  const loaded = async () => {
    for (let faces = loading(); faces.length > 0; faces = loading()) {
      await Promise.all(faces.map((face) => face.loaded.catch(() => undefined)));
    }
  };
  await Promise.race([fonts.ready, loaded()]);
})()`;

const FONTS_LOADING = `(() => {
  document.documentElement?.getBoundingClientRect();
  return [...document.fonts].some((face) => face.status === 'loading');
})()`;

function fontsTimedOut(): EngineError {
  return new EngineError('OPERATION_TIMEOUT', "the screenshot timed out waiting for the page's web fonts to load", { retryable: false });
}

function childFrames(page: CdpPage): string[] {
  return page.frames()
    .filter((frame) => frame.frameId !== page.mainFrame && frame.mainWorldId !== undefined && !page.sessionCrashed(frame.session) && !page.setupFailed(frame.frameId))
    .map((frame) => frame.frameId);
}

async function frameFontsLoaded(page: CdpPage, frameId: string, probeMs: number, waitMs: number): Promise<void> {
  if (!await inFrame<boolean>(page, frameId, FONTS_LOADING, probeMs).catch(() => false)) return;
  await page.nonStallingEvaluate(frameId, `Promise.race([${FONTS_SETTLED}, new Promise((resolve) => setTimeout(resolve, ${Math.ceil(waitMs)}))]).then(() => undefined)`);
}

async function settleFonts(page: CdpPage, budget: CallBudget, wholeTimeout: boolean): Promise<void> {
  const probeMs = Math.min(FRAME_TIMEOUT_MS, budget.deadline.remaining() / 2);
  const childMs = Math.max(1, Math.min(FONTS_TIMEOUT_MS, budget.deadline.remaining() / 2));
  const ready = Promise.all([
    page.nonStallingEvaluate(page.mainFrame, FONTS_SETTLED).catch(() => undefined),
    ...childFrames(page).map((frameId) => withTimeout(frameFontsLoaded(page, frameId, probeMs, childMs), childMs, busy).catch(() => undefined)),
  ]);
  if (wholeTimeout) {
    await withTimeout(raceAbort(ready, budget.call.signal, 'screenshot fonts'), Math.max(1, budget.waits.remaining()), fontsTimedOut);
    return;
  }
  const timeoutMs = Math.min(FONTS_TIMEOUT_MS, budget.deadline.remaining() / 2);
  if (timeoutMs < 1) return;
  await withTimeout(raceAbort(ready, budget.call.signal, 'screenshot fonts'), timeoutMs, busy).catch(() => undefined);
}

async function captureStill(page: CdpPage, region: Region, scale: 'css' | 'device', budget: CallBudget, wholeFontWait: boolean): Promise<Shot & { readonly generation: number }> {
  const generation = page.generation;
  const loader = page.frame(page.mainFrame)?.loaderId;
  await settleFonts(page, budget, wholeFontWait);
  budget.check();
  if (page.generation !== generation) throw stale('the page loaded another document while the screenshot waited for its fonts');
  const { signal } = budget.call;
  const children = childFrames(page);
  const childMs = Math.min(FRAME_TIMEOUT_MS, budget.deadline.remaining() / 2);
  const main = inFrame<Viewport>(page, page.mainFrame, HOLD_STILL, budget.deadline.remaining());
  const held = Promise.all(children.map((frameId) => inFrame(page, frameId, HOLD_STILL, childMs).then(() => true, () => false)));
  const shotAbort = new AbortController();
  try {
    const [viewport] = await raceAbort(Promise.all([main, held]), signal, 'screenshot');
    budget.check();
    const taking = takeShot(page, region, scale, viewport, shotAbort.signal);
    taking.catch(() => undefined);
    const timeoutMs = Math.max(1, budget.deadline.remaining());
    const replaced = loader === undefined
      ? new Promise<never>(() => undefined)
      : page.waitForLoadState('commit', timeoutMs, shotAbort.signal, loader).then(
        () => Promise.reject(stale('the page loaded another document while the screenshot was taken')),
        () => new Promise<never>(() => undefined),
      );
    const shot = await withTimeout(raceAbort(Promise.race([taking, replaced]), signal, 'screenshot'), timeoutMs, () => new EngineError('OPERATION_TIMEOUT', `the screenshot timed out after ${timeoutMs}ms`, { retryable: false }));
    return { ...shot, generation };
  } finally {
    shotAbort.abort();
    const letGo = (frameId: string): Promise<unknown> => inFrame(page, frameId, LET_GO, FRAME_TIMEOUT_MS).catch(() => undefined);
    const released = [page.mainFrame, ...children].map(letGo);
    const answered = await held;
    await Promise.all(released.filter((_, index) => index === 0 || answered[index - 1] === true));
  }
}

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

async function takeShot(page: CdpPage, region: Region, scale: 'css' | 'device', viewport: Viewport, signal: AbortSignal): Promise<Shot> {
  const { session } = page;
  const ratio = viewport.ratio > 0 ? viewport.ratio : 1;
  if (!region.fullPage) {
    const clip = scale === 'css' && ratio !== 1 ? { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height, scale: 1 / ratio } : undefined;
    const { data } = await session.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, ...(clip === undefined ? {} : { clip }) });
    return { image: Buffer.from(data, 'base64'), logicalWidth: viewport.width, ratio };
  }
  const metrics = await session.send('Page.getLayoutMetrics');
  if (signal.aborted) throw new EngineError('OPERATION_TIMEOUT', 'the screenshot ended before capture started', { retryable: false });
  const zoom = metrics.cssVisualViewport.zoom ?? 1;
  const { cssVisualViewport: visual, cssLayoutViewport: layout, cssContentSize: content } = metrics;
  const extent = content.width - visual.clientWidth;
  const scrolled = { x: layout.pageX - visual.pageX >= 1 ? visual.pageX + extent : visual.pageX, y: visual.pageY };
  const whole = { x: 0, y: 0, width: Math.ceil(content.width), height: Math.ceil(content.height) };
  let kept = whole;
  if (region.clip !== undefined) {
    const inside = overlap(region.clip, whole);
    const { x, y, width, height } = region.clip;
    if (inside === undefined) throw new TestError('INVALID_ARGUMENT', `screenshot clip { x: ${x}, y: ${y}, width: ${width}, height: ${height} } is outside the page`);
    kept = inside;
  }
  const clip = { x: kept.x * zoom, y: kept.y * zoom, width: kept.width * zoom, height: kept.height * zoom, scale: scale === 'css' ? 1 / ratio : 1 };
  let data: string;
  try {
    ({ data } = await session.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip, captureBeyondViewport: true }));
  } catch (cause) {
    await page.restoreTouchEmulation().catch(() => undefined);
    throw cause;
  }
  await page.restoreTouchEmulation();
  return { image: Buffer.from(data, 'base64'), logicalWidth: kept.width, ratio, scroll: scrolled };
}

export interface PixelCapture {
  readonly pixels: ObservationPixels;
  readonly generation: number;
}

export function capturePixels(
  page: CdpPage,
  call: EngineCall,
  {
    fullPage = false,
    scale = 'css',
    deviceScaleFactor,
  }: { readonly fullPage?: boolean; readonly scale?: ScreenshotScale; readonly deviceScaleFactor?: number | undefined } = {},
): Promise<PixelCapture> {
  const budget = new CallBudget({ ...call, timeoutMs: Math.max(1, Math.min(call.timeoutMs, PIXEL_CAPTURE_TIMEOUT_MS)) }, 'observation screenshot', translateCdpError);
  return budget.run(async () => {
    const shot = await inTurn(page, budget, () => captureStill(page, { fullPage }, scale, budget, false));
    return {
      pixels: {
        data: shot.image,
        mediaType: 'image/png',
        ...(fullPage
          ? { scale: scale === 'device' ? (deviceScaleFactor ?? shot.ratio) : 1, scroll: shot.scroll ?? { x: 0, y: 0 } }
          : { logicalWidth: shot.logicalWidth }),
      },
      generation: shot.generation,
    };
  });
}

export function captureScreenshot(page: CdpPage, options: EngineScreenshotOptions, call: EngineCall): Promise<Blob> {
  const budget = new CallBudget(call, 'screenshot', translateCdpError);
  return budget.run(async () => {
    const region: Region = { fullPage: options.fullPage === true || options.clip !== undefined, ...(options.clip === undefined ? {} : { clip: options.clip }) };
    const { image } = await inTurn(page, budget, () => captureStill(page, region, 'device', budget, true));
    return new Blob([image], { type: 'image/png' });
  });
}
