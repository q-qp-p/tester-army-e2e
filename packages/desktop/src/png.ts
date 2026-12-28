import { alphaBoundsSync, crop as cropNative, decode, encode, readImageInfo } from '@swc/anyfiles-image';
import type { Rect } from './nodes.ts';

const PNG_INPUT = { formats: ['png'], orientation: 'ignore' } as const;
const PNG_OUTPUT = { format: 'png', filter: 'adaptive' } as const;

export interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

const SIZE_TOLERANCE = 1;

const MAX_OUTLINE = 4;

export type WindowPngResult =
  | { readonly kind: 'ok'; readonly data: Uint8Array<ArrayBuffer> }
  | { readonly kind: 'mismatch' }
  | { readonly kind: 'outside' };

function fitsExpected(width: number, height: number, expected: { width: number; height: number }): boolean {
  return Math.abs(width - expected.width) <= SIZE_TOLERANCE && Math.abs(height - expected.height) <= SIZE_TOLERANCE;
}

function clipRect(size: { width: number; height: number }, box: Rect): { x: number; y: number; width: number; height: number } | undefined {
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(size.width, Math.ceil(box.x + box.width));
  const y1 = Math.min(size.height, Math.ceil(box.y + box.height));
  return x1 <= x0 || y1 <= y0 ? undefined : { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

export async function windowPng(bytes: Uint8Array<ArrayBuffer>, expected: { width: number; height: number }, clip?: Rect): Promise<WindowPngResult> {
  const info = await readImageInfo(bytes, { formats: ['png'] });
  if (fitsExpected(info.width, info.height, expected)) {
    if (clip === undefined) return { kind: 'ok', data: bytes };
    const kept = clipRect(info, clip);
    if (kept === undefined) return { kind: 'outside' };
    const png = await cropNative(bytes, kept, { decode: PNG_INPUT, output: PNG_OUTPUT });
    return { kind: 'ok', data: new Uint8Array(png.buffer, png.byteOffset, png.byteLength) };
  }
  const image = await windowImage(bytes, expected);
  if (image === undefined) return { kind: 'mismatch' };
  const kept = clip === undefined ? image : cropTo(image, clip);
  if (kept === undefined) return { kind: 'outside' };
  return { kind: 'ok', data: await encodePng(kept) };
}

export async function windowImage(bytes: Uint8Array, expected: { width: number; height: number }): Promise<Rgba | undefined> {
  const image = await decodeRgba(bytes);
  if (fitsExpected(image.width, image.height, expected)) return image;
  const box = opaqueBox(image);
  if (box === undefined) return undefined;
  const inner = fitsExpected(box.width, box.height, expected) ? box : insideOutline(box, expected);
  return inner === undefined ? undefined : crop(image, inner);
}

export async function describeCapture(bytes: Uint8Array): Promise<string> {
  const image = await decodeRgba(bytes);
  const box = opaqueBox(image);
  return `${image.width}x${image.height}${box === undefined ? ', none of it opaque' : `, its opaque box ${box.width}x${box.height} at (${box.x}, ${box.y})`}`;
}

export async function encodePng(image: Rgba): Promise<Uint8Array<ArrayBuffer>> {
  return await encodeRgba(image);
}

function insideOutline(box: { x: number; y: number; width: number; height: number }, expected: { width: number; height: number }): { x: number; y: number; width: number; height: number } | undefined {
  const extraWidth = box.width - expected.width;
  const extraHeight = box.height - expected.height;
  const outline = (extra: number): boolean => extra >= 0 && extra % 2 === 0 && extra <= MAX_OUTLINE * 2;
  if (!outline(extraWidth) || !outline(extraHeight)) return undefined;
  return { x: box.x + extraWidth / 2, y: box.y + extraHeight / 2, width: expected.width, height: expected.height };
}

function opaqueBox(image: Rgba): { x: number; y: number; width: number; height: number } | undefined {
  return alphaBoundsSync(image, { minAlpha: 255 }) ?? undefined;
}

function cropTo(image: Rgba, box: Rect): Rgba | undefined {
  const kept = clipRect(image, box);
  return kept === undefined ? undefined : crop(image, kept);
}

function crop(image: Rgba, box: { x: number; y: number; width: number; height: number }): Rgba {
  const data = new Uint8Array(box.width * box.height * 4);
  for (let row = 0; row < box.height; row += 1) {
    const from = ((box.y + row) * image.width + box.x) * 4;
    data.set(image.data.subarray(from, from + box.width * 4), row * box.width * 4);
  }
  return { width: box.width, height: box.height, data };
}

async function decodeRgba(bytes: Uint8Array): Promise<Rgba> {
  const { width, height, data } = await decode(bytes, PNG_INPUT);
  return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

async function encodeRgba(image: Rgba): Promise<Uint8Array<ArrayBuffer>> {
  const png = await encode(image, PNG_OUTPUT);
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
}
