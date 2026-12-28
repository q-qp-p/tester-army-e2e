import { decodeSync, encodeSync } from '@swc/anyfiles-image';
import { assert, describe, expect, it } from 'vitest';
import { encodePng, windowImage, windowPng } from '../../src/png.ts';

function capture(width: number, height: number, window: { x: number; y: number; width: number; height: number }): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = x >= window.x && x < window.x + window.width && y >= window.y && y < window.y + window.height;
      const at = (y * width + x) * 4;
      data.set(inside ? [200, 200, 200, 255] : [0, 0, 0, 90], at);
    }
  }
  const png = encodeSync({ width, height, data }, { format: 'png' });
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
}

function pixel(image: { width: number; data: Uint8Array }, x: number, y: number): number[] {
  const at = (y * image.width + x) * 4;
  return [...image.data.subarray(at, at + 4)];
}

describe('windowImage', () => {
  it('crops the shadow off', async () => {
    const image = await windowImage(capture(30, 24, { x: 6, y: 3, width: 16, height: 10 }), { width: 16, height: 10 });
    expect(image).toMatchObject({ width: 16, height: 10 });
    expect(pixel(image!, 0, 0)).toEqual([200, 200, 200, 255]);
    expect(pixel(image!, 15, 9)).toEqual([200, 200, 200, 255]);
    expect((await encodePng(image!)).subarray(1, 4)).toEqual(new Uint8Array([0x50, 0x4e, 0x47]));
  });

  it('crops a window out of the outline macOS draws around it', async () => {
    const width = 844;
    const height = 708;
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = (y * width + x) * 4;
        const margin = x === 0 || y === 0 || x === width - 1 || y === height - 1;
        if (margin) continue;
        const outline = x === 1 || y === 1 || x === width - 2 || y === height - 2;
        data.set(outline ? [90, 90, 90, 255] : [200, 200, 200, 255], at);
      }
    }
    const png = encodeSync({ width, height, data }, { format: 'png' });
    const image = await windowImage(new Uint8Array(png.buffer, png.byteOffset, png.byteLength), { width: 840, height: 704 });
    expect(image).toMatchObject({ width: 840, height: 704 });
    expect(pixel(image!, 0, 0)).toEqual([200, 200, 200, 255]);
    expect(pixel(image!, 839, 703)).toEqual([200, 200, 200, 255]);
  });

  it('refuses a capture whose opaque box is larger by an odd amount, or by more than an outline, and crops the center of an even one', async () => {
    expect(await windowImage(capture(19, 12, { x: 0, y: 0, width: 19, height: 12 }), { width: 16, height: 10 })).toBeUndefined();
    expect(await windowImage(capture(36, 10, { x: 0, y: 0, width: 36, height: 10 }), { width: 16, height: 10 })).toBeUndefined();
    expect(await windowImage(capture(18, 14, { x: 0, y: 0, width: 18, height: 14 }), { width: 16, height: 10 })).toMatchObject({ width: 16, height: 10 });
  });

  it('refuses a capture whose window is not the size expected', async () => {
    expect(await windowImage(capture(30, 24, { x: 6, y: 3, width: 16, height: 10 }), { width: 40, height: 10 })).toBeUndefined();
  });

  it('windowPng returns raw bytes untouched when unclipped, and crops directly when clipped', async () => {
    const raw = capture(16, 10, { x: 0, y: 0, width: 16, height: 10 });
    const direct = await windowPng(raw, { width: 16, height: 10 });
    assert(direct.kind === 'ok', `expected a PNG, got ${direct.kind}`);
    expect(direct.data).toBe(raw);
    const clipped = await windowPng(raw, { width: 16, height: 10 }, { x: 2, y: 3, width: 6, height: 4 });
    assert(clipped.kind === 'ok', `expected a cropped PNG, got ${clipped.kind}`);
    expect(decodeSync(clipped.data)).toMatchObject({ width: 6, height: 4 });
    expect(await windowPng(raw, { width: 16, height: 10 }, { x: 50, y: 50, width: 4, height: 4 })).toEqual({ kind: 'outside' });
  });
});
