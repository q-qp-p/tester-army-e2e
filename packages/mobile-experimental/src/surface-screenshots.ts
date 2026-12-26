import { ConfigurationError, EngineError, type EngineScreenshotOptions, type ObservationPixels } from '@e2e-dev/core/engine';
import { cancelled, runCommand } from './errors.ts';
import type { MobileOptions } from './options.ts';
import { maskPng, type PointScale } from './png.ts';
import { sameSecureBounds, secureBounds, type Screen } from './screen.ts';
import { unsupported, type InputBudget, type Operation } from './support.ts';
import type { DriverLink } from './surface-link.ts';
import type { Rect } from './wire.ts';

type MaskedShot =
  | { readonly data: Uint8Array; readonly masked: number; readonly screen: Screen; readonly problem?: undefined }
  | { readonly problem: 'density-changed' | 'moved' | 'size-mismatch' | 'unplaced' | 'unreadable' };

interface ScreenPixels {
  readonly pixels?: ObservationPixels;
  readonly masked: number;
  readonly screen?: Screen;
}

type ReadScreen = () => Promise<Screen>;

const UNANSWERED: ReadonlySet<string> = new Set(['OPERATION_TIMEOUT', 'CANCELLED', 'INVALID_STATE']);

function withheld(reason: string): EngineError {
  return new EngineError('ENGINE_FAILURE', `${reason}; screenshot withheld`, { retryable: false });
}

export function rejectPartialScreenshot(options: EngineScreenshotOptions): void {
  if (options.fullPage === true) throw unsupported('a device screenshot captures the screen; there is no page beyond it to capture');
  if (options.clip !== undefined) throw unsupported('a device screenshot captures the whole screen; it takes no clip');
}

export class SurfaceScreenshots {
  private readonly isAndroid: boolean;

  constructor(
    { platform }: MobileOptions,
    private readonly link: DriverLink,
  ) {
    this.isAndroid = platform === 'android';
  }

  async image(read: ReadScreen, operation: Operation, budget: InputBudget): Promise<Blob> {
    const shot = await this.capture(await read(), read, false, operation, budget);
    if (operation.signal.aborted) throw cancelled('screenshot cancelled');
    switch (shot.problem) {
      case undefined:
        return new Blob([shot.data.slice()], { type: 'image/png' });
      case 'unplaced':
        throw new ConfigurationError('POLICY_DENIED', 'the screen was read incompletely or a secure field on it has no bounds to mask, so the screenshot is withheld');
      case 'moved':
        throw withheld('the secure fields on screen moved while the screenshot was taken');
      case 'density-changed':
        throw withheld('the display density changed between the screen capture and the screenshot, so the secure fields on it can\'t be placed to mask them');
      case 'unreadable':
        throw withheld('the screenshot could not be read to mask the secure fields on screen');
      case 'size-mismatch':
        throw withheld('the screenshot\'s size doesn\'t match the screen, so the secure fields on it can\'t be placed to mask them');
    }
  }

  async pixels(first: Screen, read: ReadScreen, comparable: boolean, operation: Operation, budget: InputBudget): Promise<ScreenPixels | undefined> {
    let shot: MaskedShot;
    try {
      shot = await this.capture(first, read, comparable, operation, budget);
    } catch (cause) {
      if (operation.signal.aborted) throw cancelled('screenshot cancelled');
      if (cause instanceof EngineError && UNANSWERED.has(cause.code)) throw cause;
      return undefined;
    }
    if (operation.signal.aborted) throw cancelled('screenshot cancelled');
    if (shot.problem === 'unreadable') return undefined;
    if (shot.problem !== undefined) return { masked: 0 };
    const { data, masked, screen } = shot;
    const scale = this.isAndroid ? { scale: screen.capture.raw.scale } : {};
    return { pixels: { data, mediaType: 'image/png', ...scale }, masked, screen };
  }

  private async capture(first: Screen, read: ReadScreen, normalizeStatusBar: boolean, operation: Operation, budget: InputBudget): Promise<MaskedShot> {
    let screen = first;
    for (;;) {
      const secure = secureBounds(screen);
      if (secure === undefined) return { problem: 'unplaced' };
      const shot = await runCommand('screenshot', () => budget.read((call) => this.link.requireDriver().screenshot({ format: 'png', normalizeStatusBar }, call)), operation.signal, this.link.where);
      const data = new Uint8Array(shot.data);
      if (secure.length > 0 && this.isAndroid && shot.scale !== screen.capture.raw.scale) return { problem: 'density-changed' };
      const after = await read();
      if (sameSecureBounds(screen, after)) return this.mask(screen, data, secure, secureBounds(after) ?? []);
      if (screen !== first) return { problem: 'moved' };
      screen = after;
    }
  }

  private async mask(screen: Screen, data: Uint8Array, secure: readonly Rect[], after: readonly Rect[]): Promise<MaskedShot> {
    if (secure.length === 0) return { data, masked: 0, screen };
    try {
      const masked = await maskPng(data, [...secure, ...after], this.maskScale(screen));
      return masked === 'size-mismatch' ? { problem: masked } : { data: masked, masked: secure.length, screen };
    } catch {
      return { problem: 'unreadable' };
    }
  }

  private maskScale({ viewport, capture: { raw } }: Screen): PointScale {
    return this.isAndroid ? { density: raw.scale, screen: viewport } : { pointWidth: viewport.width, pointHeight: viewport.height };
  }
}
