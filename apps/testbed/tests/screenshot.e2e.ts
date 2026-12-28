/**
 * Adapted from microsoft/playwright tests/page/page-screenshot.spec.ts at v1.64.1.
 * Copyright Microsoft Corporation. Licensed under the Apache License 2.0 (see ../app/playwright/LICENSE).
 * Rewritten against the e2e public API: `page.screenshot()` is `screen.screenshot()`, read back with
 * @swc/anyfiles-image, and a `mask` is the `toHaveScreenshot` option, compared against the same viewport with
 * boxes of the mask color painted over the masked elements. Playwright's golden images belong to
 * its own renderer setup, so a golden comparison becomes a check of the pixels it shows: a clip
 * against the same box cut from a viewport screenshot, a full page against the viewport scrolled
 * to each part of it.
 */

import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { test, type WebContext, type WebScreen } from '@e2e-dev/web';
import { expect, type ScreenScreenshotOptions } from 'e2e';
import { decodeSync } from '@swc/anyfiles-image';
import { content, CROSS, PREFIX } from './helpers.ts';

const stored = new Set<string>();

interface MaskTarget {
  readonly frame?: string;
  readonly selector: string;
  readonly index: number;
}

interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

function readPng(file: string): Rgba {
  const { width, height, data, info } = decodeSync(readFileSync(file), { formats: ['png'] });
  if (info.format !== 'png' || (info.colorType !== 'rgb' && info.colorType !== 'rgba')) throw new Error(`${file} is neither an RGB nor an RGBA PNG`);
  return { width, height, data };
}

function rgb(png: Rgba, x: number, y: number): [number, number, number] {
  const offset = (y * png.width + x) * 4;
  return [png.data[offset]!, png.data[offset + 1]!, png.data[offset + 2]!];
}

function near(actual: readonly number[], expected: readonly number[], slack = 3): boolean {
  return actual.every((value, index) => Math.abs(value - expected[index]!) <= slack);
}

function crop(png: Rgba, box: { x: number; y: number; width: number; height: number }): Buffer {
  const left = Math.floor(box.x);
  const top = Math.floor(box.y);
  const right = Math.ceil(box.x + box.width);
  const bottom = Math.ceil(box.y + box.height);
  const rows: Uint8Array[] = [];
  for (let y = top; y < bottom; y++) rows.push(png.data.subarray((y * png.width + left) * 4, (y * png.width + right) * 4));
  return Buffer.concat(rows);
}

function storedPath(name: string): string {
  return path.join(import.meta.dirname, 'screenshot.e2e.ts-snapshots', `${name}-web-${process.platform}.png`);
}

async function storeMaskedReference(context: WebContext, screen: WebScreen, name: string, targets: readonly MaskTarget[], color = '#ff00ff', region: ScreenScreenshotOptions = {}): Promise<void> {
  await screen.evaluate(`({ targets, color }) => {
    for (const { frame, selector, index } of targets) {
      const host = frame === undefined ? undefined : document.querySelector(frame);
      const origin = host === undefined ? { left: 0, top: 0 } : host.getBoundingClientRect();
      const offset = host === undefined ? { left: 0, top: 0 } : { left: host.clientLeft, top: host.clientTop };
      const element = (host === undefined ? document : host.contentDocument).querySelectorAll(selector)[index];
      const rect = element.getBoundingClientRect();
      const box = document.createElement('div');
      box.setAttribute('data-test-mask', '');
      box.style.cssText = 'position: fixed; z-index: 2147483647; pointer-events: none; margin: 0; border: 0; padding: 0;';
      box.style.left = (origin.left + offset.left + rect.left) + 'px';
      box.style.top = (origin.top + offset.top + rect.top) + 'px';
      box.style.width = rect.width + 'px';
      box.style.height = rect.height + 'px';
      box.style.background = color;
      document.documentElement.appendChild(box);
    }
  }`, { targets: targets.map((target) => ({ ...target })), color });
  await storeReference(screen, name, region);
  await screen.evaluate("() => { for (const box of document.querySelectorAll('[data-test-mask]')) box.remove(); }");
}

async function storeReference(screen: WebScreen, name: string, region: ScreenScreenshotOptions = {}): Promise<void> {
  const file = storedPath(name);
  mkdirSync(path.dirname(file), { recursive: true });
  stored.add(file);
  copyFileSync(await screen.screenshot(name, region), file);
}

async function attachFrame(context: WebContext, id: string, url: string): Promise<void> {
  await context.screen.evaluate(`async ({ id, url }) => {
    const frame = document.createElement('iframe');
    frame.src = url;
    frame.id = id;
    document.body.appendChild(frame);
    await new Promise((x) => (frame.onload = x));
  }`, { id, url });
}

async function addStyleTag(context: WebContext, css: string): Promise<void> {
  await context.screen.evaluate("(css) => { const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style); }", css);
}

test.afterEach(() => {
  for (const file of stored) rmSync(file, { force: true });
  stored.clear();
});

test.describe('page screenshot', { platforms: ['web'], tags: ['playwright'] }, () => {
  test('should work', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const screenshot = readPng(await screen.screenshot());
    expect([screenshot.width, screenshot.height]).toEqual([500, 500]);
    expect(rgb(screenshot, 0, 0)).toEqual([169, 169, 169]);
    expect(near(rgb(screenshot, 3, 3), [255, 204, 204])).toBe(true);
    expect(near(rgb(screenshot, 453, 453), [255, 204, 207])).toBe(true);
  });

  test('should not capture blinking caret by default', async ({ screen }) => {
    await screen.navigate(content(`
      <link rel=stylesheet href="${CROSS}/injectedstyle.css">
      <style>
        div {
          caret-color: #000 !important;
        }
      </style>
      <div contenteditable="true"></div>
    `));
    const div = screen.locator('div');
    await div.pressSequentially('foo bar');
    const box = (await div.boundingBox())!;
    const screenshot = crop(readPng(await screen.screenshot()), box);
    for (let i = 0; i < 10; ++i) {
      await new Promise((x) => setTimeout(x, 150));
      const newScreenshot = crop(readPng(await screen.screenshot()), box);
      expect(newScreenshot.equals(screenshot)).toBe(true);
    }
  });

  test('should capture blinking caret in shadow dom', async ({ screen }) => {
    await screen.navigate('/empty.html');
    await screen.evaluate(`() => {
      class CustomElementContainer extends HTMLElement {
        #shadowRoot;
        constructor() {
          super();
          this.#shadowRoot = this.attachShadow({ mode: 'open' });
          this.#shadowRoot.innerHTML = '<custom-element-input-wrapper><input type="text"/></custom-element-input-wrapper>';
        }
      }
      class CustomElementInputWrapper extends HTMLElement {
        #shadowRoot;
        constructor() {
          super();
          this.#shadowRoot = this.attachShadow({ mode: 'open' });
          this.#shadowRoot.innerHTML = '<style>:host { all: initial; }</style><slot/>';
        }
      }
      customElements.define('custom-element-input-wrapper', CustomElementInputWrapper);
      customElements.define('custom-element-container', CustomElementContainer);

      const container = document.createElement('custom-element-container');
      document.body.appendChild(container);
    }`);

    const input = screen.locator('input');
    await input.focus();

    const box = (await input.boundingBox())!;
    const screenshot = crop(readPng(await screen.screenshot()), box);
    let hasDifferentScreenshots = false;
    for (let i = 0; !hasDifferentScreenshots && i < 10; ++i) {
      await new Promise((x) => setTimeout(x, 150));
      const newScreenshot = crop(readPng(await screen.screenshot()), box);
      hasDifferentScreenshots = !newScreenshot.equals(screenshot);
    }
    expect(hasDifferentScreenshots).toBe(false);
  });

  test('should work for canvas', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/screenshots/canvas.html');
    const screenshot = readPng(await screen.screenshot());
    expect(rgb(screenshot, 8 + 30, 8 + 30)).toEqual([0, 0, 0]);
    expect(rgb(screenshot, 8 + 120, 8 + 120)).toEqual([0, 0, 0]);
    expect(rgb(screenshot, 8 + 60, 8 + 60)).toEqual([255, 255, 255]);
    expect(rgb(screenshot, 8 + 75, 8 + 75)).toEqual([255, 255, 255]);
    expect(rgb(screenshot, 8 + 140, 8 + 140)).toEqual([255, 255, 255]);
  });

  test('should capture canvas changes', async ({ screen }) => {
    await screen.navigate(content('<canvas></canvas>'));
    await screen.evaluate(`() => {
      const canvas = document.querySelector('canvas');
      canvas.width = 600;
      canvas.height = 600;
    }`);

    async function addLine(step: number): Promise<void> {
      await screen.evaluate(`(n) => {
        const canvas = document.querySelector('canvas');
        const ctx = canvas.getContext('2d');
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, n * 100);
        ctx.lineTo(300, n * 100);
        ctx.stroke();
      }`, step);
    }

    function hasLine(screenshot: Rgba, step: number): boolean {
      const y = 8 + step * 100;
      return [y - 1, y].some((row) => row >= 8 && rgb(screenshot, 8 + 150, row)[0] < 200);
    }

    for (let i = 0; i < 3; i++) {
      await addLine(i);
      await new Promise((f) => setTimeout(f, 100));
      const screenshot = readPng(await screen.screenshot());
      for (let step = 0; step < 3; step++) expect(hasLine(screenshot, step)).toBe(step <= i);
    }
  });

  test('should work for translateZ', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/screenshots/translateZ.html');
    const screenshot = readPng(await screen.screenshot());
    expect(rgb(screenshot, 120, 120)).toEqual([255, 0, 0]);
    expect(rgb(screenshot, 175, 175)).toEqual([0, 128, 0]);
    expect(rgb(screenshot, 230, 230)).toEqual([0, 128, 0]);
    expect(rgb(screenshot, 300, 300)).toEqual([255, 255, 255]);
  });

  test('should work while navigating', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/redirectloop1.html');
    for (let i = 0; i < 10; i++) {
      const screenshot = readPng(await screen.screenshot());
      expect([screenshot.width, screenshot.height]).toEqual([500, 500]);
    }
  });

  test('should work with iframe in shadow', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid-iframe-in-shadow.html');
    await expect(screen.frameLocator('iframe').locator('div').first()).toBeVisible();
    const screenshot = readPng(await screen.screenshot());
    expect(near(rgb(screenshot, 3, 3), [255, 204, 204])).toBe(true);
    expect(rgb(screenshot, 400, 400)).toEqual([255, 255, 255]);
  });

  test('should not issue resize event', async ({ screen }) => {
    await screen.navigate('/grid.html');
    await screen.evaluate("() => { window.__resized = false; window.addEventListener('resize', () => { window.__resized = true; }); }");
    await screen.screenshot();
    expect(await screen.evaluate('window.__resized')).toBe(false);
  });

  test('should work with Array deleted', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    await screen.evaluate('() => { delete window.Array; }');
    const screenshot = readPng(await screen.screenshot());
    expect([screenshot.width, screenshot.height]).toEqual([500, 500]);
    expect(near(rgb(screenshot, 3, 3), [255, 204, 204])).toBe(true);
  });

  test('should clip rect', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const clip = { x: 50, y: 100, width: 150, height: 100 };
    const screenshot = readPng(await screen.screenshot({ clip }));
    expect([screenshot.width, screenshot.height]).toEqual([150, 100]);
    expect(crop(screenshot, { x: 0, y: 0, width: 150, height: 100 }).equals(crop(readPng(await screen.screenshot()), clip))).toBe(true);
  });

  test('should clip rect with fullPage', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const clip = { x: 50, y: 100, width: 150, height: 100 };
    const unscrolled = crop(readPng(await screen.screenshot()), clip);
    await screen.evaluate('() => window.scrollBy(150, 200)');
    const screenshot = readPng(await screen.screenshot({ fullPage: true, clip }));
    expect([screenshot.width, screenshot.height]).toEqual([150, 100]);
    expect(crop(screenshot, { x: 0, y: 0, width: 150, height: 100 }).equals(unscrolled)).toBe(true);
  });

  test('should clip elements to the viewport', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const screenshot = readPng(await screen.screenshot({ clip: { x: 50, y: 450, width: 1000, height: 100 } }));
    expect([screenshot.width, screenshot.height]).toEqual([450, 50]);
    const inside = { x: 50, y: 450, width: 450, height: 50 };
    expect(crop(screenshot, { x: 0, y: 0, width: 450, height: 50 }).equals(crop(readPng(await screen.screenshot()), inside))).toBe(true);
  });

  test('should throw on clip outside the viewport', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const error = await screen.screenshot({ clip: { x: 50, y: 650, width: 100, height: 100 } }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((error as Error).message).toContain('is outside the 500x500 viewport');
  });

  test('should throw on a negative clip size', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const error = await screen.screenshot({ clip: { x: 50, y: 50, width: -100, height: 100 } }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((error as Error).message).toContain('with a width and height above 0, got -100x100');
  });

  test('should run in parallel', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const screenshots: Rgba[] = [];
    for (let i = 0; i < 3; ++i) screenshots.push(readPng(await screen.screenshot({ clip: { x: 50 * i, y: 0, width: 50, height: 50 } })));
    const viewport = readPng(await screen.screenshot());
    for (const [i, screenshot] of screenshots.entries()) {
      expect(crop(screenshot, { x: 0, y: 0, width: 50, height: 50 }).equals(crop(viewport, { x: 50 * i, y: 0, width: 50, height: 50 }))).toBe(true);
    }
  });

  test('should take fullPage screenshots', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const height = Number(await screen.evaluate('() => document.documentElement.scrollHeight'));
    expect(height).toBeGreaterThan(500);
    const screenshot = readPng(await screen.screenshot({ fullPage: true }));
    expect([screenshot.width, screenshot.height]).toEqual([500, height]);
    for (const top of [0, height - 500]) {
      await screen.evaluate(`() => window.scrollTo(0, ${top})`);
      const shown = { x: 0, y: top, width: 500, height: 500 };
      expect(crop(screenshot, shown).equals(crop(readPng(await screen.screenshot()), { ...shown, y: 0 }))).toBe(true);
    }
  });

  test('should restore viewport after fullPage screenshot', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    await screen.screenshot({ fullPage: true });
    expect(await screen.evaluate('() => [window.innerWidth, window.innerHeight]')).toEqual([500, 500]);
  });

  test.describe('mask option', () => {
    test('should work', async ({ context, screen }) => {
      await context.setViewport({ width: 500, height: 500 });
      await screen.navigate('/grid.html');
      await storeMaskedReference(context, screen, 'mask-should-work', [{ selector: 'div', index: 5 }]);
      await expect(screen).toHaveScreenshot('mask-should-work', {
        mask: [screen.locator('div').nth(5)],
      });
    });

    test('should work with locator', async ({ screen, context }) => {
      await context.setViewport({ width: 500, height: 500 });
      await screen.navigate('/grid.html');
      const bodyLocator = screen.locator('body');
      const body = await bodyLocator.boundingBox();
      await storeMaskedReference(context, screen, 'mask-should-work-with-locator', [{ selector: 'div', index: 5 }], '#ff00ff', { fullPage: true, clip: body! });
      await expect(bodyLocator).toHaveScreenshot('mask-should-work-with-locator', {
        mask: [screen.locator('div').nth(5)],
      });
    });

    test('should mask multiple elements', async ({ context, screen }) => {
      await context.setViewport({ width: 500, height: 500 });
      await screen.navigate('/grid.html');
      await storeMaskedReference(context, screen, 'should-mask-multiple-elements', [{ selector: 'div', index: 5 }, { selector: 'div', index: 12 }]);
      await expect(screen).toHaveScreenshot('should-mask-multiple-elements', {
        mask: [
          screen.locator('div').nth(5),
          screen.locator('div').nth(12),
        ],
      });
    });

    test('should mask inside iframe', async ({ context, screen }) => {
      await context.setViewport({ width: 500, height: 500 });
      await screen.navigate('/grid.html');
      await attachFrame(context, 'frame1', `${PREFIX}/grid.html`);
      await addStyleTag(context, 'iframe { border: none; }');
      await storeMaskedReference(context, screen, 'should-mask-inside-iframe', [{ selector: 'div', index: 5 }, { frame: '#frame1', selector: 'div', index: 12 }]);
      await expect(screen).toHaveScreenshot('should-mask-inside-iframe', {
        mask: [
          screen.locator('div').nth(5),
          screen.frameLocator('#frame1').locator('div').nth(12),
        ],
      });
    });

    test('should mask in parallel', async ({ context, screen }) => {
      await context.setViewport({ width: 500, height: 500 });
      await screen.navigate('/empty.html');
      await attachFrame(context, 'frame1', `${PREFIX}/grid.html`);
      await attachFrame(context, 'frame2', `${PREFIX}/grid.html`);
      await addStyleTag(context, 'iframe { border: none; }');
      await storeMaskedReference(context, screen, 'should-mask-in-parallel-1', [{ frame: '#frame1', selector: 'div', index: 1 }]);
      await storeMaskedReference(context, screen, 'should-mask-in-parallel-2', [{ frame: '#frame2', selector: 'div', index: 3 }]);
      const results = await Promise.allSettled([
        expect(screen).toHaveScreenshot('should-mask-in-parallel-1', {
          mask: [screen.frameLocator('#frame1').locator('div').nth(1)],
        }),
        expect(screen).toHaveScreenshot('should-mask-in-parallel-2', {
          mask: [screen.frameLocator('#frame2').locator('div').nth(3)],
        }),
      ]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    });

    test('should remove mask after screenshot', async ({ context, screen }) => {
      await context.setViewport({ width: 500, height: 500 });
      await screen.navigate('/grid.html');
      const screenshot1 = readFileSync(await screen.screenshot());
      await storeMaskedReference(context, screen, 'should-remove-mask-after-screenshot', [{ selector: 'div', index: 1 }]);
      await expect(screen).toHaveScreenshot('should-remove-mask-after-screenshot', {
        mask: [screen.locator('div').nth(1)],
      });
      const screenshot2 = readFileSync(await screen.screenshot());
      expect(screenshot1.equals(screenshot2)).toBe(true);
    });

    test('should work when subframe has stalled navigation', async ({ context, screen }) => {
      let routed!: () => void;
      const routeReady = new Promise<void>((f) => (routed = f));
      let release!: () => void;
      const released = new Promise<void>((f) => (release = f));
      await context.route('**/subframe.html', async (route) => {
        routed();
        await released;
        await route.fulfill({ body: '' });
      });

      await screen.navigate(content('<iframe></iframe>'));
      await storeReference(screen, 'mask-stalled-subframe');
      await screen.navigate(content(`<iframe src='/subframe.html'></iframe>`), { waitUntil: 'domcontentloaded' });
      await routeReady;

      await expect(screen).toHaveScreenshot('mask-stalled-subframe', { mask: [screen.locator('non-existent')] });
      release();
      await expect(screen.frameLocator('iframe').locator('body')).toBeAttached();
    });

    test('should work when subframe used document.open after a weird url', async ({ screen }) => {
      await screen.navigate('/empty.html');
      await screen.evaluate(`() => {
        const iframe = document.createElement('iframe');
        iframe.src = 'javascript:hi';
        document.body.appendChild(iframe);
        iframe.contentDocument.open();
        iframe.contentDocument.write('Hello');
        iframe.contentDocument.close();
      }`);
      await storeReference(screen, 'mask-document-open');
      await expect(screen).toHaveScreenshot('mask-document-open', { mask: [screen.locator('non-existent')] });
    });

    test('should work when mask color is not pink #F0F', async ({ context, screen }) => {
      await context.setViewport({ width: 500, height: 500 });
      await screen.navigate('/grid.html');
      await storeMaskedReference(context, screen, 'mask-color-should-work', [{ selector: 'div', index: 5 }], '#00ff00');
      await expect(screen).toHaveScreenshot('mask-color-should-work', {
        mask: [screen.locator('div').nth(5)],
        maskColor: '#00FF00',
      });
    });
  });
});

test.describe('full page screenshot', { platforms: ['web'] }, () => {
  test('captures content below the viewport', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate(content(`
      <style>body { margin: 0; } .below { position: absolute; top: 900px; left: 0; width: 200px; height: 40px; background: #00ff00; }</style>
      <div style="height: 1200px;"></div>
      <div class="below"></div>
    `));
    const screenshot = readPng(await screen.screenshot({ fullPage: true }));
    expect(screenshot.height).toBe(1200);
    expect(rgb(screenshot, 150, 920)).toEqual([0, 255, 0]);
    expect(rgb(screenshot, 100, 960)).toEqual([255, 255, 255]);
  });

  test('compares the whole page, masks where they sit on it however far it is scrolled', async ({ context, screen }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    await screen.evaluate(`() => {
      for (const index of [5, 144]) {
        const rect = document.querySelectorAll('.box')[index].getBoundingClientRect();
        const box = document.createElement('div');
        box.setAttribute('data-test-mask', '');
        box.style.cssText = 'position: absolute; z-index: 2147483647; background: #ff00ff;';
        box.style.left = (rect.left + window.scrollX) + 'px';
        box.style.top = (rect.top + window.scrollY) + 'px';
        box.style.width = rect.width + 'px';
        box.style.height = rect.height + 'px';
        document.documentElement.appendChild(box);
      }
    }`);
    const file = storedPath('full-page-masks');
    mkdirSync(path.dirname(file), { recursive: true });
    stored.add(file);
    copyFileSync(await screen.screenshot({ fullPage: true }), file);
    await screen.evaluate("() => { for (const box of document.querySelectorAll('[data-test-mask]')) box.remove(); }");
    await screen.evaluate('() => window.scrollTo(0, 300)');
    await expect(screen).toHaveScreenshot('full-page-masks', {
      fullPage: true,
      mask: [screen.locator('.box').nth(5), screen.locator('.box').nth(144)],
    });
  });

  test('refuses a clip past the end of the page', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const error = await screen.screenshot({ fullPage: true, clip: { x: 0, y: 100_000, width: 10, height: 10 } }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((error as Error).message).toContain('is outside the page');
  });

  test('compares a clip of the page below the viewport', async ({ context, screen }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const clip = { x: 50, y: 700, width: 200, height: 100 };
    const file = storedPath('full-page-clip');
    mkdirSync(path.dirname(file), { recursive: true });
    stored.add(file);
    copyFileSync(await screen.screenshot({ fullPage: true, clip }), file);
    await expect(screen).toHaveScreenshot('full-page-clip', { fullPage: true, clip });
    expect(await screen.evaluate('() => window.scrollY')).toBe(0);
  });
});

test('should capture css box-shadow', { platforms: ['web'], tags: ['playwright'] }, async ({ screen }) => {
  await screen.navigate(content(`<div style="box-shadow: red 10px 10px 10px; width: 50px; height: 50px;"></div>`));
  const screenshot = readPng(await screen.screenshot());
  expect(rgb(screenshot, 30, 30)).toEqual([255, 255, 255]);
  expect(rgb(screenshot, 62, 40)[0]).toBe(255);
  expect(rgb(screenshot, 62, 40)[1]).toBeLessThan(200);
  expect(rgb(screenshot, 100, 100)).toEqual([255, 255, 255]);
});

test.describe('locator screenshot', { platforms: ['web'] }, () => {
  test('captures the match and nothing around it', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const box = screen.locator('.box').nth(13);
    const rect = (await box.boundingBox())!;
    const shot = readPng(await box.screenshot('box'));
    expect([shot.width, shot.height]).toEqual([50, 50]);
    expect(crop(shot, { x: 0, y: 0, width: 50, height: 50 }).equals(crop(readPng(await screen.screenshot()), rect))).toBe(true);
  });

  test('scrolls a match below the viewport into view first', async ({ screen, context }) => {
    await context.setViewport({ width: 500, height: 500 });
    await screen.navigate('/grid.html');
    const last = screen.locator('.box').last();
    const shot = readPng(await last.screenshot());
    expect([shot.width, shot.height]).toEqual([50, 50]);
    expect(await screen.evaluate('() => window.scrollY')).toBeGreaterThan(0);
    expect(crop(shot, { x: 0, y: 0, width: 50, height: 50 }).equals(crop(readPng(await screen.screenshot()), (await last.boundingBox())!))).toBe(true);
  });
});
