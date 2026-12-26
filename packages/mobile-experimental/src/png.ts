import { decode, encode } from '@swc/anyfiles-image';
import type { ViewportSize } from '@e2e-dev/core/engine';
import type { Rect } from './wire.ts';

interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export type PointScale =
  | { readonly pointWidth?: number | undefined; readonly pointHeight?: number | undefined }
  | { readonly density: number; readonly screen: ViewportSize };

export async function maskPng(bytes: Uint8Array, rects: readonly Rect[], scale: PointScale = {}): Promise<Uint8Array | 'size-mismatch'> {
  if (rects.length === 0) return bytes;
  const image = await decodeRgba(bytes);
  let factor = 1;
  let turned: ViewportSize | undefined;
  if ('density' in scale) {
    const { density, screen } = scale;
    if (Math.round(screen.width * density) !== image.width || image.height < Math.round(screen.height * density)) return 'size-mismatch';
    factor = density;
  } else if (scale.pointWidth !== undefined && Number.isFinite(scale.pointWidth) && scale.pointWidth > 0) {
    const { pointHeight } = scale;
    if (pointHeight !== undefined && pointHeight > 0 && (image.width - image.height) * (scale.pointWidth - pointHeight) < 0) {
      turned = { width: scale.pointWidth, height: pointHeight };
    }
    factor = image.width / (turned?.height ?? scale.pointWidth);
  }
  for (const points of turned === undefined ? rects : rects.flatMap((rect) => quarterTurns(rect, turned))) {
    const rect = { x: points.x * factor, y: points.y * factor, width: points.width * factor, height: points.height * factor };
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(image.width, Math.ceil(rect.x + rect.width));
    const y1 = Math.min(image.height, Math.ceil(rect.y + rect.height));
    if (x1 <= x0 || y1 <= y0) continue;
    const row = new Uint8Array((x1 - x0) * 4);
    for (let at = 3; at < row.length; at += 4) row[at] = 255;
    for (let y = y0; y < y1; y += 1) image.data.set(row, (y * image.width + x0) * 4);
  }
  return await encodeRgba(image);
}

function quarterTurns(rect: Rect, screen: ViewportSize): readonly Rect[] {
  const turned = { width: rect.height, height: rect.width };
  return [
    { ...turned, x: screen.height - rect.y - rect.height, y: rect.x },
    { ...turned, x: rect.y, y: screen.width - rect.x - rect.width },
  ];
}

async function decodeRgba(bytes: Uint8Array): Promise<Rgba> {
  const { width, height, data } = await decode(bytes, { formats: ['png'], orientation: 'ignore' });
  return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

async function encodeRgba(image: Rgba): Promise<Uint8Array> {
  const png = await encode(image, { format: 'png', filter: 'adaptive' });
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
}
