import { randomUUID } from 'node:crypto';
import type { Protocol } from 'devtools-protocol';
import { callAborted, EngineError, navigationLabel, raceAbort, sleep, TestError, withTimeout } from '@e2e-dev/core/engine';
import { isolatedReaderScripts, mayAffectGeometry, nodeOp, READER_INIT_SCRIPTS, readSemanticsFunction, REGISTRY_KEY, SECURE_FIELD_SELECTOR, unreachableReason, type NodeOps, type Readiness, type ScrollAlign } from '@e2e-dev/dom';
import { ProtocolError, type Connection, type Session } from '@e2e-dev/dom/cdp';
import type { ClockCall } from '../clock.ts';
import { drawnRatio, readFrame, type FrameRead } from '../frame-transform.ts';
import { browserOfProduct, type BrowserName } from '../browser-connection.ts';
import type { WebMedia } from '../media.ts';
import { invalidState } from '../support.ts';
import { HeldInput, Keyboard, Mouse, Touchscreen, type DragProbe } from './cdp/input.ts';
import { downloadCancelSignal } from './downloads.ts';
import { closedWhileAttaching, isDisconnectedError, isNavigationRaceError, pageCrashed, PageScriptError, PRE_MUTATION_DETACHED, stale } from './errors.ts';
import { clockControl } from './in-page/clock.ts';
import { withOwnBuiltins } from './own-builtins.ts';
import { connectionProblem } from './reachability.ts';

export const WORLD_NAME = '__e2e_web__';

const READER_CHANNEL = `e2e:${randomUUID()}`;
const FRAME_CHANNEL = `e2e:${randomUUID()}`;
const READER_SCRIPTS = isolatedReaderScripts(READER_CHANNEL);

export type WaitUntil = 'commit' | 'domcontentloaded' | 'load' | 'networkidle';

const NETWORK_IDLE_MS = 500;

const CONTEXT_WAIT_MS = 10_000;

const TITLE_TIMEOUT_MS = 250;

const STALLED = Symbol('stalled');
const SHOWN = Symbol('shown');

const UNSPECIFIED_FAILURE = 'Navigation failed';
const CONNECTION_PROBE_MS = 2_000;
const REPLACEMENT_PROBE_MS = 500;

const COMMITTING_PAGE = /Not attached to an active page/;
const COMMIT_RETRY_MS = 10;

const ARM_DRAG_PROBE = `function () {
  if (typeof window.__e2eCleanupDrag === 'function') void window.__e2eCleanupDrag(false);
  let dragEvent = null;
  let didStartDrag = Promise.resolve(false);
  const onDragStart = (event) => { dragEvent = event; };
  const onMouseMove = () => {
    didStartDrag = new Promise((resolve) => {
      setTimeout(() => resolve(dragEvent !== null && !dragEvent.defaultPrevented), 0);
    });
  };
  window.addEventListener('dragstart', onDragStart, { once: true, capture: true });
  window.addEventListener('mousemove', onMouseMove, { once: true, capture: true });
  window.__e2eCleanupDrag = async (inspect) => {
    const started = inspect ? await didStartDrag : false;
    window.removeEventListener('mousemove', onMouseMove, { capture: true });
    window.removeEventListener('dragstart', onDragStart, { capture: true });
    delete window.__e2eCleanupDrag;
    return inspect && (started || (dragEvent !== null && !dragEvent.defaultPrevented));
  };
}`;

const CLEANUP_DRAG_PROBE = `function (inspect) {
  return typeof window.__e2eCleanupDrag === 'function' ? window.__e2eCleanupDrag(inspect) : false;
}`;

function settleScripts(): Promise<void> | undefined {
  if (document.hidden || !document.querySelector('script[async][src]')) return;
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      window.removeEventListener('load', loaded);
      resolve();
    };
    const loaded = (): void => {
      requestAnimationFrame(() => requestIdleCallback(finish));
    };
    const timer = setTimeout(finish, 150);
    if (document.readyState === 'complete') loaded();
    else window.addEventListener('load', loaded, { once: true });
  });
}

const CALL_SELF = 'function (...args) { return this(...args); }';

const GESTURE_OPS: ReadonlySet<keyof NodeOps> = new Set(['focus', 'blur', 'fillValue', 'commitSetValue', 'selectOption', 'setFiles', 'fireInputEvents', 'clearFiles']);

const READ_SEMANTICS_SOURCE = readSemanticsFunction.toString();

const NODE_OP_BIND = withOwnBuiltins(`function () {
  const readSemanticsFunction = this;
  const mayAffectGeometry = ${mayAffectGeometry.toString()};
  const SECURE_FIELD_SELECTOR = ${JSON.stringify(SECURE_FIELD_SELECTOR)};
  const FRAME_CHANNEL = ${JSON.stringify(FRAME_CHANNEL)};
  return ${nodeOp.toString()};
}`);
const CALL_REGISTRY_OP = withOwnBuiltins(`function (id, op, args) {
  const element = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(id)?.deref();
  if (!element?.isConnected) throw new Error(${JSON.stringify(PRE_MUTATION_DETACHED)});
  return this(element, op, args);
}`);
const CALL_PRESSABLE = withOwnBuiltins(`function (id, x, y, checkEnabled) {
  const element = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(id)?.deref();
  if (!element?.isConnected) throw new Error('Node is detached: it is no longer in the document');
  if (checkEnabled) {
    const enabled = this(element, 'checkEnabled', [true]);
    if (!enabled.ok) return enabled;
  }
  return this(element, 'hitTest', [x, y]);
}`);

const CALL_FOLLOW_LABEL = withOwnBuiltins(`function (id) {
  const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
  const element = registry?.get(id)?.deref();
  if (!element?.isConnected) throw new Error('Node is detached: it is no longer in the document');
  const control = this(element, 'followLabel', []);
  if (control === null) return null;
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const existing = control[REF_KEY];
  if (typeof existing === 'string' && registry.get(existing)?.deref() === control) return existing;
  const LABEL_REF_KEY = Symbol.for('e2e.label.ref');
  const alias = control[LABEL_REF_KEY];
  if (typeof alias === 'string' && registry.get(alias)?.deref() === control) return alias;
  const next = 'label-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
  control[LABEL_REF_KEY] = next;
  registry.set(next, new WeakRef(control));
  return next;
}`);

const FRAME_BOX = `function (x, y, hitTest, scrollAlign) {
  const mayAffectGeometry = ${mayAffectGeometry.toString()};
  const translationOf = (style, element) => {
    if (!style.translate || style.translate === 'none') return undefined;
    const found = [];
    let current = '';
    let depth = 0;
    for (const char of style.translate) {
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      if (char === ' ' && depth === 0) {
        found.push(current);
        current = '';
      } else {
        current += char;
      }
    }
    const [tx, ty = '0px', tz = '0px'] = [...found, current];
    const resolve = (value, size) => value.replace(/(-?[0-9.]+)%/g, (_, share) => (parseFloat(share) * size) / 100 + 'px');
    return 'translate3d(' + resolve(tx, element.offsetWidth ?? 0) + ',' + resolve(ty, element.offsetHeight ?? 0) + ',' + tz + ')';
  };
  const matrixOf = (style, element) => {
    if (typeof DOMMatrix !== 'function') return undefined;
    const parts = [];
    const translation = translationOf(style, element);
    if (translation !== undefined) parts.push(translation);
    if (style.rotate && style.rotate !== 'none') {
      const turn = style.rotate.split(' ');
      parts.push(turn.length === 1 ? 'rotate(' + turn[0] + ')' : turn.length === 2 ? 'rotate' + turn[0].toUpperCase() + '(' + turn[1] + ')' : 'rotate3d(' + turn.join(',') + ')');
    }
    if (style.scale && style.scale !== 'none') {
      const [sx, sy = sx, sz = '1'] = style.scale.split(' ');
      parts.push('scale3d(' + sx + ',' + sy + ',' + sz + ')');
    }
    if (style.transform && style.transform !== 'none') parts.push(style.transform);
    if (parts.length === 0) return undefined;
    try {
      return new DOMMatrix(parts.join(' '));
    } catch (cause) {
      if (translation === undefined) throw cause;
      return parts.length === 1 ? undefined : new DOMMatrix(parts.slice(1).join(' '));
    }
  };
  const zoomOf = (computed) => {
    const value = parseFloat(computed.zoom);
    return Number.isFinite(value) && value > 0 ? value : 1;
  };
  const above = (element) => element.assignedSlot ?? element.parentElement ?? (element.getRootNode().host ?? null);
  const topSelector = [':modal', ':popover-open', ':fullscreen'].filter((selector) => {
    try {
      Element.prototype.matches.call(this, selector);
      return true;
    } catch {
      return false;
    }
  }).join(', ');
  const onTop = (element) => topSelector !== '' && Element.prototype.matches.call(element, topSelector);
  const drawsTransform = (element, computed) => computed.display !== 'contents' && (computed.display !== 'inline' || element === this || element instanceof SVGElement);
  const laidAt = (element) => {
    let x = 0;
    let y = 0;
    for (let at = element; at instanceof HTMLElement; at = at.offsetParent) {
      x += at.offsetLeft;
      y += at.offsetTop;
      const parent = at.offsetParent;
      if (parent instanceof HTMLElement) {
        x += parent.clientLeft - parent.scrollLeft;
        y += parent.clientTop - parent.scrollTop;
      }
    }
    return { x, y };
  };
  const levelOf = (element, computed) => {
    const origin = computed.transformOrigin.split(' ').map((part) => parseFloat(part) || 0);
    const perspective = parseFloat(computed.perspective);
    const perspectiveOrigin = computed.perspectiveOrigin.split(' ').map((part) => parseFloat(part) || 0);
    return { element, matrix: matrixOf(computed, element), origin, perspective: perspective > 0 ? perspective : undefined, perspectiveOrigin };
  };
  const measure = () => {
    const style = getComputedStyle(this);
    const width = this.offsetWidth;
    const height = this.offsetHeight;
    let zoom = zoomOf(style);
    const levels = [levelOf(this, style)];
    const hasGeoAnim = (el) => Element.prototype.getAnimations?.call(el).some((animation) => (animation.pending || animation.playState === 'running') && mayAffectGeometry(animation)) ?? false;
    let animated = hasGeoAnim(this);
    let layered = onTop(this);
    for (let at = above(this); at !== null; at = above(at)) {
      const atStyle = getComputedStyle(at);
      zoom *= zoomOf(atStyle);
      if (layered) continue;
      if (!animated && hasGeoAnim(at)) animated = true;
      layered = onTop(at);
      if (!drawsTransform(at, atStyle)) continue;
      const level = levelOf(at, atStyle);
      if (level.matrix !== undefined || level.perspective !== undefined) levels.push(level);
    }
    const offsets = levels.map((level, index) => {
      const next = levels[index + 1];
      if (next === undefined) return { x: 0, y: 0 };
      const inner = laidAt(level.element);
      const outer = laidAt(next.element);
      return { x: inner.x - outer.x, y: inner.y - outer.y };
    });
    const map = (px, py) => {
      let mapped = { x: px, y: py };
      for (let index = 0; index < levels.length; index += 1) {
        const { element, matrix, origin } = levels[index];
        const next = levels[index + 1];
        const offset = offsets[index];
        const deep = next?.perspective !== undefined && next.element === above(element) && typeof DOMMatrix === 'function';
        if (matrix === undefined && !deep) {
          mapped = { x: mapped.x + offset.x, y: mapped.y + offset.y };
          continue;
        }
        let step = new DOMMatrix();
        if (deep) {
          const [ox = 0, oy = 0] = next.perspectiveOrigin;
          step = step.translate(ox, oy).multiply(new DOMMatrix('perspective(' + next.perspective + 'px)')).translate(-ox, -oy);
        }
        step = step.translate(offset.x, offset.y);
        if (matrix !== undefined) step = step.translate(origin[0] ?? 0, origin[1] ?? 0, origin[2] ?? 0).multiply(matrix).translate(-(origin[0] ?? 0), -(origin[1] ?? 0), -(origin[2] ?? 0));
        const at = step.transformPoint({ x: mapped.x, y: mapped.y, z: 0, w: 1 });
        const w = at.w === 0 ? 1 : at.w;
        mapped = { x: at.x / w, y: at.y / w };
      }
      return { x: mapped.x * zoom, y: mapped.y * zoom };
    };
    const corners = [map(0, 0), map(width, 0), map(0, height), map(width, height)];
    const zero = corners[0];
    const unitX = map(1, 0);
    const unitY = map(0, 1);
    const scaled = [unitX.x - zero.x - 1, unitX.y - zero.y, unitY.x - zero.x, unitY.y - zero.y - 1].some((delta) => Math.abs(delta) > 1e-6);
    const bounds = this.getBoundingClientRect();
    const left = bounds.left - Math.min(...corners.map((corner) => corner.x));
    const top = bounds.top - Math.min(...corners.map((corner) => corner.y));
    const inner = map(this.clientLeft + (parseFloat(style.paddingLeft) || 0) + x, this.clientTop + (parseFloat(style.paddingTop) || 0) + y);
    return {
      point: { x: left + inner.x, y: top + inner.y },
      box: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height },
      animated,
      scaled,
    };
  };
  const checkHit = (point) => {
    if (!this.checkVisibility({ visibilityProperty: true })) return false;
    const closed = globalThis[Symbol.for('e2e.closedShadowRoots')];
    const root = document.documentElement;
    const inherited = root === null ? 1 : (root.currentCSSZoom ?? 1) / (parseFloat(getComputedStyle(root).zoom) || 1);
    const scale = Number.isFinite(inherited) && inherited > 0 ? inherited : 1;
    const x = point.x * scale;
    const y = point.y * scale;
    let at = document.elementFromPoint(x, y);
    for (let depth = 0; at !== null && depth < 32; depth += 1) {
      const shadow = at.shadowRoot ?? closed?.get(at);
      const found = shadow?.elementFromPoint(x, y) ?? null;
      if (found === null || found === at) break;
      at = found;
    }
    return at === this;
  };
  let measured = measure();
  if (scrollAlign !== undefined && scrollAlign !== null && !checkHit(measured.point)) {
    this.scrollIntoView({ block: scrollAlign, inline: scrollAlign, behavior: 'instant' });
    measured = measure();
    const aim = (size) => scrollAlign === 'start' ? Math.min(16, size / 2) : scrollAlign === 'end' ? Math.max(size - 16, size / 2) : size / 2;
    const scrolling = document.scrollingElement ?? document.documentElement;
    for (let box = above(this); box !== null; box = above(box)) {
      if (box === scrolling) continue;
      const flow = getComputedStyle(box);
      const scrollsX = flow.overflowX !== 'visible' && flow.overflowX !== 'clip' && box.scrollWidth > box.clientWidth;
      const scrollsY = flow.overflowY !== 'visible' && flow.overflowY !== 'clip' && box.scrollHeight > box.clientHeight;
      if (!scrollsX && !scrollsY) continue;
      const rect = box.getBoundingClientRect();
      const left = rect.left + box.clientLeft;
      const top = rect.top + box.clientTop;
      const outX = scrollsX && (measured.point.x < left || measured.point.x >= left + box.clientWidth);
      const outY = scrollsY && (measured.point.y < top || measured.point.y >= top + box.clientHeight);
      if (!outX && !outY) continue;
      box.scrollBy({
        left: outX ? measured.point.x - left - aim(box.clientWidth) : 0,
        top: outY ? measured.point.y - top - aim(box.clientHeight) : 0,
        behavior: 'instant',
      });
      measured = measure();
    }
    const viewW = scrolling?.clientWidth ?? innerWidth;
    const viewH = scrolling?.clientHeight ?? innerHeight;
    const outX = measured.point.x < 0 || measured.point.x >= viewW;
    const outY = measured.point.y < 0 || measured.point.y >= viewH;
    if (outX || outY) {
      window.scrollBy({
        left: outX ? measured.point.x - aim(viewW) : 0,
        top: outY ? measured.point.y - aim(viewH) : 0,
        behavior: 'instant',
      });
      measured = measure();
    }
  }
  const { point, box, animated, scaled } = measured;
  return { ...point, hit: hitTest ? checkHit(point) : true, box, animated, scaled };
}`;

const READ_FRAME = `function () { return (${readFrame.toString()})(this); }`;

export interface CdpFrame {
  readonly frameId: string;
  readonly parentId: string | undefined;
  readonly session: Session;
  readonly url: string;
  readonly name: string;
  readonly loaderId: string;
  readonly loading: boolean;
  readonly mainWorldId: number | undefined;
  readonly isolatedWorldId: number | undefined;
}

interface FrameState {
  frameId: string;
  parentId: string | undefined;
  session: Session;
  url: string;
  name: string;
  loaderId: string;
  unreachableUrl: string | undefined;
  loadError: string | undefined;
  lifecycle: Set<string>;
  loading: boolean;
  mainWorldId: number | undefined;
  isolatedWorldId: number | undefined;
  isolated: Promise<number> | undefined;
  functions: Map<string, { readonly contextId: number; readonly handle: Promise<string> }>;
}

interface InflightRequest {
  readonly sessionId: string;
  readonly frameId: string | undefined;
  readonly loaderId: string;
}

export interface CdpDialog {
  type(): 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message(): string;
  defaultValue(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}

export interface FileChooser {
  readonly session: Session;
  readonly frameId: string;
  readonly backendNodeId: number | undefined;
}

export interface ChildSessionInfo {
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
}

export type ChildSessionHook = (session: Session, info: ChildSessionInfo) => void | Promise<void>;

export interface PageEmulation {
  readonly viewport?: { readonly width: number; readonly height: number } | null;
  readonly deviceScaleFactor?: number;
  readonly media?: WebMedia;
  readonly userAgent?: string;
  readonly locale?: string;
  readonly timezoneId?: string;
  readonly touchscreen?: boolean;
}

type EmulationChange = 'viewport' | 'media' | 'touchscreen';

export interface CdpPageOptions extends PageEmulation {
  readonly remote?: boolean;
  readonly connection: Connection;
  readonly targetId: string;
  readonly browserContextId?: string;
  readonly sessionId?: string;
  readonly held?: HeldInput;
  readonly initScripts?: readonly string[];
  readonly runInitScriptsNow?: boolean;
  readonly recovered?: boolean;
  readonly onDialog?: (dialog: CdpDialog) => void;
  readonly routes?: { heldDocument(frameId: string): string | undefined };
  readonly onSession?: ChildSessionHook;
  readonly childSettleDeadline?: number;
  readonly childSettleSignal?: AbortSignal;
}

export interface NavigateOptions {
  readonly waitUntil?: WaitUntil;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly checkRouteAbort?: () => string | undefined;
  readonly appUnreachable?: boolean;
  readonly settleScripts?: boolean;
  readonly referrer?: string;
}

interface DocumentRequests {
  readonly latest: () => string | undefined;
  readonly off: () => void;
}

export class NavigationError extends Error {
  readonly replacement: string | undefined;

  constructor(readonly errorText: string, readonly url: string, replacement?: string) {
    const label = replacement === undefined ? undefined : navigationLabel(replacement);
    super(`${errorText} at ${url}${label === undefined ? '' : `: the page replaced it with its own navigation to ${label}`}`);
    this.name = 'NavigationError';
    this.replacement = label;
  }
}

function thrown(details: Protocol.Runtime.ExceptionDetails): string {
  const { exception, text } = details;
  return exception?.description ?? (exception?.value === undefined ? text : String(exception.value));
}

function argument(value: unknown): Protocol.Runtime.CallArgument {
  if (value === undefined) return {};
  if (typeof value === 'number' && !Number.isFinite(value)) return { unserializableValue: String(value) };
  if (typeof value === 'bigint') return { unserializableValue: `${value}n` };
  return { value };
}

function drawnUpright(border: readonly number[]): boolean {
  const [x1 = Number.NaN, y1 = Number.NaN, x2 = Number.NaN, y2 = Number.NaN, x3 = Number.NaN, y3 = Number.NaN, x4 = Number.NaN, y4 = Number.NaN] = border;
  const near = (value: number): boolean => Math.abs(value) < 0.01;
  return near(y2 - y1) && near(x4 - x1) && near(x3 - x2 - x4 + x1) && near(y3 - y2 - y4 + y1) && x2 > x1 && y4 > y1;
}

type FontFamilies = Protocol.Page.SetFontFamiliesRequest;

const PLATFORM_FONTS: Readonly<Record<'linux' | 'mac' | 'win', FontFamilies>> = {
  linux: { fontFamilies: { standard: 'Times New Roman', fixed: 'Monospace', serif: 'Times New Roman', sansSerif: 'Arial', cursive: 'Comic Sans MS', fantasy: 'Impact' } },
  mac: {
    fontFamilies: { standard: 'Times', fixed: 'Courier', serif: 'Times', sansSerif: 'Helvetica', cursive: 'Apple Chancery', fantasy: 'Papyrus' },
    forScripts: [
      { script: 'jpan', fontFamilies: { standard: 'Hiragino Kaku Gothic ProN', fixed: 'Osaka-Mono', serif: 'Hiragino Mincho ProN', sansSerif: 'Hiragino Kaku Gothic ProN' } },
      { script: 'hang', fontFamilies: { standard: 'Apple SD Gothic Neo', serif: 'AppleMyungjo', sansSerif: 'Apple SD Gothic Neo' } },
      { script: 'hans', fontFamilies: { standard: ',PingFang SC,STHeiti', serif: 'Songti SC', sansSerif: ',PingFang SC,STHeiti', cursive: 'Kaiti SC' } },
      { script: 'hant', fontFamilies: { standard: ',PingFang TC,Heiti TC', serif: 'Songti TC', sansSerif: ',PingFang TC,Heiti TC', cursive: 'Kaiti TC' } },
    ],
  },
  win: {
    fontFamilies: { standard: 'Times New Roman', fixed: 'Consolas', serif: 'Times New Roman', sansSerif: 'Arial', cursive: 'Comic Sans MS', fantasy: 'Impact' },
    forScripts: [
      { script: 'cyrl', fontFamilies: { standard: 'Times New Roman', fixed: 'Courier New', serif: 'Times New Roman', sansSerif: 'Arial' } },
      { script: 'arab', fontFamilies: { fixed: 'Courier New', sansSerif: 'Segoe UI' } },
      { script: 'grek', fontFamilies: { standard: 'Times New Roman', fixed: 'Courier New', serif: 'Times New Roman', sansSerif: 'Arial' } },
      { script: 'jpan', fontFamilies: { standard: ',Meiryo,Yu Gothic', fixed: 'MS Gothic', serif: ',Yu Mincho,MS PMincho', sansSerif: ',Meiryo,Yu Gothic' } },
      { script: 'hang', fontFamilies: { standard: 'Malgun Gothic', fixed: 'Gulimche', serif: 'Batang', sansSerif: 'Malgun Gothic', cursive: 'Gungsuh' } },
      { script: 'hans', fontFamilies: { standard: 'Microsoft YaHei', fixed: 'NSimsun', serif: 'Simsun', sansSerif: 'Microsoft YaHei', cursive: 'KaiTi' } },
      { script: 'hant', fontFamilies: { standard: 'Microsoft JhengHei', fixed: 'MingLiU', serif: 'PMingLiU', sansSerif: 'Microsoft JhengHei', cursive: 'DFKai-SB' } },
    ],
  },
};

interface BrowserPlatformInfo {
  readonly browser: BrowserName;
  readonly fonts: FontFamilies | undefined;
  readonly isMac: boolean;
  readonly headless: boolean;
  readonly isolatedEngine: boolean;
}

const browserPlatformInfo = new WeakMap<Connection, Promise<BrowserPlatformInfo>>();

export function usesIsolatedEngine(version: object): boolean {
  return !('moliVersion' in version);
}

function browserInfoFor(connection: Connection): Promise<BrowserPlatformInfo> {
  let info = browserPlatformInfo.get(connection);
  if (info === undefined) {
    info = connection.root.send('Browser.getVersion').then((version) => {
      const { userAgent } = version;
      const browser = browserOfProduct(version.product);
      const isMac = userAgent.includes('Macintosh');
      const isolatedEngine = usesIsolatedEngine(version);
      if (!userAgent.includes('HeadlessChrome')) return { browser, fonts: undefined, isMac, headless: false, isolatedEngine };
      if (userAgent.includes('Windows')) return { browser, fonts: PLATFORM_FONTS.win, isMac, headless: true, isolatedEngine };
      return { browser, fonts: isMac ? PLATFORM_FONTS.mac : PLATFORM_FONTS.linux, isMac, headless: true, isolatedEngine };
    }, () => ({ browser: 'chromium', fonts: undefined, isMac: process.platform === 'darwin', headless: false, isolatedEngine: true }));
    browserPlatformInfo.set(connection, info);
  }
  return info;
}

let objectGroups = 0;

export function newObjectGroup(): string {
  objectGroups += 1;
  return `${WORLD_NAME}${objectGroups}`;
}

const CLOCK_INSTALL = `if (!('__pwClock' in globalThis)) (${clockControl.toString()})(undefined, ${JSON.stringify(FRAME_CHANNEL)});`;

const CLOCK_REPLAY_KEY = 'e2e.clockReplay';

const CLOCK_REPLAY = `function (call, at) {
  const key = Symbol.for(${JSON.stringify(CLOCK_REPLAY_KEY)});
  let replay = globalThis[key];
  if (replay === undefined) {
    const NativeDate = Date;
    replay = { realNow: '__pwClock' in globalThis ? undefined : () => NativeDate.now(), at: undefined, ahead: 0, paused: false };
    Object.defineProperty(globalThis, key, { value: replay });
  }
  ${CLOCK_INSTALL}
  const controller = globalThis.__pwClock.controller;
  try {
    // What the call before ran ahead to reach this moment comes back off: only the time up to this call passed before it.
    if (!replay.paused && replay.at !== undefined) controller.shift(Math.max(0, at - replay.at) - replay.ahead);
    replay.ahead = 0;
    replay.at = at;
    if (call.method === 'resume') {
      controller.resume();
      replay.paused = false;
    } else {
      // Pin now() to call.ms before pausing so realNow() ticking between calls cannot push current past call.ms and abort the pause.
      if (call.method === 'pauseAt') controller.setFixedTime(call.ms);
      // No timer is due yet, so a call that advances the clock has nothing to fire: it settles with nothing to report.
      controller[call.method](call.ms)?.catch(() => {});
      if (call.method === 'pauseAt') {
        controller.setSystemTime(call.ms);
        replay.paused = true;
      }
      if (call.method === 'install') replay.paused = false;
    }
    if (!replay.paused && replay.realNow !== undefined) {
      replay.ahead = Math.max(0, replay.realNow() - at);
      controller.shift(replay.ahead);
    }
  } catch {}
}`;

const CLOCK_RESTORE = `async function (calls, now) {
  if (!('__pwClock' in globalThis)) {
    for (const { call, at } of calls) (${CLOCK_REPLAY})(call, at);
    return;
  }
  const controller = globalThis.__pwClock.controller;
  let moment = now;
  for (const { call, at } of calls) {
    if (controller.running()) controller.shift(at - moment);
    moment = at;
    try {
      await (call.method === 'resume' ? controller.resume() : controller[call.method](call.ms));
    } catch (error) {
      reportError(error);
    }
  }
  if (controller.running()) controller.shift(now - moment);
}`;

function initScript(source: string): string {
  return `(() => {\n${source}\n})();`;
}

export function clockScript(calls: readonly ClockCall[], at: number = Date.now()): string {
  return calls.map((call) => `(${CLOCK_REPLAY})(${JSON.stringify(call)}, ${at});`).join('\n');
}

function buildUserAgentMetadata(userAgent: string): Protocol.Emulation.UserAgentMetadata {
  const androidMatch = /Android (\d+(?:\.\d+)?(?:\.\d+)?)/.exec(userAgent);
  const iPhoneMatch = /iPhone OS (\d+(?:_\d+)?)/.exec(userAgent);
  const iPadMatch = /iPad; CPU OS (\d+(?:_\d+)?)/.exec(userAgent);
  const macOSMatch = /Mac OS X (\d+(?:_\d+)?(?:_\d+)?)/.exec(userAgent);
  const windowsMatch = /Windows\D+(\d+(?:\.\d+)?(?:\.\d+)?)/.exec(userAgent);
  let platform = 'Windows';
  let platformVersion = '';
  let architecture = 'x86';
  if (androidMatch !== null) {
    platform = 'Android';
    platformVersion = androidMatch[1]!;
    architecture = 'arm';
  } else if (iPhoneMatch !== null) {
    platform = 'iOS';
    platformVersion = iPhoneMatch[1]!;
    architecture = 'arm';
  } else if (iPadMatch !== null) {
    platform = 'iOS';
    platformVersion = iPadMatch[1]!;
    architecture = 'arm';
  } else if (macOSMatch !== null) {
    platform = 'macOS';
    platformVersion = macOSMatch[1]!;
    if (!userAgent.includes('Intel')) architecture = 'arm';
  } else if (windowsMatch !== null) {
    platform = 'Windows';
    platformVersion = windowsMatch[1]!;
  } else if (userAgent.toLowerCase().includes('linux')) {
    platform = 'Linux';
  }
  if (userAgent.includes('ARM')) architecture = 'arm';
  return { mobile: false, model: '', architecture, platform, platformVersion };
}

export function userAgentOverride(browser: BrowserName, userAgent: string | undefined, locale: string | undefined): Protocol.Emulation.SetUserAgentOverrideRequest | undefined {
  if (userAgent === undefined && locale === undefined) return undefined;
  return {
    userAgent: userAgent ?? '',
    ...(locale === undefined ? {} : { acceptLanguage: locale }),
    ...(userAgent === undefined || browser !== 'chromium' ? {} : { userAgentMetadata: buildUserAgentMetadata(userAgent) }),
  };
}

export function addReaderScripts(session: Session, isolatedEngine: boolean, recovered: boolean): Promise<unknown>[] {
  const inPage = recovered ? {} : { runImmediately: true };
  if (!isolatedEngine) return READER_INIT_SCRIPTS.map((source) => session.send('Page.addScriptToEvaluateOnNewDocument', { source, ...inPage }));
  return [
    session.send('Page.addScriptToEvaluateOnNewDocument', { source: READER_SCRIPTS.receiver + READER_SCRIPTS.replay, worldName: WORLD_NAME, runImmediately: true }),
    session.send('Page.addScriptToEvaluateOnNewDocument', { source: READER_SCRIPTS.hook, ...inPage }),
  ];
}

export function paintsWithoutWorld(frame: Pick<CdpFrame, 'mainWorldId' | 'url'>): boolean {
  return frame.mainWorldId === undefined && frame.url !== '' && frame.url !== 'about:blank';
}

export class CdpPage {
  readonly connection: Connection;
  readonly targetId: string;
  readonly browserContextId: string | undefined;
  readonly session: Session;
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly touchscreen: Touchscreen;
  readonly held: HeldInput;
  readonly browser: BrowserName;
  readonly isolatedEngine: boolean;
  private readonly remote: boolean;
  private mainFrameId: string;
  private readonly frameStates = new Map<string, FrameState>();
  private readonly sessions = new Map<string, { readonly session: Session; readonly info: ChildSessionInfo; readonly offs: (() => void)[] }>();
  private readonly childParents = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly urlHandlers = new Set<(url: string) => void>();
  private readonly chooserWaits: ((chooser: FileChooser) => void)[] = [];
  private chooserTurn: Promise<unknown> = Promise.resolve();
  private readonly initScripts: string[];
  private readonly clockCalls: { readonly call: ClockCall; readonly at: number; readonly sampledAt: number }[] = [];
  private readonly clockCallsSeen = new Map<string, number>();
  private clockRestore: Promise<unknown> = Promise.resolve();
  private readonly runInitScriptsNow: boolean;
  private recovering: boolean;
  private emulation: PageEmulation;
  private readonly onDialog: ((dialog: CdpDialog) => void) | undefined;
  private readonly onSession: ChildSessionHook | undefined;
  private readonly routes: { heldDocument(frameId: string): string | undefined } | undefined;
  private readonly openDialogs: { readonly session: Session; open: boolean; decided: boolean }[] = [];
  private closed = false;
  private crashedFlag = false;
  private titleRead: { readonly read: Promise<string>; readonly startedAt: number } | undefined;
  private crashes = 0;
  private mainFrameNavigating = false;
  private pendingDocument: { readonly key: string; readonly url: string } | undefined;
  private readonly seenMainLoaders = new Set<string>();
  private pendingErrorNavigation: { readonly beforeCommit: number } | undefined;
  private failedMainDocument: { readonly loaderId: string; readonly errorText: string } | undefined;
  private documents = 0;
  private withinDocument = 0;
  private movedWithinDocument = 0;
  private readonly subframeTraversals = new Set<string>();
  private movedSubframe: { readonly frameId: string; readonly loaderId: string | undefined } | undefined;
  private readonly inflight = new Map<string, InflightRequest>();
  private readonly documentRequests = new Map<string, string>();
  private networkQuietSince = Date.now();
  private networkIdleLoader: string | undefined;
  private scriptLoader: string | undefined;
  private readonly rootOffs: (() => void)[] = [];
  private readonly failedSessions = new WeakSet<Session>();
  private readonly pendingChildren = new Set<Promise<void>>();
  private readonly crashedSessions = new WeakSet<Session>();

  private constructor(options: CdpPageOptions, session: Session, { browser, isMac, isolatedEngine }: BrowserPlatformInfo) {
    this.connection = options.connection;
    this.targetId = options.targetId;
    this.browserContextId = options.browserContextId;
    this.session = session;
    this.held = options.held ?? new HeldInput();
    this.browser = browser;
    this.isolatedEngine = isolatedEngine;
    this.remote = options.remote === true;
    this.keyboard = new Keyboard(session, this.held, isMac && browser !== 'firefox');
    this.mouse = new Mouse(session, this.keyboard, this.held, this.createDragProbe());
    this.touchscreen = new Touchscreen(session, this.keyboard, this.mouse, this.remote);
    this.mainFrameId = options.targetId;
    this.initScripts = (options.initScripts ?? []).map(initScript);
    this.runInitScriptsNow = options.runInitScriptsNow === true;
    this.recovering = options.recovered === true;
    this.emulation = {
      ...(options.viewport === undefined ? {} : { viewport: options.viewport }),
      ...(options.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: options.deviceScaleFactor }),
      ...(options.media === undefined ? {} : { media: options.media }),
      ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }),
      ...(options.locale === undefined ? {} : { locale: options.locale }),
      ...(options.timezoneId === undefined ? {} : { timezoneId: options.timezoneId }),
      ...(options.touchscreen === true ? { touchscreen: true } : {}),
    };
    this.onDialog = options.onDialog;
    this.routes = options.routes;
    this.onSession = options.onSession;
  }

  static async attach(options: CdpPageOptions): Promise<CdpPage> {
    const { connection } = options;
    const [info, sessionId] = await Promise.all([
      browserInfoFor(connection),
      options.sessionId === undefined
        ? connection.root.send('Target.attachToTarget', { targetId: options.targetId, flatten: true }).then((res) => res.sessionId)
        : Promise.resolve(options.sessionId),
    ]);
    const page = new CdpPage(options, connection.session(sessionId), info);
    page.watchRoot();
    try {
      await page.setUpSession(page.session, { targetId: options.targetId, type: 'page', url: '' }, true, page.recovering);
      const settleDeadline = options.childSettleDeadline ?? (Date.now() + 2_000);
      const settleSignal = options.childSettleSignal;
      while (page.pendingChildren.size > 0) {
        if (settleSignal?.aborted === true) break;
        const remaining = settleDeadline - Date.now();
        if (remaining <= 0) break;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        const settled = await Promise.race([
          Promise.all(Array.from(page.pendingChildren)).then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), remaining);
            if (settleSignal !== undefined) {
              onAbort = () => resolve(false);
              settleSignal.addEventListener('abort', onAbort, { once: true });
            }
          }),
        ]);
        clearTimeout(timer);
        if (onAbort !== undefined) settleSignal?.removeEventListener('abort', onAbort);
        if (!settled) break;
      }
      page.recovering = false;
      if (page.isClosed()) {
        throw closedWhileAttaching();
      }
    } catch (cause) {
      page.markClosed();
      throw cause;
    }
    return page;
  }

  isClosed(): boolean {
    return this.closed;
  }

  throwIfCrashed(afterSend = false): void {
    if (this.crashedFlag) throw pageCrashed(afterSend);
  }

  onClose(handler: () => void): () => void {
    if (this.closed) handler();
    else this.closeHandlers.add(handler);
    return () => void this.closeHandlers.delete(handler);
  }

  onUrl(handler: (url: string) => void): () => void {
    this.urlHandlers.add(handler);
    return () => void this.urlHandlers.delete(handler);
  }

  allSessions(): Session[] {
    return [...this.sessions.values()].filter(({ info }) => info.type === 'page' || info.type === 'iframe').map(({ session }) => session);
  }

  get generation(): number {
    return this.documents;
  }

  hasOpenDialog(): boolean {
    return this.openDialogs.some((dialog) => dialog.open);
  }

  get mainFrame(): string {
    return this.mainFrameId;
  }

  frame(frameId: string): CdpFrame | undefined {
    return this.frameStates.get(frameId);
  }

  frames(): CdpFrame[] {
    const out: CdpFrame[] = [];
    const visit = (frameId: string): void => {
      const frame = this.frameStates.get(frameId);
      if (frame === undefined) return;
      out.push(frame);
      for (const child of this.frameStates.values()) if (child.parentId === frameId) visit(child.frameId);
    };
    visit(this.mainFrameId);
    return out;
  }

  setupFailed(frameId: string): boolean {
    const frame = this.frameStates.get(frameId);
    return frame !== undefined && this.failedSessions.has(frame.session);
  }

  sessionCrashed(session: Session): boolean {
    return this.crashedSessions.has(session);
  }

  childFrames(frameId: string): CdpFrame[] {
    return [...this.frameStates.values()].filter((frame) => frame.parentId === frameId);
  }

  url(): string {
    return this.frameStates.get(this.mainFrameId)?.url ?? '';
  }

  private evaluationStalled(): boolean {
    return this.mainFrameNavigating || this.hasOpenDialog();
  }

  private stallHeld(): boolean {
    if (this.openDialogs.some((dialog) => dialog.open && !dialog.decided)) return true;
    return this.mainFrameNavigating && this.routes?.heldDocument(this.mainFrameId) !== undefined;
  }

  private loadingTitle(): string {
    const url = this.pendingDocument?.url ?? this.routes?.heldDocument(this.mainFrameId);
    return this.mainFrameNavigating && url !== undefined ? `Loading ${url}` : '';
  }

  private waitForStall(): { readonly promise: Promise<''>; readonly cancel: () => void } {
    let cancel = (): void => undefined;
    const promise = new Promise<''>((resolve) => {
      const check = (): void => {
        if (!this.evaluationStalled()) return;
        this.listeners.delete(check);
        resolve('');
      };
      cancel = () => {
        this.listeners.delete(check);
      };
      this.listeners.add(check);
      check();
    });
    return { promise, cancel };
  }

  async title(options?: { readonly timeoutMs: number; readonly signal: AbortSignal }): Promise<string> {
    if (options === undefined) {
      if (this.crashedFlag) return '';
      if (this.evaluationStalled()) return this.loadingTitle();
      for (let tries = 0; tries < 3; tries += 1) {
        const stall = this.waitForStall();
        try {
          const { read, startedAt } = this.titleRead ?? this.readTitle();
          const timer = new Promise<typeof SHOWN>((resolve) => setTimeout(() => resolve(SHOWN), Math.max(0, startedAt + TITLE_TIMEOUT_MS - Date.now())).unref());
          const title = await Promise.race([read, timer, stall.promise.then(() => this.loadingTitle())]);
          if (title === SHOWN) return await this.shownTitle();
          return typeof title === 'string' ? title : '';
        } catch (cause) {
          if (this.crashedFlag) return '';
          if (this.evaluationStalled()) return this.loadingTitle();
          if (this.closed || !isNavigationRaceError(cause)) throw cause;
        } finally {
          stall.cancel();
        }
      }
      return '';
    }
    const deadline = Date.now() + options.timeoutMs;
    for (let raceRetries = 0; ;) {
      if (this.evaluationStalled()) {
        const loading = this.loadingTitle();
        if (loading !== '' || this.stallHeld()) return loading;
        await this.waitFor(() => (!this.evaluationStalled() || this.stallHeld() || this.loadingTitle() !== '' ? true : undefined), Math.max(1, deadline - Date.now()), 'page title', options.signal);
        continue;
      }
      const stall = this.waitForStall();
      try {
        const read = this.evaluateIsolated<string>(this.mainFrameId, 'document.title');
        read.catch(() => undefined);
        const title = await this.raceWait(Promise.race([read, stall.promise.then(() => STALLED)]), Math.max(1, deadline - Date.now()), options.signal, 'page title');
        if (title === STALLED) continue;
        return typeof title === 'string' ? title : '';
      } catch (cause) {
        if (this.closed || options.signal.aborted || Date.now() >= deadline) throw cause;
        if (this.evaluationStalled()) continue;
        if (!isNavigationRaceError(cause) || ++raceRetries >= 3) throw cause;
      } finally {
        stall.cancel();
      }
    }
  }

  private readTitle(): { readonly read: Promise<string>; readonly startedAt: number } {
    const read = this.evaluateIsolated<string>(this.mainFrameId, 'document.title');
    const pending = { read, startedAt: Date.now() };
    this.titleRead = pending;
    const settled = (): void => {
      if (this.titleRead === pending) this.titleRead = undefined;
    };
    read.then(settled, settled);
    return pending;
  }

  private async shownTitle(): Promise<string> {
    try {
      const history = await Promise.race([
        this.session.send('Page.getNavigationHistory'),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), TITLE_TIMEOUT_MS).unref()),
      ]);
      return history === undefined ? '' : (history.entries[history.currentIndex]?.title ?? '');
    } catch (cause) {
      if (cause instanceof ProtocolError && cause.code === -32000 && COMMITTING_PAGE.test(cause.message)) return '';
      throw cause;
    }
  }

  async nonStallingEvaluate(frameId: string, expression: string): Promise<void> {
    if (this.evaluationStalled()) return;
    const stall = this.waitForStall();
    try {
      const read = this.evaluateIsolated<unknown>(frameId, expression);
      read.catch(() => undefined);
      await Promise.race([read, stall.promise]);
    } finally {
      stall.cancel();
    }
  }

  private live(frameId: string): FrameState {
    if (this.closed) throw invalidState('the tab closed');
    const frame = this.frameStates.get(frameId);
    if (frame === undefined) throw stale(`frame ${frameId} is no longer in the page`);
    return frame;
  }

  private waitFor<T>(ready: () => T | undefined, timeoutMs: number, what: string, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        this.listeners.delete(check);
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
      };
      const check = (): void => {
        try {
          if (this.closed) throw invalidState(`the tab closed while it waited for ${what}`);
          const value = ready();
          if (value === undefined) return;
          done();
          resolve(value);
        } catch (cause) {
          done();
          reject(cause);
        }
      };
      const aborted = (): void => {
        done();
        reject(callAborted(signal!, what));
      };
      if (signal?.aborted) {
        reject(callAborted(signal, what));
        return;
      }
      signal?.addEventListener('abort', aborted, { once: true });
      timer = setTimeout(() => {
        done();
        reject(new EngineError('OPERATION_TIMEOUT', `${what} timed out after ${timeoutMs}ms`, { retryable: false }));
      }, Math.max(1, Math.min(timeoutMs, 2 ** 31 - 1)));
      this.listeners.add(check);
      check();
    });
  }

  private changed(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }

  async mainWorld(frameId: string): Promise<number> {
    const frame = this.live(frameId);
    this.throwIfCrashed();
    if (frame.mainWorldId !== undefined) return frame.mainWorldId;
    return this.waitFor(() => {
      this.throwIfCrashed();
      const now = this.frameStates.get(frameId);
      if (now === undefined) throw stale(`frame ${frameId} is no longer in the page`);
      return now.mainWorldId;
    }, CONTEXT_WAIT_MS, `frame ${frameId}'s document`);
  }

  ensureIsolatedWorld(frameId: string): Promise<number> {
    const frame = this.live(frameId);
    this.throwIfCrashed();
    if (frame.isolatedWorldId !== undefined) return Promise.resolve(frame.isolatedWorldId);
    if (frame.isolated === undefined) {
      const made = frame.session
        .send('Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME, grantUniveralAccess: true })
        .then(({ executionContextId }) => {
          const now = this.frameStates.get(frameId);
          if (now !== undefined && now.isolated === made) now.isolatedWorldId = executionContextId;
          return executionContextId;
        });
      frame.isolated = made;
      made.catch(() => {
        if (frame.isolated === made) frame.isolated = undefined;
      });
    }
    return frame.isolated;
  }

  private async engineWorld(frameId: string): Promise<number> {
    const main = await this.mainWorld(frameId);
    return this.isolatedEngine ? this.ensureIsolatedWorld(frameId) : main;
  }

  private async evaluateIn<T>(frame: FrameState, contextId: number, fn: string | ((...args: never[]) => unknown), args: readonly unknown[], userGesture = false): Promise<T> {
    const source = typeof fn === 'string' ? fn : withOwnBuiltins(fn.toString());
    const gesture = userGesture ? { userGesture } : {};
    const answer = typeof fn === 'string' && args.length === 0
      ? await frame.session.send('Runtime.evaluate', { expression: source, contextId, returnByValue: true, awaitPromise: true, ...gesture })
      : await frame.session.send('Runtime.callFunctionOn', { functionDeclaration: source, executionContextId: contextId, arguments: args.map(argument), returnByValue: true, awaitPromise: true, ...gesture });
    if (answer.exceptionDetails !== undefined) throw new PageScriptError(thrown(answer.exceptionDetails));
    return answer.result.value as T;
  }

  async evaluateMainWorld<T>(frameId: string, fn: string | ((...args: never[]) => unknown), args: readonly unknown[] = [], userGesture = false): Promise<T> {
    const frame = this.live(frameId);
    return this.evaluateIn<T>(frame, await this.mainWorld(frameId), fn, args, userGesture);
  }

  async evaluateEngineWorld<T>(frameId: string, fn: string | ((...args: never[]) => unknown), args: readonly unknown[] = []): Promise<T> {
    const frame = this.live(frameId);
    return this.evaluateIn<T>(frame, await this.engineWorld(frameId), fn, args);
  }

  async evaluateIsolated<T>(frameId: string, fn: string | ((...args: never[]) => unknown), args: readonly unknown[] = []): Promise<T> {
    const frame = this.live(frameId);
    return this.evaluateIn<T>(frame, await this.ensureIsolatedWorld(frameId), fn, args);
  }

  private createDragProbe(): DragProbe {
    let armed: FrameState[] = [];
    const cleanup = async (inspect: boolean): Promise<boolean> => {
      const frames = armed;
      armed = [];
      if (frames.length === 0) return false;
      const results = await Promise.all(frames.map(async (frame) => {
        if (this.frameStates.get(frame.frameId) !== frame || frame.isolatedWorldId === undefined) return false;
        return this.evaluateIn<boolean>(frame, frame.isolatedWorldId, CLEANUP_DRAG_PROBE, [inspect]).catch(() => false);
      }));
      return results.some(Boolean);
    };
    return {
      arm: async () => {
        const live = this.frames()
          .map((frame) => this.frameStates.get(frame.frameId))
          .filter((frame): frame is FrameState => frame !== undefined && frame.mainWorldId !== undefined);
        armed = live;
        await Promise.all(live.map((frame) => this.evaluateIsolated<void>(frame.frameId, ARM_DRAG_PROBE).catch(() => undefined)));
      },
      finish: () => cleanup(true),
      cancel: async () => {
        await cleanup(false);
      },
    };
  }

  private installed(
    frame: FrameState,
    contextId: number,
    source: string,
    evaluate: () => Promise<{ readonly result: Protocol.Runtime.RemoteObject; readonly exceptionDetails?: Protocol.Runtime.ExceptionDetails }> = () =>
      frame.session.send('Runtime.evaluate', { expression: withOwnBuiltins(source), contextId }),
  ): Promise<string> {
    const key = this.isolatedEngine && contextId === frame.mainWorldId ? `main:${source}` : source;
    const cached = frame.functions.get(key);
    if (cached !== undefined && cached.contextId === contextId) return cached.handle;
    const handle = evaluate().then(({ result, exceptionDetails }) => {
      if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
      if (result.objectId === undefined) throw new PageScriptError('the page could not install the engine function');
      return result.objectId;
    });
    frame.functions.set(key, { contextId, handle });
    handle.catch(() => {
      if (frame.functions.get(key)?.handle === handle) frame.functions.delete(key);
    });
    return handle;
  }

  private installedReadSemantics(frame: FrameState, contextId: number): Promise<string> {
    return this.installed(frame, contextId, READ_SEMANTICS_SOURCE);
  }

  private installedNodeOp(frame: FrameState, contextId: number): Promise<string> {
    return this.installed(frame, contextId, NODE_OP_BIND, async () =>
      frame.session.send('Runtime.callFunctionOn', {
        objectId: await this.installedReadSemantics(frame, contextId),
        functionDeclaration: NODE_OP_BIND,
      }),
    );
  }

  private prewarmEngineWorld(frame: FrameState): void {
    if (frame.frameId !== this.mainFrameId) return;
    if (frame.url === '' || frame.url === 'about:blank') return;
    const contextId = this.isolatedEngine ? frame.isolatedWorldId : frame.mainWorldId;
    if (contextId === undefined) return;
    void this.installedReadSemantics(frame, contextId).catch(() => undefined);
  }

  async callNodeOp<K extends keyof NodeOps>(
    frameId: string,
    objectId: string,
    op: K,
    args: Parameters<NodeOps[K]>,
    dispatch?: <T>(input: () => Promise<T>) => Promise<T>,
    world?: 'main',
  ): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    if (world === 'main') {
      return this.withMainWorldNode(frameId, objectId, (mainNode, contextId) =>
        this.runNodeOp(frameId, { objectId: mainNode }, op, args, dispatch, contextId));
    }
    return this.runNodeOp(frameId, { objectId }, op, args, dispatch);
  }

  callRegistryOp<K extends keyof NodeOps>(
    frameId: string,
    registryId: string,
    op: K,
    args: Parameters<NodeOps[K]>,
    dispatch?: <T>(input: () => Promise<T>) => Promise<T>,
  ): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    return this.runNodeOp(frameId, { value: registryId }, op, args, dispatch);
  }

  private async runNodeOp<K extends keyof NodeOps>(
    frameId: string,
    node: Protocol.Runtime.CallArgument,
    op: K,
    args: Parameters<NodeOps[K]>,
    dispatch: <T>(input: () => Promise<T>) => Promise<T> = (input) => input(),
    contextId?: number,
  ): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    const frame = this.live(frameId);
    const objectId = await this.installedNodeOp(frame, contextId ?? await this.engineWorld(frameId));
    const { result, exceptionDetails } = await dispatch(() => frame.session.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: node.objectId === undefined ? CALL_REGISTRY_OP : CALL_SELF,
      arguments: [node, { value: op }, { value: args }],
      userGesture: GESTURE_OPS.has(op),
      returnByValue: true,
      awaitPromise: true,
    }));
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.value as Awaited<ReturnType<NodeOps[K]>>;
  }

  async checkPressable(frameId: string, registryId: string, x: number, y: number, enabled = true): Promise<Readiness> {
    const frame = this.live(frameId);
    const contextId = await this.engineWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installedNodeOp(frame, contextId),
      functionDeclaration: CALL_PRESSABLE,
      arguments: [{ value: registryId }, { value: x }, { value: y }, { value: enabled }],
      returnByValue: true,
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.value as Readiness;
  }

  async followLabel(frameId: string, registryId: string): Promise<string | null> {
    const frame = this.live(frameId);
    const contextId = await this.engineWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installedNodeOp(frame, contextId),
      functionDeclaration: CALL_FOLLOW_LABEL,
      arguments: [{ value: registryId }],
      returnByValue: true,
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return (result.value as string | null) ?? null;
  }

  async callNodeOpForObject(
    frameId: string,
    node: string | { readonly registryId: string },
    op: 'findScrollContainer' | 'watchPointer' | 'watchTouch' | 'guardPress',
    objectGroup: string,
    args: readonly unknown[] = [],
  ): Promise<string | null> {
    const frame = this.live(frameId);
    const contextId = await this.engineWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId: await this.installedNodeOp(frame, contextId),
      functionDeclaration: typeof node === 'string' ? CALL_SELF : CALL_REGISTRY_OP,
      arguments: [typeof node === 'string' ? { objectId: node } : { value: node.registryId }, { value: op }, { value: args }],
      objectGroup,
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.objectId ?? null;
  }

  async callFunction(
    frameId: string,
    source: string,
    args: readonly Protocol.Runtime.CallArgument[],
    options: { readonly returnByValue?: boolean; readonly objectGroup?: string; readonly readSemantics?: boolean } = {},
  ): Promise<Protocol.Runtime.RemoteObject> {
    const frame = this.live(frameId);
    const contextId = await this.engineWorld(frameId);
    const [objectId, readSemanticsId] = options.readSemantics === true
      ? await Promise.all([this.installed(frame, contextId, source), this.installedReadSemantics(frame, contextId)])
      : [await this.installed(frame, contextId, source), undefined];
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: CALL_SELF,
      arguments: readSemanticsId === undefined ? [...args] : [{ objectId: readSemanticsId }, ...args],
      returnByValue: options.returnByValue ?? true,
      awaitPromise: true,
      ...(options.objectGroup === undefined ? {} : { objectGroup: options.objectGroup }),
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result;
  }

  async callOn<T>(frameId: string, objectId: string, functionDeclaration: string, args: readonly unknown[] = []): Promise<T> {
    const frame = this.live(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.callFunctionOn', { objectId, functionDeclaration: withOwnBuiltins(functionDeclaration), arguments: args.map(argument), returnByValue: true, awaitPromise: true });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    return result.value as T;
  }

  async resolveBackendNode(frameId: string, backendNodeId: number, objectGroup?: string, world?: 'isolated'): Promise<string> {
    const frame = this.live(frameId);
    const executionContextId = world === 'isolated' ? await this.ensureIsolatedWorld(frameId) : await this.engineWorld(frameId);
    const { object } = await frame.session.send('DOM.resolveNode', { backendNodeId, executionContextId, ...(objectGroup === undefined ? {} : { objectGroup }) });
    if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the page`);
    return object.objectId;
  }

  private async withMainWorldNode<T>(frameId: string, nodeId: string, run: (objectId: string, contextId: number) => Promise<T>): Promise<T> {
    const { session } = this.live(frameId);
    const objectGroup = newObjectGroup();
    try {
      const { node: { backendNodeId } } = await session.send('DOM.describeNode', { objectId: nodeId });
      const contextId = await this.mainWorld(frameId);
      const { object: { objectId } } = await session.send('DOM.resolveNode', { backendNodeId, executionContextId: contextId, objectGroup });
      if (objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the page`);
      return await run(objectId, contextId);
    } finally {
      this.releaseGroup(frameId, objectGroup);
    }
  }

  async callOnMainWorldNode<T = void>(
    frameId: string,
    nodeId: string,
    functionDeclaration: string,
    args: readonly unknown[],
    dispatch: <U>(input: () => Promise<U>) => Promise<U>,
    { userGesture = false }: { readonly userGesture?: boolean } = {},
  ): Promise<T> {
    return this.withMainWorldNode(frameId, nodeId, async (objectId) => {
      const { session } = this.live(frameId);
      const { result, exceptionDetails } = await dispatch(() => session.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        userGesture,
      }));
      if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
      return result.value as T;
    });
  }

  async resolveRegistryId(frameId: string, registryId: string, objectGroup?: string): Promise<string> {
    const frame = this.live(frameId);
    const contextId = await this.engineWorld(frameId);
    const { result, exceptionDetails } = await frame.session.send('Runtime.evaluate', {
      expression: withOwnBuiltins(`(() => { const el = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(${JSON.stringify(registryId)})?.deref(); return el !== undefined && el.isConnected ? el : undefined; })()`),
      contextId,
      ...(objectGroup === undefined ? {} : { objectGroup }),
    });
    if (exceptionDetails !== undefined) throw new PageScriptError(thrown(exceptionDetails));
    if (result.objectId === undefined) throw stale(`node ${registryId} is no longer in the page`);
    return result.objectId;
  }

  async backendNodeOf(frameId: string, objectId: string): Promise<number> {
    const frame = this.live(frameId);
    return (await frame.session.send('DOM.describeNode', { objectId })).node.backendNodeId;
  }

  releaseObject(session: Session, objectId: string): void {
    void session.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
  }

  releaseGroup(frameId: string, objectGroup: string): void {
    const session = this.frameStates.get(frameId)?.session;
    if (session !== undefined) void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
  }

  async frameOffset(
    frameId: string,
    point?: { readonly x: number; readonly y: number },
    scrollAlign?: ScrollAlign,
  ): Promise<{
    readonly x: number;
    readonly y: number;
    readonly hit: boolean;
    readonly boxes: readonly { readonly left: number; readonly top: number; readonly width: number; readonly height: number }[];
    readonly animated: boolean;
    readonly scaled: boolean;
    readonly ancestorFrameIds: readonly string[];
  } | undefined> {
    const start = point ?? { x: 0, y: 0 };
    let at = start;
    let hit = true;
    let animated = false;
    let scaled = false;
    const boxes: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }[] = [];
    const ancestorFrameIds: string[] = [];
    let frame = this.frameStates.get(frameId);
    if (frame === undefined) return undefined;
    while (frame.parentId !== undefined) {
      const parent = this.frameStates.get(frame.parentId);
      if (parent === undefined) return undefined;
      ancestorFrameIds.push(parent.frameId);
      const objectGroup = newObjectGroup();
      try {
        const { backendNodeId } = await parent.session.send('DOM.getFrameOwner', { frameId: frame.frameId });
        const owner = await this.resolveBackendNode(parent.frameId, backendNodeId, objectGroup);
        const box = await this.callOn<{
          x: number;
          y: number;
          hit: boolean;
          box: { left: number; top: number; width: number; height: number };
          animated: boolean;
          scaled: boolean;
        }>(parent.frameId, owner, FRAME_BOX, [at.x, at.y, point !== undefined, scrollAlign ?? null]);
        hit &&= box.hit;
        animated ||= box.animated;
        scaled ||= box.scaled;
        boxes.push(box.box);
        at = { x: box.x, y: box.y };
      } catch (cause) {
        if (this.frameStates.get(frameId) === undefined || isNavigationRaceError(cause)) return undefined;
        throw cause;
      } finally {
        this.releaseGroup(parent.frameId, objectGroup);
      }
      frame = parent;
    }
    if (frame.frameId !== this.mainFrameId) return undefined;
    return { x: at.x - start.x, y: at.y - start.y, hit, boxes, animated, scaled, ancestorFrameIds };
  }

  async frameGeometry(frameId: string): Promise<FrameRead> {
    const frame = this.live(frameId);
    if (frame.parentId === undefined) throw invalidState(`frame ${frameId} has no frame element`);
    const parent = this.live(frame.parentId);
    const { session } = parent;
    const objectGroup = newObjectGroup();
    try {
      const { backendNodeId } = await session.send('DOM.getFrameOwner', { frameId: frame.frameId });
      const owner = await this.resolveBackendNode(parent.frameId, backendNodeId, objectGroup);
      const laid = await this.callOn<FrameRead>(parent.frameId, owner, READ_FRAME);
      if (laid.scale !== null || laid.box === null) return laid;
      if (!(await this.isDrawnUpright(parent, backendNodeId))) return laid;
      return { ...laid, scale: { x: drawnRatio(laid.box.width, laid.width), y: drawnRatio(laid.box.height, laid.height) } };
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  async contentQuads(frameId: string, registryId: string): Promise<readonly (readonly number[])[]> {
    const frame = this.live(frameId);
    const { session } = frame;
    const objectGroup = newObjectGroup();
    try {
      const objectId = await this.resolveRegistryId(frameId, registryId, objectGroup);
      const { quads } = await session.send('DOM.getContentQuads', { objectId }).catch((cause: unknown) => {
        if (cause instanceof ProtocolError && /Could not compute content quads/i.test(cause.message)) return { quads: [] };
        throw cause;
      });
      if (frame.parentId === undefined || quads.length === 0 || this.live(frame.parentId).session !== session) return quads;
      const { backendNodeId } = await session.send('DOM.getFrameOwner', { frameId });
      const drawn = await session.send('DOM.getBoxModel', { backendNodeId }).catch((cause: unknown) => {
        if (cause instanceof ProtocolError && /Could not compute box model/i.test(cause.message)) return null;
        throw cause;
      });
      const owner = await this.resolveBackendNode(frame.parentId, backendNodeId, objectGroup);
      const zoom = await this.callOn<number>(frame.parentId, owner, 'function () { return this.currentCSSZoom ?? 1; }');
      const view = await this.callOn<{ width: number; height: number }>(frameId, objectId, 'function () { const view = this.ownerDocument.defaultView; return { width: view.innerWidth, height: view.innerHeight }; }');
      if (!(zoom > 0) || view.width <= 0 || view.height <= 0) return [];
      if (drawn === null || !drawnUpright(drawn.model.content)) return [];
      const [left = Number.NaN, top = Number.NaN, right = Number.NaN, , , bottom = Number.NaN] = drawn.model.content;
      const scaleX = (right - left) / view.width;
      const scaleY = (bottom - top) / view.height;
      return quads.map((quad) => quad.map((value, index) => index % 2 === 0 ? (value * zoom - left) / scaleX : (value * zoom - top) / scaleY));
    } finally {
      this.releaseGroup(frameId, objectGroup);
    }
  }

  private async isDrawnUpright(holder: FrameState, backendNodeId: number): Promise<boolean> {
    const answer = await holder.session.send('DOM.getBoxModel', { backendNodeId }).catch((cause: unknown) => {
      if (cause instanceof ProtocolError && /Could not compute box model/i.test(cause.message)) return null;
      throw cause;
    });
    return answer !== null && drawnUpright(answer.model.border);
  }

  async checkFrameAncestors(frameId: string, inert = true): Promise<Readiness> {
    let frame = this.frameStates.get(frameId);
    if (frame === undefined) throw stale('the frame the element is in went away');
    while (frame.parentId !== undefined) {
      const parent = this.frameStates.get(frame.parentId);
      if (parent === undefined) throw stale('the frame the element is in went away');
      const objectGroup = newObjectGroup();
      try {
        const { backendNodeId } = await parent.session.send('DOM.getFrameOwner', { frameId: frame.frameId });
        const owner = await this.resolveBackendNode(parent.frameId, backendNodeId, objectGroup);
        const state = await this.callNodeOp(parent.frameId, owner, 'checkFrameOwner', [inert]);
        if (!state.ok) return state;
      } catch (cause) {
        if (this.frameStates.get(frameId) === undefined || isNavigationRaceError(cause)) throw stale('the frame the element is in went away', cause);
        throw cause;
      } finally {
        this.releaseGroup(parent.frameId, objectGroup);
      }
      frame = parent;
    }
    return { ok: true };
  }

  private async settle(
    before: string | undefined,
    waitUntil: WaitUntil,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    what: string,
    expectedLoaderId?: string,
    beforeCommit?: number,
    crashesBefore?: number,
  ): Promise<void> {
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.waitFor(() => {
        if (this.crashedFlag && (crashesBefore === undefined || this.crashes !== crashesBefore)) {
          throw new EngineError('ENGINE_FAILURE', `${what}: the page crashed`, { retryable: false });
        }
        const frame = this.frameStates.get(this.mainFrameId);
        if (frame === undefined) return undefined;
        if (expectedLoaderId !== undefined && !this.seenMainLoaders.has(expectedLoaderId) && frame.loaderId !== expectedLoaderId) return undefined;
        if (before !== undefined && frame.loaderId === before && (beforeCommit === undefined || this.documents === beforeCommit)) return undefined;
        if (waitUntil === 'commit') return true;
        if (waitUntil === 'domcontentloaded') return frame.lifecycle.has('DOMContentLoaded') ? true : undefined;
        if (waitUntil === 'load') return frame.lifecycle.has('load') ? true : undefined;
        if (this.inflight.size > 0) return undefined;
        const quiet = Date.now() - this.networkQuietSince;
        if (quiet >= NETWORK_IDLE_MS) return true;
        if (idleTimer === undefined) {
          idleTimer = setTimeout(() => {
            idleTimer = undefined;
            this.changed();
          }, NETWORK_IDLE_MS - quiet + 1);
        }
        return undefined;
      }, timeoutMs, `${what} waiting for ${waitUntil}`, signal);
    } finally {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
    }
  }

  hasPendingFrameWorld(): boolean {
    for (const frame of this.frameStates.values()) {
      if (!this.setupFailed(frame.frameId) && !this.sessionCrashed(frame.session) && paintsWithoutWorld(frame)) return true;
    }
    return false;
  }

  waitForFrameWorlds(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (!this.hasPendingFrameWorld()) return Promise.resolve();
    return this.waitFor(() => {
      if (this.crashedFlag) throw new EngineError('ENGINE_FAILURE', 'screenshot waiting for frames to settle: the page crashed', { retryable: false });
      return this.hasPendingFrameWorld() ? undefined : true;
    }, timeoutMs, 'screenshot waiting for frames to settle', signal).then(() => undefined);
  }

  waitForPendingNavigation(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (!this.mainFrameNavigating) return Promise.resolve();
    return this.waitFor(() => (this.mainFrameNavigating ? undefined : true), timeoutMs, 'pending navigation', signal).then(() => undefined);
  }

  waitForLoadState(waitUntil: WaitUntil, timeoutMs: number, signal?: AbortSignal, beforeLoaderId?: string): Promise<void> {
    return this.settle(beforeLoaderId, waitUntil, timeoutMs, signal, 'load state');
  }

  async afterAction<T>(action: () => Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
    this.throwIfCrashed();
    const deadline = Date.now() + timeoutMs;
    const beforeLoader = this.frameStates.get(this.mainFrameId)?.loaderId;
    const beforeDocuments = this.documents;
    let started = false;
    let stopped = false;
    let beforeUnload = false;
    let endFlush = (): void => undefined;
    const downloadSignal = downloadCancelSignal();
    const waitSignal = downloadSignal === undefined ? signal : AbortSignal.any([signal, downloadSignal]);
    const offStarted = this.session.on('Page.frameStartedLoading', ({ frameId }) => {
      if (frameId === this.mainFrameId) started = true;
    });
    const offRequested = this.session.on('Page.frameRequestedNavigation', ({ frameId, disposition }) => {
      if (frameId === this.mainFrameId && disposition === 'currentTab') started = true;
    });
    const landed = ({ frameId }: { frameId: string }): void => {
      if (frameId === this.mainFrameId && started) {
        stopped = true;
        this.changed();
      }
    };
    const offStopped = this.session.on('Page.frameStoppedLoading', landed);
    const offWithin = this.session.on('Page.navigatedWithinDocument', landed);
    const offDialogOpened = this.session.on('Page.javascriptDialogOpening', ({ type }) => {
      beforeUnload = type === 'beforeunload';
      if (this.openDialogs.at(-1)?.decided === false) endFlush();
    });
    const offDialogClosed = this.session.on('Page.javascriptDialogClosed', ({ result }) => {
      if (!beforeUnload) return;
      beforeUnload = false;
      if (result) return;
      stopped = true;
      this.changed();
    });
    try {
      if (waitSignal.aborted) throw callAborted(waitSignal, 'navigation after action');
      const result = await action();
      if (waitSignal.aborted) throw callAborted(waitSignal, 'navigation after action');
      this.throwIfCrashed(true);
      const epilogueLeft = deadline - Date.now();
      const awaitingNavigation = !started && !stopped && !this.hasOpenDialog() && !this.closed;
      if (awaitingNavigation && epilogueLeft > 0) {
        const dialogOpened = new Promise<void>((resolve) => {
          endFlush = resolve;
        });
        await this.raceWait(Promise.race([this.session.send('Page.enable').catch(() => undefined), dialogOpened]), epilogueLeft, waitSignal, 'action epilogue');
        this.throwIfCrashed(true);
      }
      if (waitSignal.aborted) throw callAborted(waitSignal, 'navigation after action');
      const frame = this.frameStates.get(this.mainFrameId);
      const changedLoader = frame !== undefined && beforeLoader !== undefined && frame.loaderId !== beforeLoader;
      if (!started && !changedLoader) return result;
      if (stopped || this.hasOpenDialog() || this.closed) return result;
      const left = deadline - Date.now();
      if (left <= 0) throw new EngineError('OPERATION_TIMEOUT', 'action navigation wait timed out', { retryable: false });
      await this.waitFor(() => {
        if (this.crashedFlag) throw new EngineError('ENGINE_FAILURE', 'action navigation: the page crashed', { retryable: false });
        if (stopped || this.hasOpenDialog()) return true;
        const now = this.frameStates.get(this.mainFrameId);
        if (now === undefined) return true;
        if (beforeLoader !== undefined && now.loaderId === beforeLoader) return undefined;
        return this.documents !== beforeDocuments ? true : undefined;
      }, left, 'navigation after action', waitSignal);
      return result;
    } finally {
      offStarted();
      offRequested();
      offStopped();
      offWithin();
      offDialogOpened();
      offDialogClosed();
    }
  }

  private navigationFailure(errorText: string, url: string, options: NavigateOptions, replacement?: string): Error {
    const aborted = options.checkRouteAbort?.();
    const failure = new NavigationError(errorText, url, aborted === undefined ? replacement : undefined);
    if (aborted !== undefined) return new TestError('ACTION_FAILED', `navigation failed: a route aborted the request for ${aborted}: ${failure.message}`, { cause: failure });
    if (errorText === 'net::ERR_ABORTED' || errorText === 'Download is starting') {
      return new TestError('ACTION_FAILED', `navigation failed: ${failure.message}`, { cause: failure });
    }
    if (options.appUnreachable === true) {
      const reason = unreachableReason(errorText);
      if (reason !== undefined) return new EngineError('APP_UNREACHABLE', reason, { retryable: false, cause: failure });
    }
    return failure;
  }

  private async unspecifiedNavigationFailure(url: string, options: NavigateOptions, deadline: number): Promise<Error> {
    const failure = (errorText = UNSPECIFIED_FAILURE): Error => this.navigationFailure(errorText, url, options);
    if (options.appUnreachable !== true || this.remote || options.checkRouteAbort?.() !== undefined) return failure();
    const timeout = AbortSignal.timeout(Math.min(CONNECTION_PROBE_MS, Math.max(1, deadline - Date.now())));
    const problem = await connectionProblem(url, options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]));
    if (options.signal?.aborted) return callAborted(options.signal, 'navigation');
    if (problem === undefined) return failure();
    const cause = failure(`${UNSPECIFIED_FAILURE} (${problem.code})`);
    return problem.unreachable && cause instanceof NavigationError ? new EngineError('APP_UNREACHABLE', problem.code, { retryable: false, cause }) : cause;
  }

  private watchDocumentRequests(): DocumentRequests {
    const requests: { readonly requestId: string; url: string }[] = [];
    const offSent = this.session.on('Network.requestWillBeSent', ({ type, frameId, requestId, request, redirectResponse }) => {
      if (type !== 'Document' || frameId !== this.mainFrameId) return;
      const redirected = redirectResponse === undefined ? undefined : requests.findLast((sent) => sent.requestId === requestId);
      if (redirected !== undefined) redirected.url = request.url;
      else if (redirectResponse === undefined) requests.push({ requestId, url: request.url });
    });
    const offFailed = this.session.on('Network.loadingFailed', ({ requestId }) => {
      const failed = requests.findIndex((request) => request.requestId === requestId);
      if (failed !== -1) requests.splice(failed, 1);
    });
    return {
      latest: () => requests.at(-1)?.url,
      off: () => {
        offSent();
        offFailed();
      },
    };
  }

  private async replacementUrl(documents: DocumentRequests, deadline: number, signal: AbortSignal | undefined): Promise<string | undefined> {
    const announced = this.session.send('Runtime.evaluate', { expression: '0' })
      .catch(() => undefined)
      .then(() => this.session.send('Page.getNavigationHistory'));
    await this.raceWait(announced, Math.max(1, Math.min(REPLACEMENT_PROBE_MS, (deadline - Date.now()) / 2)), signal, 'navigation').catch(() => undefined);
    return documents.latest();
  }

  async navigate(url: string, options: NavigateOptions): Promise<void> {
    const deadline = Date.now() + options.timeoutMs;
    const frame = this.live(this.mainFrameId);
    const before = frame.loaderId;
    const beforeCommit = this.documents;
    const beforeWithin = this.withinDocument;
    const crashesBefore = this.crashes;
    options.signal?.throwIfAborted();
    const documents = this.watchDocumentRequests();
    let answer: Protocol.Page.NavigateResponse;
    let replacement: string | undefined;
    try {
      const sent = frame.session.send('Page.navigate', { url, frameId: this.mainFrameId, ...(options.referrer === undefined ? {} : { referrer: options.referrer }) });
      answer = await this.raceWait(sent, Math.max(1, deadline - Date.now()), options.signal, 'navigation');
      if (answer.errorText === 'net::ERR_ABORTED' && answer.isDownload !== true) {
        this.pendingErrorNavigation = undefined;
        replacement = await this.replacementUrl(documents, deadline, options.signal);
      }
    } finally {
      documents.off();
    }
    if (answer.isDownload === true) throw this.navigationFailure('Download is starting', url, options);
    if (answer.errorText !== undefined && answer.errorText !== '') {
      if (answer.errorText !== 'net::ERR_ABORTED') this.pendingErrorNavigation = answer.loaderId === undefined ? undefined : { beforeCommit };
      throw answer.errorText === UNSPECIFIED_FAILURE
        ? await this.unspecifiedNavigationFailure(url, options, deadline)
        : this.navigationFailure(answer.errorText, url, options, replacement);
    }
    this.pendingErrorNavigation = undefined;
    if (answer.loaderId === undefined) {
      await this.waitFor(() => (this.withinDocument !== beforeWithin ? true : undefined), Math.max(1, deadline - Date.now()), 'navigation', options.signal);
      const waitUntil = options.waitUntil ?? 'load';
      const reachedIdle = waitUntil === 'networkidle' && this.networkIdleLoader !== undefined && this.frameStates.get(this.mainFrameId)?.loaderId === this.networkIdleLoader;
      await this.settle(undefined, reachedIdle ? 'commit' : waitUntil, Math.max(1, deadline - Date.now()), options.signal, 'navigation');
      return;
    }
    await this.settle(before, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), options.signal, 'navigation', answer.loaderId, beforeCommit, crashesBefore);
    const failed = this.failedMainDocument;
    if (failed?.loaderId === answer.loaderId) throw this.navigationFailure(failed.errorText, url, options);
    if (options.settleScripts && this.scriptLoader === answer.loaderId) {
      const allowance = Math.min(200, (deadline - Date.now()) / 2);
      if (allowance > 0) {
        await this.raceWait(this.evaluateIsolated(this.mainFrameId, settleScripts), allowance, options.signal, 'scripts').catch((cause: unknown) => {
          if (!isNavigationRaceError(cause) && !(cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT')) throw cause;
        });
      }
    }
  }

  private async abortOnBeforeUnloadDismissed<T>(
    url: () => string,
    hasCommitted: () => boolean,
    work: (signal: AbortSignal, newAttempt: () => void) => Promise<T>,
    outerSignal?: AbortSignal,
    landed?: () => Promise<boolean>,
  ): Promise<T> {
    let beforeUnload = false;
    let started = false;
    let aborted = false;
    const cancel = new AbortController();
    const signal = outerSignal === undefined ? cancel.signal : AbortSignal.any([outerSignal, cancel.signal]);
    const triggerAbort = (): void => {
      aborted = true;
      cancel.abort();
      this.changed();
    };
    const offOpen = this.session.on('Page.javascriptDialogOpening', ({ type }) => {
      if (type === 'beforeunload') beforeUnload = true;
    });
    const offClose = this.session.on('Page.javascriptDialogClosed', ({ result }) => {
      if (!beforeUnload) return;
      beforeUnload = false;
      if (result || hasCommitted()) return;
      triggerAbort();
    });
    const offStart = this.session.on('Page.frameStartedLoading', ({ frameId }) => {
      if (frameId === this.mainFrameId) started = true;
    });
    const offWithin = this.session.on('Page.navigatedWithinDocument', ({ frameId }) => {
      if (frameId === this.mainFrameId) started = false;
    });
    const offStop = this.session.on('Page.frameStoppedLoading', ({ frameId }) => {
      if (frameId !== this.mainFrameId || !started) return;
      if (hasCommitted() || this.hasOpenDialog()) return;
      if (landed === undefined) {
        triggerAbort();
        return;
      }
      void landed().then((yes) => {
        if (!yes && !hasCommitted()) triggerAbort();
      }, () => undefined);
    });
    try {
      return await work(signal, () => {
        started = false;
      });
    } catch (cause) {
      if (aborted && !(cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE')) throw new NavigationError('net::ERR_ABORTED', url());
      throw cause;
    } finally {
      offOpen();
      offClose();
      offStart();
      offWithin();
      offStop();
    }
  }

  async reload(options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    const deadline = Date.now() + options.timeoutMs;
    const crashesBefore = this.crashes;
    options.signal?.throwIfAborted();
    const pendingError = this.pendingErrorNavigation;
    this.pendingErrorNavigation = undefined;
    if (pendingError !== undefined) {
      const grace = Math.min(500, Math.max(0, deadline - Date.now()));
      if (grace > 0 && !this.closed && this.documents === pendingError.beforeCommit && this.frameStates.get(this.mainFrameId)?.unreachableUrl === undefined) {
        await this.waitFor(
          () => (this.documents !== pendingError.beforeCommit || this.frameStates.get(this.mainFrameId)?.unreachableUrl !== undefined ? true : undefined),
          grace,
          'error page commit',
          options.signal,
        ).catch(() => undefined);
      }
    }
    let current = this.live(this.mainFrameId);
    let before = current.loaderId;
    let wasErrorPage = current.unreachableUrl !== undefined || current.url.startsWith('chrome-error://');
    let beforeCommit = this.documents;
    options.signal?.throwIfAborted();
    const documents = this.watchDocumentRequests();
    await this.abortOnBeforeUnloadDismissed(
      () => current.url,
      () => this.documents !== beforeCommit || this.frameStates.get(this.mainFrameId)?.loaderId !== before,
      async (signal, newAttempt) => {
        await this.sendActivePage(
          () => {
            newAttempt();
            current = this.live(this.mainFrameId);
            before = current.loaderId;
            wasErrorPage = current.unreachableUrl !== undefined || current.url.startsWith('chrome-error://');
            beforeCommit = this.documents;
            return this.session.send('Page.reload', {});
          },
          deadline,
          signal,
          'reload',
        );
        await this.settle(before, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), signal, 'reload', undefined, beforeCommit, crashesBefore);
      },
      options.signal,
    ).catch(async (cause: unknown) => {
      if (!(cause instanceof NavigationError)) throw cause;
      throw new NavigationError(cause.errorText, cause.url, await this.replacementUrl(documents, deadline, options.signal));
    }).finally(documents.off);
    const ended = this.frameStates.get(this.mainFrameId);
    if (ended?.unreachableUrl !== undefined && this.documents === beforeCommit + 1) {
      const stayedOffline = wasErrorPage && ended.loadError === 'net::ERR_INTERNET_DISCONNECTED';
      if (!stayedOffline) this.throwIfErrorPage();
    }
  }

  showsErrorPage(): boolean {
    const frame = this.frameStates.get(this.mainFrameId);
    return frame !== undefined && (frame.unreachableUrl !== undefined || this.failedMainDocument?.loaderId === frame.loaderId);
  }

  private throwIfErrorPage(): void {
    const frame = this.frameStates.get(this.mainFrameId);
    if (frame?.unreachableUrl === undefined) return;
    throw new NavigationError(frame.loadError ?? 'net::ERR_FAILED', frame.unreachableUrl);
  }

  back(options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    return this.traverse(-1, options);
  }

  forward(options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    return this.traverse(1, options);
  }

  private async traverse(delta: -1 | 1, options: Omit<NavigateOptions, 'checkRouteAbort' | 'appUnreachable' | 'referrer'>): Promise<void> {
    const direction = delta < 0 ? 'back' : 'forward';
    const deadline = Date.now() + options.timeoutMs;
    const crashesBefore = this.crashes;
    let targetUrl = this.live(this.mainFrameId).url;
    let before = this.live(this.mainFrameId).loaderId;
    let documents = this.documents;
    let moved = this.movedWithinDocument;
    let targetEntry: number | undefined;
    await this.abortOnBeforeUnloadDismissed(
      () => targetUrl,
      () => this.movedWithinDocument !== moved || this.documents !== documents || this.frameStates.get(this.mainFrameId)?.loaderId !== before,
      async (signal, newAttempt) => {
        const { entryUrl, snapshot } = await this.sendActivePage(
          async (attemptSignal) => {
            newAttempt();
            const { currentIndex, entries } = await this.session.send('Page.getNavigationHistory');
            const targetIndex = currentIndex + delta;
            const entry = entries[targetIndex];
            if (entry === undefined) throw new EngineError('NOT_ACTIONABLE', `the tab has no page to go ${direction} to`, { retryable: false });
            signal.throwIfAborted();
            attemptSignal.throwIfAborted();
            if (Date.now() >= deadline) {
              throw new EngineError('OPERATION_TIMEOUT', 'navigation timed out', { retryable: false });
            }
            targetUrl = entry.url;
            before = this.live(this.mainFrameId).loaderId;
            documents = this.documents;
            moved = this.movedWithinDocument;
            targetEntry = entry.id;
            this.subframeTraversals.clear();
            const snap = { before, documents, moved, subframe: this.movedSubframe };
            await this.session.send('Page.navigateToHistoryEntry', { entryId: entry.id });
            return { entryUrl: entry.url, snapshot: snap };
          },
          deadline,
          signal,
          'navigation',
        );
        targetUrl = entryUrl;
        await this.waitFor(
          () => (this.documents !== snapshot.documents || this.movedWithinDocument !== snapshot.moved || this.movedSubframe !== snapshot.subframe ? true : undefined),
          Math.max(1, deadline - Date.now()),
          'navigation',
          signal,
        );
        const subframe = this.movedSubframe;
        if (this.documents === snapshot.documents && subframe !== snapshot.subframe && subframe?.loaderId !== undefined && options.waitUntil !== 'commit') {
          const event = options.waitUntil === 'domcontentloaded' ? 'DOMContentLoaded' : 'load';
          await this.waitFor(
            () => {
              const frame = this.frameStates.get(subframe.frameId);
              return frame === undefined || frame.loaderId !== subframe.loaderId || frame.lifecycle.has(event) ? true : undefined;
            },
            Math.max(1, deadline - Date.now()),
            `navigation waiting for ${event}`,
            signal,
          );
        }
        if (this.documents === snapshot.documents) {
          await this.settle(undefined, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), signal, 'navigation');
          return;
        }
        await this.settle(snapshot.before, options.waitUntil ?? 'load', Math.max(1, deadline - Date.now()), signal, 'navigation', undefined, snapshot.documents, crashesBefore);
      },
      options.signal,
      async () => {
        const { currentIndex, entries } = await this.session.send('Page.getNavigationHistory');
        return entries[currentIndex]?.id === targetEntry;
      },
    );
    if (this.documents === documents + 1) this.throwIfErrorPage();
    await this.raceWait(this.clockRestore, Math.max(1, deadline - Date.now()), options.signal, 'navigation');
  }

  private async sendActivePage<T>(
    send: (attemptSignal: AbortSignal) => Promise<T>,
    deadline: number,
    signal: AbortSignal | undefined,
    what: string,
  ): Promise<T> {
    let lastCause: unknown;
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) throw callAborted(signal, what);
      const beforeSend = deadline - Date.now();
      if (attempt > 0 && beforeSend <= 0) {
        throw new EngineError('OPERATION_TIMEOUT', `${what} timed out waiting for the page to finish committing`, {
          retryable: false,
          cause: lastCause,
        });
      }
      const attemptAbort = new AbortController();
      try {
        return await this.raceWait(send(attemptAbort.signal), Math.max(1, beforeSend), signal, what);
      } catch (cause) {
        attemptAbort.abort(cause);
        if (!(cause instanceof ProtocolError) || cause.code !== -32000 || !COMMITTING_PAGE.test(cause.message)) throw cause;
        lastCause = cause;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new EngineError('OPERATION_TIMEOUT', `${what} timed out waiting for the page to finish committing`, { retryable: false, cause });
        }
        await sleep(Math.min(COMMIT_RETRY_MS, remaining), signal);
      }
    }
  }

  private raceWait<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal | undefined, what: string): Promise<T> {
    const aborting = signal === undefined ? work : raceAbort(work, signal, what);
    return withTimeout(aborting, timeoutMs, () => new EngineError('OPERATION_TIMEOUT', `${what} timed out after ${timeoutMs}ms`, { retryable: false }));
  }

  async addInitScript(script: string): Promise<void> {
    const source = initScript(script);
    this.initScripts.push(source);
    await Promise.all(this.allSessions().map((session) => session.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => undefined)));
  }

  async applyClock(call: ClockCall, at?: number): Promise<void> {
    await this.clockRestore;
    const browserAt = at ?? await this.evaluateIsolated<number>(this.mainFrameId, 'Date.now()').catch(() => Date.now());
    this.clockCalls.push({ call, at: browserAt, sampledAt: Date.now() });
    const main = this.frameStates.get(this.mainFrameId);
    if (main !== undefined) this.clockCallsSeen.set(main.loaderId, this.clockCalls.length);
    await this.addInitScript(clockScript([call], browserAt));
    const failures: unknown[] = [];
    await Promise.all(this.frames().filter(({ mainWorldId }) => mainWorldId !== undefined).map(async ({ frameId }) => {
      try {
        await this.evaluateMainWorld(frameId, clockControl, [call, FRAME_CHANNEL]);
      } catch (cause) {
        if (this.frameStates.get(frameId) === undefined || isNavigationRaceError(cause) || (cause instanceof EngineError && cause.code === 'NODE_STALE')) return;
        failures.push(cause);
      }
    }));
    if (failures.length > 0) throw failures[0];
  }

  async clockNow(): Promise<number | undefined> {
    const read = 'globalThis.__pwClock?.controller.now()';
    const times = await Promise.all(this.frames().filter(({ mainWorldId }) => mainWorldId !== undefined).map(({ frameId }) => this.evaluateMainWorld<number | undefined>(frameId, read).catch(() => undefined)));
    const known = times.filter((time) => typeof time === 'number');
    return known.length === 0 ? undefined : Math.max(...known);
  }

  private emulationCommands(session: Session, main: boolean, only?: EmulationChange): Promise<unknown>[] {
    const { viewport, deviceScaleFactor, media, userAgent, locale, timezoneId, touchscreen } = this.emulation;
    const sends: Promise<unknown>[] = [];
    const wants = (key: keyof PageEmulation): boolean => only === undefined || only === key || (only === 'viewport' && key === 'deviceScaleFactor');
    if (main && wants('viewport') && viewport !== undefined) {
      if (viewport === null) {
        sends.push(session.send('Emulation.clearDeviceMetricsOverride'));
      } else {
        const metrics = (): Promise<unknown> => session.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: deviceScaleFactor ?? 1, mobile: false, screenWidth: viewport.width, screenHeight: viewport.height });
        const sized = this.sizeWindow(viewport);
        sends.push(sized, only === undefined ? metrics() : sized.then(metrics));
      }
    }
    if (wants('media') && media !== undefined) {
      const features: Protocol.Emulation.MediaFeature[] = [];
      if (media.colorScheme !== undefined) features.push({ name: 'prefers-color-scheme', value: media.colorScheme });
      if (media.reducedMotion !== undefined) features.push({ name: 'prefers-reduced-motion', value: media.reducedMotion });
      sends.push(session.send('Emulation.setEmulatedMedia', { features }));
    }
    const override = userAgentOverride(this.browser, userAgent, locale);
    if ((wants('userAgent') || wants('locale')) && override !== undefined) sends.push(session.send('Emulation.setUserAgentOverride', override));
    if (wants('locale') && locale !== undefined) {
      sends.push(
        session.send('Emulation.setLocaleOverride', { locale }).catch((cause: unknown) => {
          if (cause instanceof Error && /Another locale override is already in effect/i.test(cause.message)) return;
          throw cause;
        }),
      );
    }
    if (wants('timezoneId') && timezoneId !== undefined) sends.push(session.send('Emulation.setTimezoneOverride', { timezoneId }));
    if (wants('touchscreen') && touchscreen === true) sends.push(session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }));
    return sends;
  }

  private async sizeWindow(viewport: { readonly width: number; readonly height: number }): Promise<void> {
    const { root } = this.connection;
    try {
      if (!(await browserInfoFor(this.connection)).headless) return;
      const { windowId } = await root.send('Browser.getWindowForTarget', { targetId: this.targetId });
      await root.send('Browser.setWindowBounds', { windowId, bounds: { width: viewport.width, height: viewport.height } });
    } catch {
    }
  }

  private workerEmulationCommands(session: Session): Promise<unknown>[] {
    const override = userAgentOverride(this.browser, this.emulation.userAgent, this.emulation.locale);
    return override === undefined ? [] : [session.send('Emulation.setUserAgentOverride', override).catch(() => undefined)];
  }

  private async emulate(change: PageEmulation, only: EmulationChange): Promise<void> {
    this.emulation = { ...this.emulation, ...change };
    await Promise.all([...this.sessions.values()].flatMap(({ session, info }) => {
      if (info.type === 'page' || info.type === 'iframe') return this.emulationCommands(session, session === this.session, only);
      return [];
    }));
  }

  setViewport(size: { readonly width: number; readonly height: number } | null, deviceScaleFactor?: number): Promise<void> {
    return this.emulate({ viewport: size, ...(deviceScaleFactor === undefined ? {} : { deviceScaleFactor }) }, 'viewport');
  }

  emulateMedia(media: WebMedia): Promise<void> {
    return this.emulate({ media: { ...this.emulation.media, ...media } }, 'media');
  }

  async restoreTouchEmulation(): Promise<void> {
    if (this.emulation.touchscreen !== true) return;
    const sends = [...this.sessions.values()].flatMap(({ session, info }) =>
      info.type === 'page' || info.type === 'iframe' ? this.emulationCommands(session, session === this.session, 'touchscreen') : []);
    for (const result of await Promise.allSettled(sends)) {
      if (result.status === 'rejected' && !isDisconnectedError(result.reason)) throw result.reason;
    }
  }

  async bringToFront(): Promise<void> {
    await this.session.send('Page.bringToFront');
  }

  async viewportSize(): Promise<{ width: number; height: number }> {
    return this.evaluateIsolated(this.mainFrameId, '({ width: innerWidth, height: innerHeight })');
  }

  private async interceptChoosers(enabled: boolean): Promise<void> {
    await Promise.all([...this.sessions.values()].flatMap(({ session, info }) =>
      info.type === 'page' || info.type === 'iframe' ? [session.send('Page.setInterceptFileChooserDialog', { enabled }).catch(() => undefined)] : []));
  }

  withFileChooser<T>(trigger: () => Promise<void>, use: (chooser: FileChooser) => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    const left = (): number => Math.max(1, deadline - Date.now());
    const before = this.chooserTurn;
    let releaseTurn!: () => void;
    const thisTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    this.chooserTurn = Promise.all([before, thisTurn]).then(() => undefined);
    return (async (): Promise<T> => {
      try {
        await this.raceWait(before, left(), signal, 'file chooser');
      } catch (cause) {
        releaseTurn();
        throw cause;
      }
      let opened!: (chooser: FileChooser) => void;
      const chooser = new Promise<FileChooser>((resolve) => {
        opened = resolve;
      });
      this.chooserWaits.push(opened);
      const forget = (): void => {
        const at = this.chooserWaits.indexOf(opened);
        if (at !== -1) this.chooserWaits.splice(at, 1);
        if (this.chooserWaits.length === 0) void this.interceptChoosers(false);
      };
      try {
        if (signal?.aborted) throw callAborted(signal, 'file chooser');
        if (Date.now() >= deadline) throw new EngineError('OPERATION_TIMEOUT', `file chooser timed out after ${timeoutMs}ms`, { retryable: false });
        await this.raceWait(this.interceptChoosers(true), left(), signal, 'file chooser');
        await this.raceWait(trigger(), left(), signal, 'file chooser');
        const found = await this.raceWait(chooser, left(), signal, 'file chooser').catch((cause: unknown) => {
          if (cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') {
            throw new EngineError('NOT_ACTIONABLE', 'upload clicked the control but it opened no file chooser', { retryable: false, cause });
          }
          throw cause;
        });
        return await use(found);
      } finally {
        forget();
        releaseTurn();
      }
    })();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.connection.root.send('Target.closeTarget', { targetId: this.targetId }).catch((cause: unknown) => {
      if (!this.closed && !this.connection.isClosed()) throw cause;
    });
  }

  private watchRoot(): void {
    const root = this.connection.root;
    this.rootOffs.push(
      root.on('Target.detachedFromTarget', ({ sessionId }) => {
        if (sessionId === this.session.sessionId) this.markClosed();
      }),
      root.on('Target.targetDestroyed', ({ targetId }) => {
        if (targetId === this.targetId) this.markClosed();
      }),
      root.on('Target.targetCrashed', ({ targetId }) => {
        if (targetId === this.targetId) this.markCrashed();
      }),
      this.connection.onClose(() => this.markClosed()),
    );
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.keyboard.reset();
    this.mouse.reset();
    for (const off of this.rootOffs) off();
    for (const { offs } of this.sessions.values()) for (const off of offs) off();
    this.changed();
    for (const handler of Array.from(this.closeHandlers)) {
      try {
        handler();
      } catch {
      }
    }
    this.closeHandlers.clear();
  }

  private markCrashed(): void {
    if (this.crashedFlag) return;
    this.crashedFlag = true;
    this.crashes += 1;
    this.session.failPending(() => pageCrashed(true));
    this.keyboard.reset();
    this.mouse.reset();
    for (const frame of this.frameStates.values()) this.dropContexts(frame);
    this.changed();
  }

  private async setUpSession(session: Session, info: ChildSessionInfo, main: boolean, recovered: boolean): Promise<void> {
    const offs = this.listen(session);
    this.sessions.set(session.sessionId, { session, info, offs });
    const { fonts } = await browserInfoFor(this.connection);
    const world = this.isolatedEngine
      ? session.send('Page.createIsolatedWorld', { frameId: info.targetId, worldName: WORLD_NAME, grantUniveralAccess: true })
      : undefined;
    const readerScripts = addReaderScripts(session, this.isolatedEngine, recovered);
    const runImmediately = main && this.runInitScriptsNow;
    const tree = session.send('Page.getFrameTree');
    const commands: Promise<unknown>[] = [
      session.send('Page.enable'),
      tree,
      session.send('Page.setLifecycleEventsEnabled', { enabled: true }),
      session.send('Runtime.enable'),
      session.send('Log.enable').catch(() => undefined),
      session.send('Network.enable'),
      ...(this.chooserWaits.length > 0 ? [session.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => undefined)] : []),
      session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      ...(main ? [session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined)] : []),
      ...(fonts === undefined ? [] : [session.send('Page.setFontFamilies', fonts).catch(() => undefined)]),
      ...this.emulationCommands(session, main),
      ...readerScripts,
      ...this.initScripts.map((source) => session.send('Page.addScriptToEvaluateOnNewDocument', { source, ...(runImmediately ? { runImmediately } : {}) })),
    ];
    const hooked = this.sessionStarted(session, info);
    const running = session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
    const replayed = world === undefined
      ? Promise.resolve()
      : Promise.all([world, running]).then(([{ executionContextId }]) => session.send('Runtime.evaluate', { contextId: executionContextId, expression: READER_SCRIPTS.replay })).catch(() => undefined);
    try {
      const settled = await Promise.allSettled([...commands, hooked]);
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
      this.claimTree((await tree).frameTree, session);
    } finally {
      await Promise.all([running, replayed]);
    }
  }

  private async sessionStarted(session: Session, info: ChildSessionInfo): Promise<void> {
    await this.onSession?.(session, info);
  }

  private claimTree(tree: Protocol.Page.FrameTree, session: Session): void {
    const visit = (node: Protocol.Page.FrameTree): void => {
      const { frame } = node;
      const current = this.upsertFrame(frame.id, frame.parentId, session);
      if (current.url === '') this.committed(frame, session, false);
      for (const child of node.childFrames ?? []) visit(child);
    };
    if (session === this.session) this.mainFrameId = tree.frame.id;
    visit(tree);
    this.changed();
  }

  private upsertFrame(frameId: string, parentId: string | undefined, session: Session): FrameState {
    let frame = this.frameStates.get(frameId);
    if (frame === undefined) {
      frame = { frameId, parentId, session, url: '', name: '', loaderId: '', unreachableUrl: undefined, loadError: undefined, lifecycle: new Set(), loading: false, mainWorldId: undefined, isolatedWorldId: undefined, isolated: undefined, functions: new Map() };
      this.frameStates.set(frameId, frame);
    } else {
      if (frame.session !== session) {
        this.dropContexts(frame);
        frame.session = session;
      }
      if (parentId !== undefined) frame.parentId = parentId;
    }
    return frame;
  }

  private dropContexts(frame: FrameState): void {
    frame.mainWorldId = undefined;
    frame.isolatedWorldId = undefined;
    frame.isolated = undefined;
    frame.functions.clear();
  }

  private committed(frame: Protocol.Page.Frame, session: Session, navigated: boolean, restored = false): void {
    const state = this.upsertFrame(frame.id, frame.parentId, session);
    const newDocument = state.loaderId !== frame.loaderId;
    state.url = frame.url + (frame.urlFragment ?? '');
    state.name = frame.name ?? '';
    state.unreachableUrl = frame.unreachableUrl;
    if (newDocument) {
      state.loaderId = frame.loaderId;
      if (navigated) {
        state.lifecycle = restored ? new Set(['DOMContentLoaded', 'load']) : new Set();
        state.isolatedWorldId = undefined;
        state.isolated = undefined;
      }
    }
    if (navigated) {
      this.mouse.clearPlaced();
      this.crashedSessions.delete(session);
      for (const child of this.childFrames(frame.id)) this.removeFrame(child.frameId);
    }
    if (navigated && frame.id === this.mainFrameId && frame.parentId === undefined) {
      this.documents += 1;
      this.crashedFlag = false;
      this.prewarmEngineWorld(state);
    }
    if (navigated) {
      this.networkIdleLoader = undefined;
      this.dropInflight((request) => request.frameId === frame.id && request.loaderId !== frame.loaderId);
      this.networkQuietSince = Date.now();
    }
  }

  private replayMissedClockCalls(loaderId: string, session: Session): void {
    const missed = this.clockCalls.slice(this.clockCallsSeen.get(loaderId) ?? 0);
    const last = this.clockCalls.at(-1);
    if (missed.length === 0 || last === undefined) return;
    this.clockCallsSeen.set(loaderId, this.clockCalls.length);
    const args = [missed, last.at + Date.now() - last.sampledAt];
    const subframes = [...this.frameStates.values()].flatMap((frame) => {
      if (frame.frameId === this.mainFrameId) return [];
      if (frame.session !== session) return [this.evaluateMainWorld(frame.frameId, CLOCK_RESTORE, args)];
      return frame.mainWorldId === undefined ? [] : [this.evaluateIn(frame, frame.mainWorldId, CLOCK_RESTORE, args)];
    });
    this.clockRestore = Promise.all([this.evaluateMainWorld(this.mainFrameId, CLOCK_RESTORE, args), ...subframes].map((replay) => replay.catch(() => undefined)));
  }

  private dropInflight(gone: (request: InflightRequest) => boolean): void {
    if (this.inflight.size === 0) return;
    for (const [requestId, request] of this.inflight) if (gone(request)) this.inflight.delete(requestId);
    if (this.inflight.size === 0) this.networkQuietSince = Date.now();
  }

  private removeFrame(frameId: string): void {
    for (const child of Array.from(this.frameStates.values())) if (child.parentId === frameId) this.removeFrame(child.frameId);
    this.frameStates.delete(frameId);
    this.dropInflight((request) => request.frameId === frameId);
  }

  private frameOfContext(session: Session, contextId: number): FrameState | undefined {
    for (const frame of this.frameStates.values()) if (frame.session === session && (frame.mainWorldId === contextId || frame.isolatedWorldId === contextId)) return frame;
    return undefined;
  }

  private requestStarted(session: Session, event: Protocol.Network.RequestWillBeSentEvent): void {
    if (event.request.url.startsWith('data:')) return;
    if (event.frameId === undefined && this.sessions.get(session.sessionId)?.info.type !== 'worker') return;
    const key = `${session.sessionId}:${event.requestId}`;
    if (event.type === 'Script' && event.frameId === this.mainFrameId) this.scriptLoader = event.loaderId;
    if (event.type === 'Document' && event.frameId !== undefined) {
      this.documentRequests.set(key, event.frameId);
      if (event.frameId === this.mainFrameId) this.pendingDocument = { key, url: event.request.url };
      const frame = this.frameStates.get(event.frameId);
      if (frame !== undefined) frame.loadError = undefined;
    }
    if (event.type === 'EventSource' || event.type === 'WebSocket') return;
    if (this.inflight.size === 0) {
      const main = this.frameStates.get(this.mainFrameId);
      if (main !== undefined && Date.now() - this.networkQuietSince >= NETWORK_IDLE_MS) this.networkIdleLoader = main.loaderId;
    }
    if (this.inflight.size === 0 || this.pendingDocument?.key === key) this.changed();
    this.inflight.set(event.requestId, { sessionId: session.sessionId, frameId: event.frameId, loaderId: event.loaderId });
  }

  private requestEnded(session: Session, requestId: string, errorText?: string): void {
    const key = `${session.sessionId}:${requestId}`;
    const documentFrame = this.documentRequests.get(key);
    if (documentFrame !== undefined) {
      this.documentRequests.delete(key);
      const frame = this.frameStates.get(documentFrame);
      if (frame !== undefined && errorText !== undefined) frame.loadError = errorText;
      if (errorText !== undefined && errorText !== 'net::ERR_ABORTED' && documentFrame === this.mainFrameId) this.failedMainDocument = { loaderId: requestId, errorText };
      if (errorText !== undefined && this.pendingDocument?.key === key) this.pendingDocument = undefined;
    }
    if (!this.inflight.delete(requestId)) return;
    if (this.inflight.size === 0) {
      this.networkQuietSince = Date.now();
      this.changed();
    }
  }

  private listen(session: Session): (() => void)[] {
    const offs: (() => void)[] = [
      session.on('Page.frameAttached', ({ frameId, parentFrameId }) => {
        this.upsertFrame(frameId, parentFrameId, session);
        this.changed();
      }),
      session.on('Page.frameStartedLoading', ({ frameId }) => {
        const frame = this.frameStates.get(frameId);
        if (frame !== undefined) frame.loading = true;
        if (frameId === this.mainFrameId) {
          this.mainFrameNavigating = true;
          this.changed();
        }
      }),
      session.on('Page.frameNavigated', ({ frame, type }) => {
        if (frame.id === this.mainFrameId) {
          this.mainFrameNavigating = false;
          this.pendingDocument = undefined;
          if (frame.loaderId !== '') this.seenMainLoaders.add(frame.loaderId);
        }
        if (frame.id === this.mainFrameId && type === 'BackForwardCacheRestore') this.replayMissedClockCalls(frame.loaderId, session);
        else if (frame.id === this.mainFrameId && this.clockCalls.length > 0) this.clockCallsSeen.set(frame.loaderId, this.clockCalls.length);
        this.committed(frame, session, true, type === 'BackForwardCacheRestore');
        if (this.subframeTraversals.delete(frame.id)) this.movedSubframe = { frameId: frame.id, loaderId: frame.loaderId };
        if (frame.id === this.mainFrameId) for (const handler of this.urlHandlers) handler(this.url());
        this.changed();
      }),
      session.on('Page.navigatedWithinDocument', ({ frameId, url, navigationType }) => {
        const frame = this.frameStates.get(frameId);
        if (frame !== undefined) frame.url = url;
        if (frameId === this.mainFrameId) {
          this.mainFrameNavigating = false;
          this.withinDocument += 1;
          if (navigationType !== 'historyApi') this.movedWithinDocument += 1;
          for (const handler of this.urlHandlers) handler(url);
        } else if (navigationType !== 'historyApi' && this.subframeTraversals.delete(frameId)) {
          this.movedSubframe = { frameId, loaderId: frame?.loaderId };
        }
        this.changed();
      }),
      session.on('Page.frameStartedNavigating', ({ frameId, navigationType }) => {
        if (frameId !== this.mainFrameId && (navigationType === 'historyDifferentDocument' || navigationType === 'historySameDocument')) this.subframeTraversals.add(frameId);
      }),
      session.on('Page.frameDetached', ({ frameId, reason }) => {
        if (reason !== 'swap') this.removeFrame(frameId);
        this.changed();
      }),
      session.on('Page.lifecycleEvent', ({ frameId, loaderId, name }) => {
        const frame = this.frameStates.get(frameId) ?? this.upsertFrame(frameId, undefined, session);
        if (name === 'init') {
          if (frameId === this.mainFrameId && loaderId !== '') this.seenMainLoaders.add(loaderId);
          frame.loaderId = loaderId;
          frame.lifecycle = new Set();
        } else if (frame.loaderId === loaderId || frame.loaderId === '') {
          frame.lifecycle.add(name);
        }
        this.changed();
      }),
      session.on('Page.frameStoppedLoading', ({ frameId }) => {
        if (frameId === this.mainFrameId) {
          this.mainFrameNavigating = false;
          this.pendingDocument = undefined;
        }
        const frame = this.frameStates.get(frameId);
        if (frame === undefined) return;
        frame.loading = false;
        frame.lifecycle.add('DOMContentLoaded');
        frame.lifecycle.add('load');
        this.changed();
      }),
      session.on('Runtime.executionContextCreated', ({ context }) => {
        const aux = context.auxData as { frameId?: string; isDefault?: boolean } | undefined;
        if (aux?.frameId === undefined) return;
        const frame = this.frameStates.get(aux.frameId) ?? this.upsertFrame(aux.frameId, undefined, session);
        if (frame.session !== session) return;
        if (aux.isDefault === true) {
          frame.mainWorldId = context.id;
          frame.functions.clear();
          this.prewarmEngineWorld(frame);
        } else if (context.name === WORLD_NAME) {
          frame.isolatedWorldId = context.id;
          this.prewarmEngineWorld(frame);
        }
        this.changed();
      }),
      session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
        const frame = this.frameOfContext(session, executionContextId);
        if (frame === undefined) return;
        for (const [source, { contextId }] of frame.functions) if (contextId === executionContextId) frame.functions.delete(source);
        if (frame.mainWorldId === executionContextId) {
          frame.mainWorldId = undefined;
          this.changed();
        }
        if (frame.isolatedWorldId === executionContextId) {
          frame.isolatedWorldId = undefined;
          frame.isolated = undefined;
        }
      }),
      session.on('Runtime.executionContextsCleared', () => {
        let droppedMain = false;
        for (const frame of this.frameStates.values()) {
          if (frame.session !== session) continue;
          if (frame.mainWorldId !== undefined) droppedMain = true;
          this.dropContexts(frame);
        }
        if (droppedMain) this.changed();
      }),
      session.on('Network.requestWillBeSent', (event) => {
        this.requestStarted(session, event);
      }),
      session.on('Network.loadingFinished', ({ requestId }) => this.requestEnded(session, requestId)),
      session.on('Network.loadingFailed', ({ requestId, errorText }) => this.requestEnded(session, requestId, errorText)),
      session.on('Page.javascriptDialogOpening', (event) => this.dialogOpened(session, event)),
      session.on('Page.javascriptDialogClosed', () => {
        const record = this.openDialogs.find((dialog) => dialog.session === session && dialog.open);
        if (record !== undefined) this.dialogDone(record);
      }),
      session.on('Page.fileChooserOpened', ({ frameId, backendNodeId }) => {
        this.chooserWaits.shift()?.({ session, frameId, backendNodeId });
      }),
      session.on('Target.attachedToTarget', (event) => this.trackChildAttached(event, session)),
      session.on('Target.detachedFromTarget', ({ sessionId }) => this.childDetached(sessionId)),
      session.on('Inspector.targetCrashed', () => {
        if (session === this.session || this.crashedSessions.has(session)) return;
        this.crashedSessions.add(session);
        this.changed();
      }),
    ];
    if (session === this.session) {
      offs.push(session.on('Inspector.targetCrashed', () => this.markCrashed()), session.on('Inspector.detached', () => this.markClosed()));
    }
    return offs;
  }

  private trackChildAttached(event: Protocol.Target.AttachedToTargetEvent, parent: Session): void {
    const work = this.childAttached(event, parent).catch(() => undefined);
    if (event.targetInfo.type !== 'iframe') return;
    this.pendingChildren.add(work);
    void work.finally(() => this.pendingChildren.delete(work));
  }

  private async childAttached({ sessionId, targetInfo, waitingForDebugger }: Protocol.Target.AttachedToTargetEvent, parent: Session): Promise<void> {
    const child = this.connection.session(sessionId);
    this.childParents.set(sessionId, parent.sessionId);
    const info: ChildSessionInfo = { targetId: targetInfo.targetId, type: targetInfo.type, url: targetInfo.url };
    if (targetInfo.type !== 'iframe') {
      const offs = [
        child.on('Inspector.targetReloadedAfterCrash', () => void child.send('Runtime.runIfWaitingForDebugger').catch(() => undefined)),
        ...targetInfo.type === 'worker'
          ? [
            child.on('Target.attachedToTarget', (event) => this.trackChildAttached(event, child)),
            child.on('Target.detachedFromTarget', ({ sessionId: detached }) => this.childDetached(detached)),
            child.on('Network.requestWillBeSent', (event) => this.requestStarted(child, event)),
            child.on('Network.loadingFinished', ({ requestId }) => this.requestEnded(child, requestId)),
            child.on('Network.loadingFailed', ({ requestId, errorText }) => this.requestEnded(child, requestId, errorText)),
          ]
          : [],
      ];
      this.sessions.set(sessionId, { session: child, info, offs });
      const setup: Promise<unknown>[] = [this.sessionStarted(child, info).catch(() => undefined)];
      if (targetInfo.type === 'worker') {
        setup.push(...this.workerEmulationCommands(child));
        setup.push(child.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => undefined));
        setup.push(child.send('Network.enable').catch(() => undefined));
      }
      await Promise.all([...setup, child.send('Runtime.runIfWaitingForDebugger').catch(() => undefined)]);
      return;
    }
    const existing = this.frameStates.get(targetInfo.targetId);
    this.upsertFrame(targetInfo.targetId, existing?.parentId, child);
    await this.setUpSession(child, info, false, this.recovering && !waitingForDebugger).catch(() => {
      this.failedSessions.add(child);
      this.changed();
    });
  }

  private childDetached(sessionId: string): void {
    this.childParents.delete(sessionId);
    for (const [child, parent] of Array.from(this.childParents)) if (parent === sessionId) this.childDetached(child);
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) return;
    this.sessions.delete(sessionId);
    for (const off of entry.offs) off();
    for (const frame of Array.from(this.frameStates.values())) if (frame.session === entry.session && this.frameStates.has(frame.frameId)) this.removeFrame(frame.frameId);
    this.dropInflight((request) => request.sessionId === sessionId);
    for (const key of Array.from(this.documentRequests.keys())) if (key.startsWith(`${sessionId}:`)) this.documentRequests.delete(key);
    this.changed();
  }

  private dialogDone(record: { readonly session: Session; open: boolean; decided: boolean }): void {
    if (!record.open) return;
    record.open = false;
    this.openDialogs.splice(this.openDialogs.indexOf(record), 1);
    this.changed();
  }

  private dialogOpened(session: Session, event: Protocol.Page.JavascriptDialogOpeningEvent): void {
    const record = { session, open: true, decided: false };
    this.openDialogs.push(record);
    const answer = async (accept: boolean, promptText?: string): Promise<void> => {
      if (record.decided) throw new Error('the dialog was already accepted or dismissed');
      record.decided = true;
      try {
        await session.send('Page.handleJavaScriptDialog', { accept, ...(promptText === undefined ? {} : { promptText }) });
      } finally {
        this.dialogDone(record);
      }
    };
    const dialog: CdpDialog = {
      type: () => event.type,
      message: () => event.message,
      defaultValue: () => event.defaultPrompt ?? '',
      accept: (promptText) => answer(true, promptText),
      dismiss: () => answer(false),
    };
    this.changed();
    if (this.onDialog === undefined) {
      void dialog.dismiss().catch(() => undefined);
      return;
    }
    try {
      this.onDialog(dialog);
    } catch {
      void dialog.dismiss().catch(() => undefined);
    }
  }
}
