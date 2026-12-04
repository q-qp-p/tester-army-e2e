/** Sizing a screenshot for the model: the cap, the scale arithmetic, and masks that stay black. */

import { decodeSync, encodeSync } from '@swc/anyformat-image';
import { describe, expect, it } from 'vitest';
import type { ObservationPixels } from '@e2e-dev/core/lib/engine/surface';
import { downscalePixels } from '@e2e-dev/core/lib/agent/pixels';

/** A width by height PNG: white, with a black box at the given rect. */
function picture(width: number, height: number, box: { x: number; y: number; w: number; h: number }): ObservationPixels {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const inBox = x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
      rgba[at] = rgba[at + 1] = rgba[at + 2] = inBox ? 0 : 255;
      rgba[at + 3] = 255;
    }
  }
  return { data: new Uint8Array(encodeSync({ width, height, data: rgba }, { format: 'png' })), mediaType: 'image/png', width, height, scale: 1 };
}

/** The color of one pixel of a downscaled screenshot, which the runner writes as RGBA. */
function pixelAt(pixels: ObservationPixels, x: number, y: number): number[] {
  const { width, data, info } = decodeSync(pixels.data, { formats: ['png'] });
  if (info.format !== 'png' || info.colorType !== 'rgba' || info.bitDepth !== 8) throw new Error('expected an 8-bit RGBA PNG');
  const at = (y * width + x) * 4;
  return [...data.subarray(at, at + 3)];
}

describe('downscalePixels', () => {
  it('returns the input untouched when the long side already fits', async () => {
    const shot = picture(640, 360, { x: 0, y: 0, w: 10, h: 10 });
    expect(await downscalePixels(shot, 640)).toBe(shot);
    expect(await downscalePixels(shot, 0)).toBe(shot);
  });

  it('caps the long side, keeps the aspect, and scales the image-to-viewport ratio with it', async () => {
    const shot = picture(1280, 720, { x: 0, y: 0, w: 10, h: 10 });
    const small = await downscalePixels(shot, 640);
    expect([small.width, small.height]).toEqual([640, 360]);
    expect(small.scale).toBeCloseTo(0.5);
    expect(small.data.byteLength).toBeLessThan(shot.data.byteLength);
    // A device capture at 3x keeps its ratio meaning: image pixels per CSS pixel.
    const device = { ...picture(390, 844, { x: 0, y: 0, w: 10, h: 10 }), scale: 3 };
    const capped = await downscalePixels(device, 422);
    expect(capped.height).toBe(422);
    expect(capped.scale).toBeCloseTo(3 * (capped.width / 390));
  });

  it('keeps a masked region black after resampling, and the surroundings white', async () => {
    const shot = picture(1280, 720, { x: 200, y: 200, w: 400, h: 200 });
    const small = await downscalePixels(shot, 640);
    expect(pixelAt(small, 200, 150)).toEqual([0, 0, 0]);
    expect(pixelAt(small, 50, 50)).toEqual([255, 255, 255]);
  });
});
