import type { ViewportIntersection } from '@e2e-dev/core/engine';
import type { ClockHost } from '@e2e-dev/dom';

export function measureViewportIntersection(element: Element): Promise<ViewportIntersection | 'detached' | 'unsupported'> {
  if (!element.isConnected) return Promise.resolve('detached');
  if (element.getClientRects().length === 0) return Promise.resolve({ intersects: false, ratio: 0 });
  const view = element.ownerDocument.defaultView;
  if (view === null || typeof view.IntersectionObserver !== 'function') return Promise.resolve('unsupported');
  return new Promise((resolve) => {
    const observer = new view.IntersectionObserver((entries) => {
      observer.disconnect();
      if (!element.isConnected) {
        resolve('detached');
        return;
      }
      const entry = entries.at(-1);
      const box = entry?.boundingClientRect;
      if (entry === undefined || box === undefined || box.width <= 0 || box.height <= 0) {
        resolve({ intersects: false, ratio: 0 });
        return;
      }
      const ratio = Math.min(1, Math.max(0, entry.intersectionRatio));
      resolve({ intersects: ratio > 0, ratio });
    });
    observer.observe(element);
    // oxlint-disable-next-line no-underscore-dangle -- the page clock's own global, which keeps the native timers
    ((view as ClockHost).__pwClock?.builtins ?? view).requestAnimationFrame(() => {});
  });
}
