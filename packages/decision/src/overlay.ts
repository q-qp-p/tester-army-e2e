import type { ExecutorPixels } from 'e2e';
import { fnv1a } from './hash.ts';
import { decodeRgba, encodeRgba, type Rgba } from './png.ts';
export type Screenshot = ExecutorPixels;
export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Grid {
  readonly columns: number;
  readonly rows: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
}
const MAX_LEVELS = 10;
export const CELL_TARGET = 80;
export function gridFor(width: number, height: number, cellTarget: number): Grid {
  const columns = Math.min(MAX_LEVELS, Math.max(1, Math.round(width / cellTarget)));
  const rows = Math.min(MAX_LEVELS, Math.max(1, Math.round(height / cellTarget)));
  return { columns, rows, cellWidth: width / columns, cellHeight: height / rows };
}
export function pointOf(grid: Grid, column: number, row: number): Point {
  const clamp = (value: number, max: number): number => Math.min(max - 1, Math.max(0, Math.round(value)));
  return {
    x: clamp((column + 0.5) * grid.cellWidth, grid.columns * grid.cellWidth),
    y: clamp((row + 0.5) * grid.cellHeight, grid.rows * grid.cellHeight),
  };
}
export interface Zoom {
  readonly screenshot: Screenshot;
  readonly origin: Point;
  readonly factor: number;
}
export async function zoomAround(screenshot: Screenshot, center: Point, box: number, factor: number): Promise<Zoom | undefined> {
  const png = await decode(screenshot);
  if (png === undefined) return undefined;
  const scale = screenshot.scale;
  const cssWidth = png.width / scale;
  const cssHeight = png.height / scale;
  const side = Math.min(box, cssWidth, cssHeight);
  const origin = {
    x: Math.round(Math.max(0, Math.min(cssWidth - side, center.x - side / 2))),
    y: Math.round(Math.max(0, Math.min(cssHeight - side, center.y - side / 2))),
  };
  const size = Math.round(side * factor);
  if (!Number.isFinite(size) || size < 1) return undefined;
  const out = { width: size, height: size, data: new Uint8Array(size * size * 4) };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const sx = Math.min(png.width - 1, Math.floor((origin.x + x / factor) * scale));
      const sy = Math.min(png.height - 1, Math.floor((origin.y + y / factor) * scale));
      const from = (sy * png.width + sx) * 4;
      const to = (y * size + x) * 4;
      out.data[to] = png.data[from] ?? 0;
      out.data[to + 1] = png.data[from + 1] ?? 0;
      out.data[to + 2] = png.data[from + 2] ?? 0;
      out.data[to + 3] = 255;
    }
  }
  return { screenshot: { mediaType: 'image/png', data: await encodeRgba(out), width: size, height: size, scale: 1 }, origin, factor };
}
export async function regionHash(screenshot: Screenshot | undefined, center: Point, box: number): Promise<string | undefined> {
  if (screenshot === undefined) return undefined;
  const zoom = await zoomAround(screenshot, center, box, 1);
  return zoom === undefined ? undefined : fnv1a([zoom.screenshot.data]);
}
export async function withGrid(screenshot: Screenshot, grid: Grid): Promise<Screenshot> {
  const png = await decode(screenshot);
  if (png === undefined) return screenshot;
  const scale = screenshot.scale;
  for (let row = 0; row < grid.rows; row += 1) {
    for (let column = 0; column < grid.columns; column += 1) {
      const x0 = Math.round(column * grid.cellWidth * scale);
      const y0 = Math.round(row * grid.cellHeight * scale);
      const x1 = Math.min(png.width, Math.round((column + 1) * grid.cellWidth * scale));
      const y1 = Math.min(png.height, Math.round((row + 1) * grid.cellHeight * scale));
      for (let x = x0; x < x1; x += 1) {
        paint(png, x, y0, GRID);
        paint(png, x, y1 - 1, GRID);
      }
      for (let y = y0; y < y1; y += 1) {
        paint(png, x0, y, GRID);
        paint(png, x1 - 1, y, GRID);
      }
    }
  }
  return { ...screenshot, data: await encodeRgba(png) };
}
async function decode(screenshot: Screenshot): Promise<Rgba | undefined> {
  try {
    return await decodeRgba(screenshot.data);
  } catch {
    return undefined;
  }
}
const GRID: readonly [number, number, number] = [255, 0, 255];
function paint(png: Rgba, x: number, y: number, color: readonly [number, number, number]): void {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
  const offset = (y * png.width + x) * 4;
  png.data[offset] = color[0];
  png.data[offset + 1] = color[1];
  png.data[offset + 2] = color[2];
  png.data[offset + 3] = 255;
}
