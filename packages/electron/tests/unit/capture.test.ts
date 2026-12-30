import { describe, expect, it } from 'vitest';
import { screenshotBytes } from '../../src/capture.ts';
import { PageTarget } from '../../src/page.ts';
import { answeringSession } from './helpers/session.ts';

const ANSWERS: Readonly<Record<string, object>> = {
  'Page.getFrameTree': { frameTree: { frame: { id: 'F' } } },
  'Page.createIsolatedWorld': { executionContextId: 1 },
  'Page.getLayoutMetrics': { cssContentSize: { width: 400, height: 800 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 400, zoom: 1 }, cssLayoutViewport: { pageX: 0, pageY: 0 } },
  'Runtime.evaluate': { result: { value: { count: 0, boxes: '', placed: true } } },
  'Page.captureScreenshot': { data: '' },
};

function windowWith(
  onCapture: (page: PageTarget) => void,
  { emulatesTouch = false, methods, refused = [] }: { readonly emulatesTouch?: boolean; readonly methods?: string[]; readonly refused?: readonly string[] } = {},
) {
  const page = new PageTarget('1', answeringSession((method) => {
    methods?.push(method);
    if (refused.includes(method)) {
      throw new Error(`${method}: Internal error`);
    }

    if (method === 'Page.captureScreenshot') {
      onCapture(page);
    }

    return ANSWERS[method] ?? {};
  }), 'file:///1.html', undefined, undefined, emulatesTouch);

  return { page, serial: 1 };
}

describe('screenshotBytes', () => {
  it('withholds the screenshot when a window loads another document during capture', async () => {
    const window = windowWith((page) => page.documentChanged());

    await expect(screenshotBytes(window)).rejects.toMatchObject({
      code: 'POLICY_DENIED',
      message: 'the window loaded another document while the screenshot was taken, so the screenshot is withheld',
    });
  });

  it('re-applies touch emulation after a full-page screenshot when touchscreen emulation is enabled', async () => {
    const fullPageMethods: string[] = [];
    const touchWindow = windowWith(() => undefined, { emulatesTouch: true, methods: fullPageMethods });
    await screenshotBytes(touchWindow, { fullPage: true });
    expect(fullPageMethods.lastIndexOf('Emulation.setTouchEmulationEnabled')).toBeGreaterThan(fullPageMethods.indexOf('Page.captureScreenshot'));

    const viewportMethods: string[] = [];
    const viewportWindow = windowWith(() => undefined, { emulatesTouch: true, methods: viewportMethods });
    await screenshotBytes(viewportWindow);
    expect(viewportMethods).not.toContain('Emulation.setTouchEmulationEnabled');

    const mouseMethods: string[] = [];
    const mouseWindow = windowWith(() => undefined, { emulatesTouch: false, methods: mouseMethods });
    await screenshotBytes(mouseWindow, { fullPage: true });
    expect(mouseMethods).not.toContain('Emulation.setTouchEmulationEnabled');
  });

  it('keeps a full-page screenshot when the window then refuses to emulate a touchscreen, and fails the window closed', async () => {
    const refusing = windowWith(() => undefined, { emulatesTouch: true, refused: ['Emulation.setTouchEmulationEnabled'] });
    await expect(screenshotBytes(refusing, { fullPage: true })).resolves.toBeInstanceOf(Uint8Array);
    expect(refusing.page.touchEmulationError).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('touchscreen emulation failed') });

    const failing = windowWith(() => undefined, { emulatesTouch: true, refused: ['Page.captureScreenshot', 'Emulation.setTouchEmulationEnabled'] });
    await expect(screenshotBytes(failing, { fullPage: true })).rejects.toThrow('Page.captureScreenshot: Internal error');
  });
});
