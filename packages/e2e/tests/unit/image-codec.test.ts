/** `@swc/anyformat-image` loads when the first PNG is decoded, encoded, resized, or compared, and a binding that is missing fails that call, and only that, as IMAGE_CODEC_UNAVAILABLE. */

import { registerHooks } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { downscalePixels } from '@e2e-dev/core/lib/agent/pixels';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { clipBox, compareImages, cropImage, decodePng, decodePngResized, diffImage, encodePng, resizePng, type RgbaImage } from '@e2e-dev/core/lib/internal/image';

// What the loader reports when npm left the binding out. This file imports nothing that loads the addon, so no earlier test in the process has.
let loaderFailure = new Error('Cannot find native binding. npm has a bug related to optional dependencies');
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@swc/anyformat-image') throw loaderFailure;
    return nextResolve(specifier, context);
  },
});
afterAll(() => hooks.deregister());

/** The error `run` rejects with; the test fails when it rejects with none. */
async function failure(run: () => Promise<unknown>): Promise<InfrastructureError> {
  try {
    await run();
  } catch (cause) {
    if (cause instanceof InfrastructureError) return cause;
    throw cause;
  }
  throw new Error('expected a throw');
}

/** A width by height image of one gray level, built without the addon. */
function gray(width: number, height: number, level: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let at = 0; at < data.length; at += 4) data.set([level, level, level, 255], at);
  return { width, height, data };
}

const BINDING = `@swc/anyformat-image-${process.platform}-${process.arch}`;
const exact = { threshold: 0, maxDiffPixels: undefined, maxDiffPixelRatio: undefined };

describe('without the @swc/anyformat-image binding', () => {
  it('fails a decode, an encode, a resize, and a comparison as IMAGE_CODEC_UNAVAILABLE, naming the binding and the way back', async () => {
    const reads = [
      () => decodePng(new Uint8Array(8)),
      () => encodePng(gray(1, 1, 0)),
      () => decodePngResized(new Uint8Array(8), () => ({ width: 1, height: 1 })),
      () => resizePng(new Uint8Array(8), { width: 1, height: 1 }),
      () => compareImages(gray(2, 2, 90), gray(2, 2, 200), exact),
      () => diffImage(gray(2, 2, 90), gray(2, 2, 200), 0),
    ];
    for (const read of reads) {
      const error = await failure(read);
      expect(error.code).toBe('IMAGE_CODEC_UNAVAILABLE');
      expect(error.category).toBe('infrastructure');
      expect(error.message).toContain(BINDING);
      expect(error.message).toContain('npm/cli#4828');
      expect(error.cause).toBe(loaderFailure);
    }
  });

  it('gives the loader error for a codec that fails to load for another reason', async () => {
    loaderFailure = new Error('dlopen failed: bad ELF header\n    at Module._extensions');
    const error = await failure(() => decodePng(new Uint8Array(8)));
    expect(error.message).toContain('it could not be loaded (dlopen failed: bad ELF header)');
    expect(error.message).not.toContain('--omit=optional');
  });

  it('fails a model-sized screenshot instead of passing the capture on', async () => {
    const pixels = { data: new Uint8Array(8), mediaType: 'image/png', width: 2000, height: 1000, scale: 1 } as const;
    expect((await failure(() => downscalePixels(pixels, 768))).code).toBe('IMAGE_CODEC_UNAVAILABLE');
    expect(await downscalePixels(pixels, 2000)).toBe(pixels);
  });

  it('still runs the image operations that need no codec', async () => {
    const image = gray(8, 8, 90);
    expect((await compareImages(image, gray(4, 4, 90), exact)).kind).toBe('size');
    expect(cropImage(image, clipBox(image, { x: 2, y: 2, width: 3, height: 3 })!).width).toBe(3);
  });
});
