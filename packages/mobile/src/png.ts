/** Screenshot masking policy: a PNG decoded with @swc/anyformat-image, its secure regions painted black, encoded again. */
import { decode, encode } from '@swc/anyformat-image';
import type { Rect } from './support.ts';

/** An 8-bit RGBA image, rows top to bottom. */
interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** Paints each requested rectangle opaque black, rounding outward and clipping to the image. */
export async function maskPng(bytes: Uint8Array, rects: readonly Rect[]): Promise<Uint8Array> {
  if (rects.length === 0) return bytes;
  const image = await decodeRgba(bytes);
  for (const rect of rects) {
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(image.width, Math.ceil(rect.x + rect.width));
    const y1 = Math.min(image.height, Math.ceil(rect.y + rect.height));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const at = (y * image.width + x) * 4;
        image.data[at] = 0;
        image.data[at + 1] = 0;
        image.data[at + 2] = 0;
        image.data[at + 3] = 255;
      }
    }
  }
  return await encodeRgba(image);
}

/**
 * Decodes PNG bytes to 8-bit RGBA, whatever the color type, bit depth, or
 * palette; throws on bytes that are not a PNG. The pixels are the ones the
 * file stores, an EXIF orientation ignored.
 */
async function decodeRgba(bytes: Uint8Array): Promise<Rgba> {
  const { width, height, data } = await decode(bytes, { formats: ['png'], orientation: 'ignore' });
  return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

/** Encodes an image as PNG bytes, each row adaptively filtered. */
async function encodeRgba(image: Rgba): Promise<Uint8Array> {
  const png = await encode(image, { format: 'png', filter: 'adaptive' });
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
}
