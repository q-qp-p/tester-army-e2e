import { describe, expect, it } from 'vitest';
import { maskPng } from '../../src/png.ts';
import { decodePng, encodePng, rawPng, type DecodedPng } from '../helpers/png.ts';

function solid(width: number, height: number, channels: 3 | 4, value: number): DecodedPng {
  const pixels = new Uint8Array(width * height * channels).fill(value);
  if (channels === 4) for (let i = 3; i < pixels.length; i += 4) pixels[i] = 200;
  return { width, height, channels, pixels };
}

describe('screenshot masking', () => {
  it.each(['none', 'paeth'] as const)('masks and clips RGBA screenshots encoded with filter %s', async (filter) => {
    const masked = decodePng(await maskPng(encodePng(solid(10, 10, 4, 255), filter), [{ x: 2, y: 2, width: 3, height: 2 }, { x: 8, y: 8, width: 50, height: 50 }]));
    const at = (x: number, y: number) => [...masked.pixels.subarray((y * 10 + x) * 4, (y * 10 + x) * 4 + 4)];
    expect(at(2, 2)).toEqual([0, 0, 0, 255]);
    expect(at(4, 3)).toEqual([0, 0, 0, 255]);
    expect(at(5, 3)).toEqual([255, 255, 255, 200]);
    expect(at(1, 2)).toEqual([255, 255, 255, 200]);
    expect(at(9, 9)).toEqual([0, 0, 0, 255]);
    expect(at(7, 7)).toEqual([255, 255, 255, 200]);
  });

  /** A 4 by 4 screenshot whose every pixel has the same `samples`, as the color type and bit depth pack them. */
  function filled(depth: number, colorType: number, samples: readonly number[]): Uint8Array {
    const row = Array.from({ length: 4 }, () => samples).flat();
    return rawPng(4, 4, depth, colorType, Array.from({ length: 4 }, () => row));
  }

  it.each([
    ['gray', filled(8, 0, [200]), [200, 200, 200, 255]],
    ['gray with alpha', filled(8, 4, [200, 128]), [200, 200, 200, 128]],
    ['RGB', filled(8, 2, [10, 20, 30]), [10, 20, 30, 255]],
    ['16-bit RGB', filled(16, 2, [255, 255, 128, 0, 1, 1]), [255, 128, 1, 255]],
    ['16-bit RGBA', filled(16, 6, [0, 0, 255, 255, 0, 0, 128, 0]), [0, 255, 0, 128]],
  ] as const)('masks a %s screenshot and writes the rest of it as RGBA', async (_label, bytes, color) => {
    const masked = decodePng(await maskPng(bytes, [{ x: 0, y: 0, width: 2, height: 2 }]));
    const at = (x: number, y: number) => [...masked.pixels.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4)];
    expect(at(0, 0)).toEqual([0, 0, 0, 255]);
    expect(at(1, 1)).toEqual([0, 0, 0, 255]);
    expect(at(2, 0)).toEqual(color);
    expect(at(3, 3)).toEqual(color);
  });

  it('returns the bytes untouched when there is nothing to mask, and refuses other formats', async () => {
    const bytes = encodePng(solid(2, 2, 3, 9));
    expect(await maskPng(bytes, [])).toBe(bytes);
    const rects = [{ x: 0, y: 0, width: 1, height: 1 }];
    await expect(maskPng(new Uint8Array([1, 2, 3]), rects)).rejects.toThrow();
    await expect(maskPng(bytes.slice(0, -10), rects)).rejects.toThrow();
    const corrupt = Uint8Array.from(bytes);
    corrupt[20] = 255;
    await expect(maskPng(corrupt, rects)).rejects.toThrow();
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    await expect(maskPng(jpeg, rects)).rejects.toThrow('the format jpeg is not supported');
    const masked = decodePng(await maskPng(bytes, rects));
    expect([...masked.pixels.subarray(0, 4)]).toEqual([0, 0, 0, 255]);
    expect([...masked.pixels.subarray(4, 8)]).toEqual([9, 9, 9, 255]);
  });
});
