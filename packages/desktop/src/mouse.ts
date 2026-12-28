import { rejectUnknownOptions, TestError, timeoutOption, type EngineStepFactory } from '@e2e-dev/core/engine';
import type { DesktopMouse, DesktopMouseButton, DesktopMouseButtonOptions, DesktopMouseMoveOptions } from './fixtures.ts';
import type { DesktopSurface } from './surface.ts';

const MAX_MOUSE_STEPS = 1_000;

function isValidMouseSteps(steps: unknown): boolean {
  return typeof steps === 'number' && Number.isInteger(steps) && steps >= 1 && steps <= MAX_MOUSE_STEPS;
}

function parseButton(options: DesktopMouseButtonOptions | undefined, method: 'down' | 'up'): DesktopMouseButton {
  rejectUnknownOptions(`screen.mouse.${method}`, options, ['button', 'timeout']);
  const chosen = options?.button === undefined ? 'left' : options.button;
  if (chosen !== 'left' && chosen !== 'right' && chosen !== 'middle') {
    throw new TestError('INVALID_ARGUMENT', `screen.mouse.${method} takes { button: 'left' | 'right' | 'middle' }`);
  }
  return chosen;
}

function buttonLabel(options: DesktopMouseButtonOptions | undefined): string {
  const button = typeof options === 'object' && options !== null ? options.button : undefined;
  return typeof button === 'string' && button !== 'left' ? button : '';
}

function pointLabel(x: unknown, y: unknown): string {
  return typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y) ? `(${x}, ${y})` : '';
}

export function createDesktopMouse(surface: () => DesktopSurface, step: EngineStepFactory): DesktopMouse {
  return {
    move: step<[x: number, y: number, options?: DesktopMouseMoveOptions], void>(
      { name: 'screen.mouse.move', label: pointLabel, timeout: (_x, _y, options) => timeoutOption(options) },
      async (call, x, y, options) => {
        if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
          throw new TestError('INVALID_ARGUMENT', 'screen.mouse.move(x, y) takes two finite numbers');
        }
        rejectUnknownOptions('screen.mouse.move', options, ['steps', 'timeout']);
        if (options?.steps !== undefined && !isValidMouseSteps(options.steps)) {
          throw new TestError('INVALID_ARGUMENT', `screen.mouse.move({ steps }) takes a whole number from 1 to ${MAX_MOUSE_STEPS}`);
        }
        await surface().mouseMove(x, y, options?.steps, call);
      },
    ),
    down: step<[options?: DesktopMouseButtonOptions], void>(
      { name: 'screen.mouse.down', label: buttonLabel, timeout: (options) => timeoutOption(options) },
      async (call, options) => {
        const button = parseButton(options, 'down');
        await surface().mouseDown(button, call);
      },
    ),
    up: step<[options?: DesktopMouseButtonOptions], void>(
      { name: 'screen.mouse.up', label: buttonLabel, timeout: (options) => timeoutOption(options) },
      async (call, options) => {
        const button = parseButton(options, 'up');
        await surface().mouseUp(button, call);
      },
    ),
  };
}
