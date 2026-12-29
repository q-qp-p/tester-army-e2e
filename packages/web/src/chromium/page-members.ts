import {
  EngineError,
  keyLabel,
  rejectUnknownOptions,
  TestError,
  timeoutOption,
  type EngineCall,
  type EngineStepBudget,
  type EngineStepFactory,
  type JsonValue,
  type ScreenScope,
} from '@e2e-dev/core/engine';
import type { ActionOptions } from '@e2e-dev/core';
import { compileEvaluation, decodeEvaluation, encodeArgument, pageFunctionSource } from '../evaluation.ts';
import type { WebExtension, WebKeyboard, WebMouse, WebScreenMembers, WebTypeOptions } from '../fixtures.ts';
import { waitForUrlStep } from '../page-reads.ts';
import { selectorQueries } from '../page-members.ts';
import { askModelContext, webMcpAnswer, webMcpOf, type PageCall, type ReadyAnswer } from '../webmcp.ts';
import { isDisconnectedError, isNavigationRaceError, PageScriptError, translateCdpError } from './errors.ts';
import type { CdpPage } from './page.ts';
import type { ChromiumSurface, ChromiumTabTarget } from './surface.ts';

const LISTING_RETRIES = 3;

function raced(cause: unknown, page: CdpPage, generation: number): boolean {
  return page.generation !== generation || isNavigationRaceError(cause) || (cause instanceof EngineError && cause.code === 'NODE_STALE');
}

function evaluationFailure(cause: unknown, label: string): Error {
  if (isDisconnectedError(cause)) return new EngineError('ENGINE_FAILURE', `${label} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
  if (isNavigationRaceError(cause)) return new EngineError('ENGINE_FAILURE', `${label} failed: the page navigated during evaluation`, { retryable: false, cause });
  return translateCdpError(cause, label);
}

function evaluation(surface: ChromiumSurface, step: EngineStepFactory): WebScreenMembers['evaluate'] {
  const evaluate = step({ name: 'screen.evaluate' }, async (call, fn: string | ((arg?: never) => JsonValue | Promise<JsonValue>), arg?: JsonValue): Promise<JsonValue> => {
    const source = typeof fn === 'string' ? fn : pageFunctionSource(fn);
    const input = encodeArgument(arg);
    const compiled = compileEvaluation(source, arg !== undefined);
    const report = await surface.guard(call, 'evaluate', (operation) => surface.onTab(operation, async ({ page }) => {
      try {
        return await page.evaluateMainWorld<string>(page.mainFrame, `(${compiled.toString()})(${JSON.stringify(input) ?? ''})`, [], true);
      } catch (cause) {
        if (cause instanceof PageScriptError) throw new TestError('EVALUATE_FAILED', `evaluate failed: ${cause.message}`, { cause });
        throw cause;
      }
    }), evaluationFailure);
    return decodeEvaluation(report) as JsonValue;
  });
  return evaluate;
}

function historyStep(surface: ChromiumSurface, step: EngineStepFactory, name: string, run: (page: CdpPage, call: EngineCall) => Promise<unknown>) {
  return step<[options?: ActionOptions], void>({ name, timeout: (options) => timeoutOption(options) ?? 'navigation' }, async (call, options) => {
    rejectUnknownOptions(name, options, ['timeout']);
    await surface.acted(call, surface.guard(call, 'navigation', (operation) => surface.navigating(operation, (page) => run(page, operation)), translateCdpError, 'full'));
  });
}

function paced(options: unknown): boolean {
  const delay = typeof options === 'object' && options !== null ? (options as { readonly delay?: unknown }).delay : undefined;
  return typeof delay === 'number' && Number.isFinite(delay) && delay > 0;
}

async function sendKey(api: string, send: () => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (cause) {
    if (cause instanceof Error && (cause.message.startsWith('Unknown key ') || cause.message.startsWith('Unknown modifier '))) {
      throw new TestError('INVALID_ARGUMENT', `${api}: Unknown key; name a key such as "Enter", "Digit5", or "ControlOrMeta+KeyA"`);
    }
    throw cause;
  }
}

function inputClosedItsTab(cause: unknown, label: string, tab: ChromiumTabTarget): boolean {
  const failure = translateCdpError(cause, label, true);
  return failure instanceof EngineError && failure.code === 'ACTION_MAY_HAVE_COMMITTED' && tab.closed();
}

interface TabInput<Args extends unknown[]> {
  readonly label?: (...args: Args) => string;
  readonly timeout?: (...args: Args) => EngineStepBudget | undefined;
  readonly check?: (...args: Args) => void;
  readonly stepwise?: boolean;
  readonly send: (tab: ChromiumTabTarget, signal: AbortSignal, ...args: Args) => Promise<void>;
}

function tabInput(surface: ChromiumSurface, step: EngineStepFactory) {
  return <Args extends unknown[]>(name: string, { label, timeout, check, stepwise, send }: TabInput<Args>) =>
    step<Args, void>({ name: `screen.${name}`, ...(label === undefined ? {} : { label }), ...(timeout === undefined ? {} : { timeout }) }, async (call, ...args) => {
      check?.(...args);
      await surface.acted(call, surface.guard(call, name, (operation) => surface.onTab(operation, async (tab) => {
        tab.page.throwIfCrashed();
        try {
          await send(tab, operation.signal, ...args);
        } catch (cause) {
          if (!stepwise && inputClosedItsTab(cause, name, tab)) return;
          throw cause;
        }
      }), (cause, failed) => translateCdpError(cause, failed, true)));
    });
}

function tabKeyboard(surface: ChromiumSurface, step: EngineStepFactory): WebKeyboard {
  const input = tabInput(surface, step);
  const plainText = (value: unknown, method: string): void => {
    if (typeof value !== 'string') throw new TestError('INVALID_ARGUMENT', `screen.keyboard.${method} takes a string`);
  };
  const charsLabel = (value: unknown): string => `${typeof value === 'string' ? [...value].length : 0} chars`;
  return {
    press: input<[key: string, options?: ActionOptions]>('keyboard.press', {
      label: keyLabel,
      timeout: (_key, options) => timeoutOption(options),
      check: (key, options) => {
        plainText(key, 'press');
        rejectUnknownOptions('screen.keyboard.press', options, ['timeout']);
      },
      send: ({ page }, signal, key) => sendKey('screen.keyboard.press', () => page.keyboard.press(key, { signal })),
    }),
    down: input<[key: string]>('keyboard.down', { label: keyLabel, check: (key) => plainText(key, 'down'), send: ({ page }, _signal, key) => sendKey('screen.keyboard.down', () => page.keyboard.down(key)) }),
    up: input<[key: string]>('keyboard.up', { label: keyLabel, check: (key) => plainText(key, 'up'), send: ({ page }, _signal, key) => sendKey('screen.keyboard.up', () => page.keyboard.up(key)) }),
    type: input<[text: string, options?: WebTypeOptions]>('keyboard.type', {
      label: charsLabel,
      timeout: (_text, options) => timeoutOption(options) ?? (paced(options) ? 'test' : 'action'),
      check: (text, options) => {
        plainText(text, 'type');
        rejectUnknownOptions('screen.keyboard.type', options, ['delay', 'timeout']);
        const delay = options?.delay ?? 0;
        if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) throw new TestError('INVALID_ARGUMENT', `screen.keyboard.type({ delay }) takes a number of milliseconds`);
      },
      stepwise: true,
      send: ({ page }, signal, text, options) => page.keyboard.type(text, { delay: options?.delay ?? 0, signal }),
    }),
    insertText: input<[text: string]>('keyboard.insertText', { label: charsLabel, check: (text) => plainText(text, 'insertText'), send: ({ page }, _signal, text) => page.keyboard.insertText(text) }),
  };
}

function tabMouse(surface: ChromiumSurface, step: EngineStepFactory): WebMouse {
  const input = tabInput(surface, step);
  const twoNumbers = (call: string) => (...args: unknown[]): void => {
    const [first, second, ...rest] = args;
    const finite = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value);
    if (!finite(first) || !finite(second) || rest.some((value) => value !== undefined)) {
      throw new TestError('INVALID_ARGUMENT', `screen.mouse.${call} takes two finite numbers and no options`);
    }
  };
  const noArguments = (method: 'down' | 'up', action: string) => (...args: unknown[]): void => {
    if (args.some((value) => value !== undefined)) {
      throw new TestError('INVALID_ARGUMENT', `screen.mouse.${method}() takes no arguments; it ${action} the primary button`);
    }
  };
  return {
    move: input<[x: number, y: number]>('mouse.move', { check: twoNumbers('move(x, y)'), send: ({ page }, signal, x, y) => page.mouse.move(x, y, { signal }) }),
    wheel: input<[deltaX: number, deltaY: number]>('mouse.wheel', { check: twoNumbers('wheel(deltaX, deltaY)'), send: ({ page }, _signal, deltaX, deltaY) => page.mouse.wheel(deltaX, deltaY) }),
    down: input<[]>('mouse.down', { check: noArguments('down', 'presses'), send: ({ page }) => page.mouse.down() }),
    up: input<[]>('mouse.up', { check: noArguments('up', 'releases'), send: ({ page }) => page.mouse.up() }),
  };
}

async function ask(page: CdpPage, label: string, call: PageCall | null): Promise<ReadyAnswer> {
  return webMcpAnswer(await page.evaluateMainWorld(page.mainFrame, askModelContext, [call], call !== null), label);
}

async function listTools(page: CdpPage, operation: EngineCall, label: string): Promise<ReadyAnswer> {
  const deadline = Date.now() + operation.timeoutMs;
  for (let tries = 0; ; tries += 1) {
    const generation = page.generation;
    const beforeLoader = page.frame(page.mainFrame)?.loaderId;
    try {
      return await ask(page, label, null);
    } catch (cause) {
      if (!raced(cause, page, generation) || operation.signal.aborted || tries + 1 >= LISTING_RETRIES) throw cause;
      await page.waitForLoadState('load', Math.max(1, deadline - Date.now()), operation.signal, page.generation === generation ? beforeLoader : undefined).catch(() => undefined);
      if (Date.now() >= deadline) {
        throw new EngineError('OPERATION_TIMEOUT', `${label} timed out after ${operation.timeoutMs}ms while the page replaced its document`, { retryable: false, cause });
      }
    }
  }
}

async function callTool(page: CdpPage, operation: EngineCall, label: string, call: PageCall): Promise<ReadyAnswer> {
  const deadline = Date.now() + operation.timeoutMs;
  const generation = page.generation;
  const beforeLoader = page.frame(page.mainFrame)?.loaderId;
  try {
    return await ask(page, label, call);
  } catch (cause) {
    if (raced(cause, page, generation) && !operation.signal.aborted) {
      await page.waitForLoadState('load', Math.max(1, deadline - Date.now()), operation.signal, page.generation === generation ? beforeLoader : undefined).catch(() => undefined);
    }
    throw cause;
  }
}

export function chromiumScreenHooks(surface: ChromiumSurface, resolveUrl: (url: string) => string) {
  return {
    screen: (screen: ScreenScope, step): Omit<WebScreenMembers, 'url' | 'keyboard'> => ({
      evaluate: evaluation(surface, step),
      reload: historyStep(surface, step, 'screen.reload', (page, call) => page.reload({ waitUntil: 'load', timeoutMs: call.timeoutMs, signal: call.signal })),
      forward: historyStep(surface, step, 'screen.forward', (page, call) => page.forward({ waitUntil: 'load', timeoutMs: call.timeoutMs, signal: call.signal })),
      mouse: tabMouse(surface, step),
      webMcp: webMcpOf(step, {
        run: (call, label, work, translate) => surface.guard(call, label, (operation) => surface.onTab(operation, async (tab) => {
          try {
            return await work({
              list: (listLabel) => listTools(tab.page, operation, listLabel),
              call: (callLabel, pageCall) => callTool(tab.page, operation, callLabel, pageCall),
            }, operation);
          } catch (cause) {
            if (tab.closed()) throw new TestError('ACTION_FAILED', `${label}: the tab closed`, { cause });
            throw cause;
          }
        }), translate),
        translate: translateCdpError,
        isNavigationRace: isNavigationRaceError,
      }),
      ...selectorQueries(screen),
      waitForURL: waitForUrlStep((call) => surface.screens.url(call), step, resolveUrl, (call, seen) => {
        try {
          return surface.target(call.screenId).page.onUrl(seen);
        } catch {
          return () => undefined;
        }
      }),
    }),
    keyboard: (_core, step) => tabKeyboard(surface, step),
  } satisfies Pick<WebExtension, 'screen' | 'keyboard'>;
}
