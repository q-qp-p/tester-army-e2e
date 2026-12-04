import { decodeSync } from '@swc/anyformat-image';

/** Decodes screenshot pixels for assertions: an RGB or an RGBA PNG, the two a browser writes, both read as RGBA. */
export function decodePng(bytes: Uint8Array) {
  const { width, height, data, info } = decodeSync(bytes, { formats: ['png'] });
  if (info.format !== 'png' || (info.colorType !== 'rgb' && info.colorType !== 'rgba')) throw new Error('expected an RGB or RGBA PNG');
  return {
    width,
    height,
    pixelAt(x: number, y: number): readonly [number, number, number, number] {
      const at = (y * width + x) * 4;
      return [data[at]!, data[at + 1]!, data[at + 2]!, data[at + 3]!];
    },
  };
}
