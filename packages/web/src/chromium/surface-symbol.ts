import type { ChromiumSurface } from './surface.ts';

export const WEB_SURFACE: unique symbol = Symbol('e2e.web.surface');
export const WEB_SURFACE_INSTANCE: unique symbol = Symbol('e2e.web.surface.instance');

export function isChromiumSurface(value: unknown): value is ChromiumSurface {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, WEB_SURFACE_INSTANCE);
}
