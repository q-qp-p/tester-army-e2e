import type { NormalizedBaseUrl } from '../internal/urls.ts';
import type {
  EngineCall,
  LocatorAction,
  LocatorActionKind,
  LocatorExpression,
  NodeRef,
  PointerAction,
  PointerActionKind,
  SemanticNode,
  SwipeAction,
  ViewportIntersection,
  ViewportPoint,
  ViewportSize,
} from './contract.ts';
import type { EngineExtension, EngineObserveOptions, EngineScreen, EngineScreenList, EngineScreenshotOptions, EngineSnapshot, EngineStepFactory, EngineStorageData } from './index.ts';
import type { LogLevel, LogLocation, ScreenScope } from '../types.ts';

export type * from './contract.ts';
export { EngineError } from './contract.ts';
export type { EngineObserveOptions, EngineScreen, EngineStorageData } from './index.ts';

export interface SessionCall extends EngineCall {
  readonly diagnostic?: boolean;
}

export function diagnosticCall(operation: EngineCall): SessionCall {
  return { ...operation, diagnostic: true };
}

/** Where an app log entry came from. */
export type AppLogSource = 'console' | 'error' | 'network' | 'system';

/**
 * One line of what the app did during an attempt, as the trace keeps it,
 * and, for a `console` or `error` one, as `app.logs` and `app.errors` read it.
 */
export interface AppLogEntry {
  /** Where it came from: the app's `console`, an `error` nothing caught, the `network`, or the `system` the app runs on. */
  readonly source: AppLogSource;
  /** `debug` reaches `app.logs` only: the trace page leaves it out. */
  readonly level: LogLevel;
  /** One line, such as `GET /api/todos 500` or `TypeError: x is undefined`; the trace clips it. */
  readonly text: string;
  /** See `EngineLogOrigin.screenId`. */
  readonly screenId?: string;
  /** See `EngineLogOrigin.firstScreen`. */
  readonly firstScreen?: boolean;
  /** Where in the app's code a `console` entry came from. */
  readonly location?: LogLocation;
  /** The parts of an `error` entry, which `app.errors` returns. */
  readonly error?: { readonly name: string; readonly message: string; readonly stack: string };
  /** See `EngineLogOrigin.traceOnly`. */
  readonly traceOnly?: boolean;
  /**
   * The fields the session's app log route cut at their limit. The app's
   * text can end in what looks like a cut marker, so only this says a
   * field was cut.
   */
  readonly cut?: readonly AppLogField[];
}

/** A text field of an app log entry that can be cut at its limit. */
export type AppLogField = 'text' | 'url' | 'name' | 'message' | 'stack';

export type SessionVideoSegment =
  | { readonly path: string; readonly startedAt: string }
  | { readonly url: string; readonly mediaType: string; readonly startedAt: string };

export type GrammarVerb =
  | 'tap'
  | 'doubleTap'
  | 'longPress'
  | 'secondaryTap'
  | 'hover'
  | 'type'
  | 'typeSecret'
  | 'press'
  | 'select'
  | 'check'
  | 'scroll'
  | 'scrollTo'
  | 'scrollUntil'
  | 'drag'
  | 'upload'
  | 'navigate'
  | 'back'
  | 'resize'
  | 'switchTab'
  | 'closeTab'
  | 'tapAt'
  | 'hoverAt'
  | 'dragAt'
  | 'swipeAt'
  | 'typeText'
  | 'pressKey'
  | 'dismissKeyboard';

/**
 * An engine's `ObservationPixels` with the image's size read off the PNG
 * and the scale resolved (`screenPixels`).
 *
 * `width` and `height` are the true dimensions of `data`, because they are
 * the space every coordinate read off the image refers to. `scale` relates
 * that space to the CSS pixels of `SemanticNode.rect`, which is the space
 * actions dispatch in: one image pixel is `1 / scale` CSS pixels.
 */
export interface ScreenPixels {
  readonly data: Uint8Array;
  readonly mediaType: 'image/png';
  readonly width: number;
  readonly height: number;
  /** Image pixels per CSS pixel; 1 for a CSS-scale capture. */
  readonly scale: number;
  /** `ObservationPixels.scroll`: where the viewport's top-left corner sits in a capture of the whole page. */
  readonly scroll?: { readonly x: number; readonly y: number };
}

export type Observation = ObservationMetadata & (
  | {
      readonly kind: 'semantic';
      readonly tree: SemanticNode;
      readonly truncated: boolean;
      readonly keyboardVisible?: boolean;
      readonly pixels?: ScreenPixels;
    }
  | {
      readonly kind: 'pixels';
      readonly pixels: ScreenPixels;
    }
);

interface ObservationMetadata {
  readonly withheld?: string;
  readonly root: NodeRef;
  readonly location?: string;
  readonly tabs?: { readonly count: number; readonly active: number };
  readonly revision: string;
  readonly capturedAt: string;
  readonly viewport: ViewportSize;
}

export interface SessionApp {
  navigate(url: string, operation: EngineCall, options?: unknown): Promise<void>;
  back(operation: EngineCall): Promise<void>;
  resize(size: ViewportSize, operation: EngineCall): Promise<void>;
  switchTab(index: number, operation: EngineCall): Promise<void>;
  closeTab(index: number, operation: EngineCall): Promise<void>;
  readonly hasOpen: boolean;
  open(operation: EngineCall, options: unknown): Promise<void>;
  close(operation: EngineCall): Promise<void>;
  reset(operation: EngineCall): Promise<void>;
}

export interface SessionWindows {
  readonly addressable: boolean;
  readonly opens: boolean;
  list(operation: SessionCall): Promise<EngineScreenList>;
  focus(id: string, operation: EngineCall): Promise<void>;
  close(id: string, operation: EngineCall): Promise<void>;
  open(operation: EngineCall): Promise<EngineScreen>;
  readonly hasUrl: boolean;
  url(operation: SessionCall): Promise<string>;
  title(operation: SessionCall): Promise<string>;
}

export interface SessionArtifacts {
  readonly screenshot?: ((label: string | undefined, operation: SessionCall, options?: EngineScreenshotOptions) => Promise<string>) | undefined;
  readonly startVideo?: ((operation: SessionCall) => Promise<void>) | undefined;
  readonly stopVideo?: ((operation: EngineCall, options?: { readonly discard?: boolean }) => Promise<readonly SessionVideoSegment[]>) | undefined;
}

export interface AppNetworkEvent {
  readonly method: string;
  readonly url: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly error?: string;
  readonly resourceType?: string;
  readonly durationMs?: number;
  readonly startedAt?: string;
  readonly contentType?: string;
  readonly responseBytes?: number;
  readonly responseBody?: string;
  readonly urlCut?: boolean;
}

export interface AppLogRoute {
  push(entry: AppLogEntry): void;
  navigated(line: string): void;
  network(event: AppNetworkEvent): void;
  route(sink: ((event: AppEvent, at: string) => void) | undefined, options?: { readonly traceOnly?: boolean }): void;
}

export interface SessionDownloadEvent {
  readonly data: Blob;
  readonly suggestedFilename?: string;
}

export interface DownloadRoute {
  push(download: SessionDownloadEvent): void;
  route(sink: ((download: SessionDownloadEvent) => void | Promise<void> | (() => Promise<void>)) | undefined): void;
  settled(): Promise<void>;
}

export type AppEvent =
  | { readonly kind: 'log'; readonly entry: AppLogEntry }
  | { readonly kind: 'navigation'; readonly line: string }
  | { readonly kind: 'network'; readonly network: AppNetworkEvent };

export interface ScreenRoute {
  readonly traced: boolean;
  push(snapshot: EngineSnapshot): void;
  route(sink: ((observation: Observation) => void) | undefined): void;
}

export interface EnvironmentFacts {
  push(facts: Readonly<Record<string, string>>): void;
  read(redact: (text: string) => string): Readonly<Record<string, string>> | undefined;
}

export interface TargetSession {
  readonly baseUrl: NormalizedBaseUrl | undefined;
  readonly fileApp: boolean;
  readonly hasObserve: boolean;
  readonly verbs: ReadonlySet<GrammarVerb>;
  readonly actions: ReadonlySet<LocatorActionKind>;
  readonly pointerActions: ReadonlySet<PointerActionKind>;
  readonly tapModifiers: boolean;
  readonly reportsLogs: boolean;
  readonly reportsErrors: boolean;
  readonly domClasses: boolean;
  readonly measuresViewport: boolean;
  observe(operation: SessionCall, options?: EngineObserveOptions & { readonly automated?: boolean }): Promise<Observation>;
  locateNodes(expression: LocatorExpression, operation: SessionCall): Promise<readonly SemanticNode[]>;
  viewportIntersection(ref: NodeRef, operation: EngineCall): Promise<ViewportIntersection>;
  perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void>;
  swipe(action: SwipeAction, operation: EngineCall): Promise<void>;
  rootRef(operation: EngineCall): Promise<NodeRef>;
  performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall): Promise<void>;
  readonly keyboard: {
    type(text: string, options: { readonly replace: boolean }, operation: EngineCall): Promise<void>;
    press(key: string, operation: EngineCall): Promise<void>;
    dismiss(operation: EngineCall): Promise<void>;
  };
  readonly app: SessionApp;
  readonly windows: SessionWindows;
  readonly artifacts: SessionArtifacts;
  readonly appLog: AppLogRoute;
  readonly screens: ScreenRoute;
  readonly environment: EnvironmentFacts;
  readonly downloads: DownloadRoute;
  readonly captureState?: ((operation: EngineCall) => Promise<EngineStorageData>) | undefined;
  readonly restoreState?: ((state: EngineStorageData, operation: SessionCall) => Promise<void>) | undefined;
  throwPending(): void;
  verify<R>(operation: EngineCall, run: (operation: EngineCall) => Promise<R>): Promise<R>;
  settle(operation: EngineCall, options?: { readonly refreshFacts: boolean }): Promise<void>;
  close(operation: EngineCall): Promise<void>;
  extend(step: EngineStepFactory, screen: ScreenScope): EngineExtension | undefined;
}
