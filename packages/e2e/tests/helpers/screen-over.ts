import {
  defineEngine,
  type EngineCall,
  type EngineKeyboard,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type LocatorAction,
  type LocatorActionKind,
  type LocatorExpression,
  type NodeRef,
  type PointerAction,
  type SemanticNode,
  type ViewportPoint,
  type ViewportIntersection,
} from '@e2e-dev/core/lib/engine/index';
import { KNOWN_LOCATOR_ACTION_KINDS } from '@e2e-dev/core/lib/engine/contract';
import { prepareObservation } from '@e2e-dev/core/lib/agent/observation';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import { createScreen } from '@e2e-dev/core/lib/locator/screen';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import type { ScreenScope } from '@e2e-dev/core/lib/types';
import { openEngineSession } from './engine-session.ts';
import { startWith } from './fake-engine.ts';

export interface ScreenOverOptions {
  readonly locate: (expression: LocatorExpression, call: EngineCall) => readonly SemanticNode[] | Promise<readonly SemanticNode[]>;
  readonly observe: () => EngineSnapshot | Promise<EngineSnapshot>;
  readonly perform?: (ref: NodeRef, action: LocatorAction, call: EngineCall) => void | Promise<void>;
  readonly actions?: readonly LocatorActionKind[];
  readonly performAt?: (point: ViewportPoint, action: PointerAction) => void | Promise<void>;
  readonly viewportIntersection?: (ref: NodeRef) => ViewportIntersection | Promise<ViewportIntersection>;
  readonly keyboard?: EngineKeyboard;
  readonly screenshot?: (options: EngineScreenshotOptions) => Uint8Array | Promise<Uint8Array>;
  readonly artifactsDir?: string;
  readonly registered?: (relativePath: string) => void;
  readonly modifiers?: boolean;
  readonly timeoutMs: number;
  readonly attemptMs?: number;
  readonly signal?: AbortSignal;
}

export async function screenOver(options: ScreenOverOptions): Promise<{ screen: ScreenScope; steps: StepRecorder; engine: LocatorEngine }> {
  const { perform, performAt, screenshot, viewportIntersection } = options;
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'fake',
    appIdentity: () => 'fake',
    start: startWith({
      observe: async () => options.observe(),
      locate: async (expression, call) => options.locate(expression, call),
      ...(perform === undefined
        ? {}
        : {
            actions: { kinds: options.actions ?? KNOWN_LOCATOR_ACTION_KINDS, ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) },
            perform: async (ref: NodeRef, action: LocatorAction, call: EngineCall) => {
              await perform(ref, action, call);
            },
          }),
      ...(performAt === undefined
        ? {}
        : {
            pointerActions: { kinds: ['tap'] as const },
            performAt: async (point: ViewportPoint, action: PointerAction) => {
              await performAt(point, action);
            },
          }),
      ...(viewportIntersection === undefined ? {} : { measureViewportIntersection: async (ref: NodeRef) => viewportIntersection(ref) }),
      ...(options.keyboard === undefined ? {} : { keyboard: options.keyboard }),
      ...(screenshot === undefined
        ? {}
        : { artifacts: { screenshot: async (screenshotOptions: EngineScreenshotOptions) => new Blob([new Uint8Array(await screenshot(screenshotOptions))], { type: 'image/png' }) } }),
    }),
  });
  const steps = new StepRecorder('attempt');
  const signal = options.signal ?? new AbortController().signal;
  const locatorEngine = LocatorEngine.create({
    session: await openEngineSession(engine, options.artifactsDir === undefined ? {} : { artifactsDir: options.artifactsDir }),
    budget: new AttemptBudget(signal, new Deadline(options.attemptMs ?? 10_000)),
    runId: 'run',
    attemptId: 'attempt',
    actionTimeout: options.timeoutMs,
    assertionTimeout: options.timeoutMs,
  });
  const screen = createScreen({
    engine: locatorEngine,
    steps,
    secrets: { resolve: async () => 'plaintext' },
    artifacts: { dir: options.artifactsDir ?? '', register: (_kind, relativePath) => {
        options.registered?.(relativePath);
        return relativePath;
      }, link: (url) => url },
    renderTree: (observation) =>
      prepareObservation(observation, { redact: (text) => text, maxBytes: 64_000 }).text,
  });
  return { screen, steps, engine: locatorEngine };
}
