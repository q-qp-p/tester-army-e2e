import { EngineError, type EngineScreenshotOptions, type ObservationPixels } from '@e2e-dev/core/engine';
import { cancelled, runCommand } from './errors.ts';
import type { MobileOptions } from './options.ts';
import type { Screen } from './screen.ts';
import { unsupported, type InputBudget, type Operation } from './support.ts';
import type { DriverLink } from './surface-link.ts';

const UNANSWERED: ReadonlySet<string> = new Set(['OPERATION_TIMEOUT', 'CANCELLED', 'INVALID_STATE']);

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

  async image(operation: Operation, budget: InputBudget): Promise<Blob> {
    const data = await this.capture(false, operation, budget);
    if (operation.signal.aborted) throw cancelled('screenshot cancelled');
    return new Blob([data], { type: 'image/png' });
  }

  async pixels(screen: Screen, comparable: boolean, operation: Operation, budget: InputBudget): Promise<ObservationPixels | undefined> {
    let data: Uint8Array;
    try {
      data = await this.capture(comparable, operation, budget);
    } catch (cause) {
      if (operation.signal.aborted) throw cancelled('screenshot cancelled');
      if (cause instanceof EngineError && UNANSWERED.has(cause.code)) throw cause;
      return undefined;
    }
    if (operation.signal.aborted) throw cancelled('screenshot cancelled');
    return { data, mediaType: 'image/png', ...(this.isAndroid ? { scale: screen.capture.raw.scale } : {}) };
  }

  private async capture(normalizeStatusBar: boolean, operation: Operation, budget: InputBudget): Promise<Uint8Array<ArrayBuffer>> {
    const shot = await runCommand('screenshot', () => budget.read((call) => this.link.requireDriver().screenshot({ format: 'png', normalizeStatusBar }, call)), operation.signal, this.link.where);
    return new Uint8Array(shot.data);
  }
}
