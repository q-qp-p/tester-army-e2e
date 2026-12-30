import nodePath from 'node:path';
import { describeValue } from '../config/validate.ts';
import { isKeyModifier, KEY_MODIFIERS, SCROLL_EDGES, SCROLL_STEP, type KeyModifier, type ScrollEdge } from '../engine/contract.ts';
import type { LocatorAction, LocatorExpression, Observation, SemanticNode } from '../engine/surface.ts';
import { locatorBrand } from '../internal/brands.ts';
import { isSecret } from '../secrets.ts';
import { asEngineError, MAX_STALE_RELOCATIONS, TestError, withHint } from '../internal/errors.ts';
import { isPercentage, requireFinitePoint } from '../internal/geometry.ts';
import { isCheckable, isValueControl } from '../internal/roles.ts';
import { isPlainObject, rejectUnknownOptions } from '../internal/options.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import { SCROLL_INTO_VIEW_LIMIT_MS, scrollIntoViewGaveUp, SWIPE, swipeAction, validateSwipeDuration } from '../internal/swipe.ts';
import { isReadonlyArray, obj } from '../internal/objects.ts';
import { isTextMatch, normalizeText } from '../internal/text.ts';
import type {
  ActionOptions,
  ClickOptions,
  FilePayload,
  LongPressOptions,
  Locator,
  Point,
  PressSequentiallyOptions,
  Role,
  RoleAlias,
  RoleOptions,
  ScreenQueries,
  ScreenScope,
  ScreenCoordinate,
  ScreenPoint,
  ScrollUntilVisibleOptions,
  Secret,
  SelectOption,
  SwipeOptions,
  SwipePathOptions,
  TapOptions,
  TextMatch,
  TextMatchOptions,
} from '../types.ts';
import type { StepRecorder } from '../run/steps.ts';
import { attributeOf, denySecureRead, isNodeVisible, locatorDetails, readsFieldValue, translateLocatorError, type LocatorEngine } from './engine.ts';
import { createKeyboard } from './keyboard.ts';
import {
  describeExpression,
  filterExpression,
  indexExpression,
  roleQuery,
  testIdQuery,
  textQuery,
} from './expression.ts';
import { abortError, cancelledError, type Deadline, isInputBudgetTimeout, isOperationTimeout, POLL_INTERVAL_MS, pollReads } from '../internal/time.ts';
import { SampleHistory } from '../expect/samples.ts';
import type { ArtifactSink } from '../run/client.ts';

export interface SecretResolver {
  resolve(secret: Secret): Promise<string>;
}

export interface ScreenContext {
  readonly appBase?: string | undefined;
  readonly engine: LocatorEngine;
  readonly steps: StepRecorder;
  readonly secrets: SecretResolver;
  readonly artifacts: ArtifactSink;
  readonly projectRoot?: string;
  readonly renderTree: (observation: Observation) => string;
}

export interface LocatorInternals {
  readonly expression: LocatorExpression;
  readonly context: ScreenContext;
}

const internalsSlot = realmSlot<LocatorInternals>('e2e.locatorInternals.v1');

interface ScreenInternals {
  readonly context: ScreenContext;
  readonly scoped: boolean;
  readonly scope: LocatorExpression | undefined;
  readonly build: (expression: LocatorExpression) => LocatorExpression;
}

const screenSlot = realmSlot<ScreenInternals>('e2e.screenInternals.v1');

export function screenInternals(screen: unknown): ScreenInternals | undefined {
  return screenSlot.get(screen);
}

export function locatorInternals(locator: unknown): LocatorInternals | undefined {
  if (typeof locator !== 'object' || locator === null) return undefined;
  if ((locator as Record<PropertyKey, unknown>)[locatorBrand] !== true) return undefined;
  return internalsSlot.get(locator);
}

export function createScreen(context: ScreenContext): ScreenScope {
  const input = new ScreenInput(context);
  const screen: ScreenScope = {
    ...boundQueries(new QueriesImpl(context, undefined, undefined)),
    tapAt: input.tapAt.bind(input),
    doubleTapAt: input.doubleTapAt.bind(input),
    swipe: input.swipe.bind(input),
    scrollUntilVisible: input.scrollUntilVisible.bind(input),
    scrollTo: input.scrollTo.bind(input),
    tree: input.tree.bind(input),
    debug: input.debug.bind(input),
    pause: input.pause.bind(input),
    get keyboard() {
      return createKeyboard(context);
    },
  };
  screenSlot.set(screen, screenInternalsOf(context, undefined, undefined));
  return screen;
}

export function createLocator(context: ScreenContext, expression: LocatorExpression): Locator {
  return new LocatorImpl(context, expression);
}

export function createScopedScreen(context: ScreenContext, wrap: (expression: LocatorExpression) => LocatorExpression): ScreenQueries {
  const queries = boundQueries(new QueriesImpl(context, undefined, wrap));
  screenSlot.set(queries, screenInternalsOf(context, undefined, wrap));
  return queries;
}

function boundQueries(impl: QueriesImpl): ScreenQueries {
  return {
    getByRole: impl.getByRole.bind(impl),
    getByLabel: impl.getByLabel.bind(impl),
    getByPlaceholder: impl.getByPlaceholder.bind(impl),
    getByText: impl.getByText.bind(impl),
    getByDisplayValue: impl.getByDisplayValue.bind(impl),
    getByTestId: impl.getByTestId.bind(impl),
  };
}

function screenInternalsOf(context: ScreenContext, scope: LocatorExpression | undefined, wrap: ((expression: LocatorExpression) => LocatorExpression) | undefined): ScreenInternals {
  return { context, scoped: wrap !== undefined, scope, build: (expression) => (wrap === undefined ? expression : wrap(expression)) };
}

const TEXT_OPTION_KEYS = ['exact', 'visible'] as const;

const ROLE_FILTER_KEYS = [...TEXT_OPTION_KEYS, 'checked', 'disabled', 'selected', 'expanded', 'pressed', 'level'] as const;

const ROLE_OPTION_KEYS = ['name', ...ROLE_FILTER_KEYS] as const;

const WAIT_FOR_STATES: readonly string[] = ['attached', 'detached', 'visible', 'hidden'];

const ABSENCE_STATES: ReadonlySet<string> = new Set(['detached', 'hidden']);

type WaitForState = NonNullable<NonNullable<Parameters<Locator['waitFor']>[0]>['state']>;
type TapAction = Extract<LocatorAction, { kind: 'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap' }>;

function inWaitForState(node: SemanticNode | null, state: WaitForState): boolean {
  switch (state) {
    case 'attached':
      return node !== null;
    case 'detached':
      return node === null;
    case 'visible':
      return isNodeVisible(node);
    case 'hidden':
      return !isNodeVisible(node);
  }
}

function isFilePayload(value: unknown): value is FilePayload {
  if (!isPlainObject(value) || typeof value['name'] !== 'string' || value['name'].trim() === '') return false;
  return typeof value['mimeType'] === 'string' && Buffer.isBuffer(value['buffer']);
}

class QueriesImpl implements ScreenQueries {
  constructor(
    protected readonly context: ScreenContext,
    private readonly scope: LocatorExpression | undefined,
    private readonly wrap: ((expression: LocatorExpression) => LocatorExpression) | undefined,
  ) {}

  private build(expression: LocatorExpression): LocatorExpression {
    return this.wrap === undefined ? expression : this.wrap(expression);
  }

  getByRole(role: Role | RoleAlias, nameOrOptions?: TextMatch | RoleOptions, maybeOptions?: Omit<RoleOptions, 'name'>): Locator {
    const named = isTextMatch(nameOrOptions);
    if (!named && maybeOptions !== undefined) {
      throw new TestError('INVALID_LOCATOR', 'getByRole takes options as its third argument only after a name: getByRole(role, name, options)');
    }
    const options = named ? maybeOptions : nameOrOptions;
    rejectUnknownOptions('getByRole', options, named ? ROLE_FILTER_KEYS : ROLE_OPTION_KEYS, 'INVALID_LOCATOR');
    const query = named ? { ...options, name: nameOrOptions } : options;
    return new LocatorImpl(this.context, this.build(roleQuery(role, query, this.scope)));
  }

  getByLabel(text: TextMatch, options?: TextMatchOptions): Locator {
    rejectUnknownOptions('getByLabel', options, TEXT_OPTION_KEYS, 'INVALID_LOCATOR');
    return new LocatorImpl(this.context, this.build(textQuery('label', text, options, this.scope)));
  }

  getByPlaceholder(text: TextMatch, options?: TextMatchOptions): Locator {
    rejectUnknownOptions('getByPlaceholder', options, TEXT_OPTION_KEYS, 'INVALID_LOCATOR');
    return new LocatorImpl(
      this.context,
      this.build(textQuery('placeholder', text, options, this.scope)),
    );
  }

  getByText(text: TextMatch, options?: TextMatchOptions): Locator {
    rejectUnknownOptions('getByText', options, TEXT_OPTION_KEYS, 'INVALID_LOCATOR');
    return new LocatorImpl(this.context, this.build(textQuery('text', text, options, this.scope)));
  }

  getByDisplayValue(value: TextMatch, options?: TextMatchOptions): Locator {
    rejectUnknownOptions('getByDisplayValue', options, TEXT_OPTION_KEYS, 'INVALID_LOCATOR');
    return new LocatorImpl(
      this.context,
      this.build(textQuery('displayValue', value, options, this.scope)),
    );
  }

  getByTestId(id: TextMatch, options?: { visible?: boolean }): Locator {
    rejectUnknownOptions('getByTestId', options, ['visible'], 'INVALID_LOCATOR');
    return new LocatorImpl(this.context, this.build(testIdQuery(id, options, this.scope)));
  }
}

class ScreenInput {
  constructor(private readonly context: ScreenContext) {}

  async tapAt(point: ScreenPoint, options?: ActionOptions): Promise<void> {
    rejectUnknownOptions('tapAt', options, ['timeout']);
    const at = requireScreenPoint(point, 'tapAt');
    await this.context.steps.run('screen', 'screen.tapAt', describePoint(at), () =>
      this.context.engine.performAt(at, { kind: 'tap' }, options?.timeout),
    );
  }

  async doubleTapAt(point: ScreenPoint, options?: ActionOptions): Promise<void> {
    rejectUnknownOptions('doubleTapAt', options, ['timeout']);
    const at = requireScreenPoint(point, 'doubleTapAt');
    await this.context.steps.run('screen', 'screen.doubleTapAt', describePoint(at), () =>
      this.context.engine.performAt(at, { kind: 'doubleTap' }, options?.timeout),
    );
  }

  async swipe(options: SwipeOptions | SwipePathOptions): Promise<void> {
    if (isSwipePath(options)) {
      rejectUnknownOptions('swipe', options, ['from', 'to', 'duration']);
      const from = requireScreenPoint(options.from, 'swipe from');
      const to = requireScreenPoint(options.to, 'swipe to');
      const durationMs = validateSwipeDuration('swipe', options.duration);
      await this.context.steps.run(
        'screen',
        'screen.swipe',
        `${describePoint(from)} → ${describePoint(to)}`,
        () =>
          this.context.engine.performAt(
            from,
            obj({
              kind: 'swipeTo' as const,
              target: to,
              durationMs,
            }),
          ),
      );
      return;
    }
    rejectUnknownOptions('swipe', options, ['direction', 'distance', 'duration']);
    const action = swipeAction('swipe', options.direction, options, SWIPE);
    await this.context.steps.run('screen', 'screen.swipe', options.direction, async () => {
      const { engine } = this.context;
      await engine.session.swipe(action, engine.operation());
    });
  }

  scrollUntilVisible(target: Locator, options?: ScrollUntilVisibleOptions): Promise<void> {
    return scrollUntilVisible(this.context, undefined, target, options);
  }

  async scrollTo(edge: ScrollEdge, options?: ActionOptions): Promise<void> {
    rejectUnknownOptions('scrollTo', options, ['timeout']);
    requireScrollEdge(edge);
    await this.context.steps.run('screen', 'screen.scrollTo', edge, () =>
      this.context.engine.scrollTo(undefined, edge, options?.timeout),
    );
  }

  tree(options?: ActionOptions): Promise<string> {
    return this.readTree('screen.tree', options);
  }

  async debug(options?: ActionOptions): Promise<void> {
    console.log(await this.readTree('screen.debug', options));
  }

  async pause(): Promise<void> {
    await this.context.steps.pause();
  }

  private async readTree(api: string, options: ActionOptions | undefined): Promise<string> {
    rejectUnknownOptions(api, options, ['timeout']);
    return await this.context.steps.run('screen', api, 'whole screen', async () => {
      const { engine } = this.context;
      return this.context.renderTree(await engine.session.observe(engine.operationWithin(engine.deadline(options?.timeout))));
    });
  }
}

async function scrollUntilVisible(context: ScreenContext, scope: LocatorExpression | undefined, target: Locator, options: ScrollUntilVisibleOptions | undefined): Promise<void> {
  const internals = ownedLocator(context, target, 'scrollUntilVisible');
  rejectUnknownOptions('scrollUntilVisible', options, ['direction', 'distance', 'duration', 'timeout']);
  const step = swipeAction('scrollUntilVisible', options?.direction === undefined ? 'down' : options.direction, options, SCROLL_STEP);
  const { engine } = context;
  const swipeStep = (deadline: Deadline, continuation: boolean) => {
    const swipe = continuation ? { ...step, continuation: true as const } : step;
    return scope === undefined ? engine.session.swipe(swipe, engine.operationWithin(deadline)) : engine.performUntil(scope, swipe, deadline);
  };
  const label = describeExpression(internals.expression);
  await context.steps.run('screen', 'screen.scrollUntilVisible', label, async () => {
    const deadline = engine.deadline(options?.timeout ?? 30_000);
    const notVisible = (cause?: unknown) =>
      new TestError('LOCATOR_NOT_FOUND', `target did not become visible while scrolling: ${label}`, {
        details: locatorDetails(internals.expression, deadline.elapsed()),
        ...(cause === undefined ? {} : { cause }),
      });
    const reads = engine.reads(deadline);
    let sampled = false;
    let swiped = false;
    let stale = 0;
    let gaveUp: { readonly cause: unknown } | undefined;
    for (;;) {
      const window = gaveUp === undefined ? reads : reads.confirming(POLL_INTERVAL_MS);
      let node: SemanticNode | null;
      try {
        ({ node } = await engine.tryRead(internals.expression, window));
        sampled = true;
      } catch (cause) {
        if (!sampled) throw cause;
        const confirmationTimedOut = gaveUp !== undefined && deadline.expired() && isOperationTimeout(cause);
        if (window.cutOff(cause) || confirmationTimedOut) throw notVisible(gaveUp?.cause ?? cause);
        throw cause;
      }
      if (isNodeVisible(node)) {
        if (!engine.supports('scrollIntoView') || deadline.expired() || gaveUp !== undefined) return;
        try {
          await engine.session.perform(node.ref, { kind: 'scrollIntoView' }, engine.readOperation(Math.min(deadline.remaining(), SCROLL_INTO_VIEW_LIMIT_MS)));
        } catch (cause) {
          if (engine.signal.aborted) throw abortError(engine.signal, () => cancelledError(cause));
          const engineError = asEngineError(cause);
          if (engineError?.code === 'NODE_STALE' && engineError.retryable) {
            if (deadline.expired() || stale >= MAX_STALE_RELOCATIONS) throw notVisible(cause);
            stale += 1;
            continue;
          }
          if (!scrollIntoViewGaveUp(cause)) throw translateLocatorError(cause, internals.expression);
          gaveUp = { cause };
          continue;
        }
        return;
      }
      if (deadline.expired()) throw notVisible(gaveUp?.cause);
      gaveUp = undefined;
      try {
        await swipeStep(deadline, swiped);
        swiped = true;
      } catch (cause) {
        if (deadline.expired() || (isOperationTimeout(cause) && deadline.remaining() < POLL_INTERVAL_MS) || isInputBudgetTimeout(cause)) {
          throw notVisible(cause);
        }
        throw cause;
      }
    }
  });
}

export function ownedLocator(context: ScreenContext, candidate: unknown, api: string): LocatorInternals {
  const internals = locatorInternals(candidate);
  if (internals === undefined) {
    throw new TestError('INVALID_LOCATOR', `${api} requires an e2e locator`);
  }
  const [given, own] = [internals.context.engine.screen, context.engine.screen];
  if (internals.context.engine.session !== context.engine.session || (given !== undefined && own !== undefined && given !== own)) {
    throw new TestError(
      'INVALID_LOCATOR',
      `${api} requires a locator made by this screen; the one given belongs to another screen, another target, or another engine session`,
    );
  }
  return internals;
}

export function joinedLocator(context: ScreenContext, candidate: unknown, api: string): LocatorInternals {
  const { expression, context: given } = ownedLocator(context, candidate, api);
  const screen = given.engine.screen;
  if (screen === undefined || context.engine.screen !== undefined) return { expression, context };
  return { expression, context: { ...context, engine: context.engine.onScreen(screen) } };
}

class LocatorImpl extends QueriesImpl implements Locator {
  readonly [locatorBrand] = true;

  constructor(
    context: ScreenContext,
    private readonly expression: LocatorExpression,
  ) {
    super(context, expression, undefined);
    screenSlot.set(this, screenInternalsOf(context, expression, undefined));
    internalsSlot.set(this, { expression, context });
  }

  private get label(): string {
    return describeExpression(this.expression);
  }

  private action(api: string, body: () => Promise<void>): Promise<void> {
    return this.context.steps.run('locator', api, this.label, body);
  }

  private perform(
    verb: string,
    action: LocatorAction | ((deadline: Deadline) => Promise<LocatorAction>),
    options: ActionOptions | undefined,
  ): Promise<void> {
    rejectUnknownOptions(verb, options, ['timeout']);
    return this.action(`locator.${verb}`, () =>
      this.context.engine.perform(this.expression, action, options?.timeout),
    );
  }

  tap(options?: TapOptions): Promise<void> {
    return this.tapWith('tap', options);
  }

  click(options?: TapOptions): Promise<void> {
    return this.tapWith('click', options);
  }

  private tapWith(api: 'tap' | 'click', options: TapOptions | undefined): Promise<void> {
    rejectUnknownOptions(api, options, ['timeout', 'position', 'modifiers', 'count']);
    const modifiers = requireModifiers(options?.modifiers, api);
    const count = requireTapCount(options?.count, api);
    const pointer: { readonly pointer?: 'mouse' } = api === 'click' ? { pointer: 'mouse' } : {};
    if (options?.position === undefined) {
      if (count === 1) return this.dispatchTap(api, { kind: 'tap', ...pointer, ...modifiers }, options?.timeout);
      if (count === 2) return this.dispatchTap(api, { kind: 'doubleTap', ...pointer, ...modifiers }, options?.timeout, count);
      return this.dispatchTap(api, { kind: 'multiTap', count, ...pointer, ...modifiers }, options?.timeout, count);
    }
    if (count !== 1) {
      throw new TestError('INVALID_ARGUMENT', `${api}() does not take count with a position yet; drop one of them`);
    }
    if (modifiers.modifiers !== undefined) {
      throw new TestError('INVALID_ARGUMENT', `${api}() does not take modifiers with a position yet; drop one of them`);
    }
    const position = requirePoint(options.position, `${api} position`);
    return this.context.steps.run(
      'locator',
      `locator.${api}`,
      `${this.label} at ${describePoint(position)}`,
      () => this.context.engine.performWithin(this.expression, position, { kind: 'tap', ...pointer }, options.timeout),
    );
  }

  doubleTap(options?: ClickOptions): Promise<void> {
    return this.clickWith('doubleTap', options);
  }

  dblclick(options?: ClickOptions): Promise<void> {
    return this.clickWith('dblclick', options);
  }

  secondaryTap(options?: ClickOptions): Promise<void> {
    return this.clickWith('secondaryTap', options);
  }

  private clickWith(
    api: 'doubleTap' | 'dblclick' | 'secondaryTap',
    options: ClickOptions | undefined,
  ): Promise<void> {
    rejectUnknownOptions(api, options, ['timeout', 'modifiers']);
    const modifiers = requireModifiers(options?.modifiers, api);
    const action: TapAction =
      api === 'dblclick'
        ? { kind: 'doubleTap', pointer: 'mouse', ...modifiers }
        : { kind: api, ...modifiers };
    return this.dispatchTap(api, action, options?.timeout);
  }

  private dispatchTap(api: string, action: TapAction, timeout: number | undefined, count?: number): Promise<void> {
    const times = count === undefined ? '' : ` ${count} times`;
    const held = action.modifiers === undefined || action.modifiers.length === 0 ? '' : ` with ${action.modifiers.join('+')}`;
    return this.context.steps.run('locator', `locator.${api}`, `${this.label}${times}${held}`, () =>
      this.context.engine.perform(this.expression, action, timeout),
    );
  }

  longPress(options?: LongPressOptions): Promise<void> {
    rejectUnknownOptions('longPress', options, ['timeout', 'duration']);
    const durationMs = validateLongPress(options?.duration);
    return this.action('locator.longPress', () =>
      this.context.engine.perform(this.expression, obj({ kind: 'longPress' as const, durationMs }), options?.timeout),
    );
  }

  fill(value: string | Secret, options?: ActionOptions): Promise<void> {
    const sensitive = isSecret(value);
    if (!sensitive && typeof value !== 'string') {
      throw new TestError('INVALID_ARGUMENT', `fill takes a string or a Secret, got ${describeValue(value)}`);
    }
    rejectUnknownOptions('fill', options, ['timeout']);
    return this.action('locator.fill', async () =>
      this.context.engine.perform(
        this.expression,
        {
          kind: 'fill',
          value: sensitive ? await this.context.secrets.resolve(value) : value,
          sensitive,
        },
        options?.timeout,
      ),
    );
  }

  pressSequentially(text: string, options?: PressSequentiallyOptions): Promise<void> {
    if (isSecret(text)) {
      throw new TestError(
        'INVALID_ARGUMENT',
        'pressSequentially takes a plain string; a Secret goes through fill, which never types it as keystrokes',
      );
    }
    if (typeof text !== 'string') {
      throw new TestError('INVALID_ARGUMENT', 'pressSequentially requires a string');
    }
    rejectUnknownOptions('pressSequentially', options, ['timeout', 'delay']);
    const delay = validateDelay(options?.delay);
    const chunks = delay === undefined && text.length > 0 ? [text] : [...text];
    return this.action('locator.pressSequentially', () =>
      this.context.engine.pressSequentially(this.expression, chunks, delay ?? 0, options?.timeout),
    );
  }

  clear(options?: ActionOptions): Promise<void> {
    return this.perform('clear', { kind: 'clear' }, options);
  }

  press(key: string, options?: ActionOptions): Promise<void> {
    return this.perform('press', { kind: 'press', key }, options);
  }

  check(options?: ActionOptions): Promise<void> {
    return this.perform('check', { kind: 'check' }, options);
  }

  uncheck(options?: ActionOptions): Promise<void> {
    return this.perform('uncheck', { kind: 'uncheck' }, options);
  }

  async selectOption(value: SelectOption, options?: ActionOptions): Promise<void> {
    requireSelectOption(value);
    await this.perform('selectOption', { kind: 'selectOption', value }, options);
  }

  focus(options?: ActionOptions): Promise<void> {
    return this.perform('focus', { kind: 'focus' }, options);
  }

  blur(options?: ActionOptions): Promise<void> {
    return this.perform('blur', { kind: 'blur' }, options);
  }

  hover(options?: ActionOptions): Promise<void> {
    return this.perform('hover', { kind: 'hover' }, options);
  }

  setInputFiles(files: string | readonly string[] | FilePayload | readonly FilePayload[], options?: ActionOptions): Promise<void> {
    const list: readonly unknown[] = isReadonlyArray(files) ? [...files] : [files];
    if (list.some((entry) => typeof entry === 'string') && list.some(isPlainObject)) {
      throw new TestError('INVALID_ARGUMENT', 'File paths cannot be mixed with buffers');
    }
    if (list.length === 0 && !this.context.engine.supports('setInputFiles') &&
        this.context.engine.supports('setInputFilePayloads')) {
      return this.perform('setInputFiles', { kind: 'setInputFilePayloads', files: [] }, options);
    }
    if (list.length === 0 || typeof list[0] === 'string') {
      const base = this.context.projectRoot;
      const paths = list.map((entry) => {
        if (typeof entry !== 'string' || entry.trim() === '') {
          throw new TestError('INVALID_ARGUMENT', 'setInputFiles paths must be non-empty strings');
        }
        return base === undefined ? entry : nodePath.resolve(base, entry);
      });
      return this.perform('setInputFiles', { kind: 'setInputFiles', paths }, options);
    }
    const payloads = list.map((entry) => {
      if (!isFilePayload(entry)) {
        throw new TestError('INVALID_ARGUMENT', 'setInputFiles payloads require a non-empty name, a mimeType string, and a Buffer');
      }
      rejectUnknownOptions('setInputFiles payload', entry, ['name', 'mimeType', 'buffer']);
      return { name: entry.name, mimeType: entry.mimeType, buffer: entry.buffer };
    });
    if (payloads.reduce((size, file) => size + file.buffer.byteLength, 0) >= 50 * 1024 * 1024) {
      throw new TestError('INVALID_ARGUMENT', 'Cannot set buffer larger than 50Mb, please write it to a file and pass its path instead.');
    }
    const snapshots = payloads.map((file) => ({ ...file, buffer: new Uint8Array(file.buffer) }));
    return this.perform('setInputFiles', { kind: 'setInputFilePayloads', files: snapshots }, options);
  }

  dragTo(target: Locator, options?: ActionOptions): Promise<void> {
    const internals = ownedLocator(this.context, target, 'dragTo');
    return this.perform(
      'dragTo',
      async (deadline) => ({
        kind: 'dragTo',
        target: await this.context.engine.resolveExactlyOne(internals.expression, deadline),
      }),
      options,
    );
  }

  scrollIntoView(options?: ActionOptions): Promise<void> {
    return this.perform('scrollIntoView', { kind: 'scrollIntoView' }, options);
  }

  scrollUntilVisible(target: Locator, options?: ScrollUntilVisibleOptions): Promise<void> {
    return scrollUntilVisible(this.context, this.expression, target, options);
  }

  scrollTo(edge: ScrollEdge, options?: ActionOptions): Promise<void> {
    rejectUnknownOptions('scrollTo', options, ['timeout']);
    requireScrollEdge(edge);
    return this.context.steps.run('locator', 'locator.scrollTo', `${this.label} → ${edge}`, () =>
      this.context.engine.scrollTo(this.expression, edge, options?.timeout),
    );
  }

  swipe(options: SwipeOptions & ActionOptions): Promise<void> {
    rejectUnknownOptions('swipe', options, ['direction', 'distance', 'duration', 'timeout']);
    const action = swipeAction('swipe', options.direction, options, SWIPE);
    return this.action('locator.swipe', () => this.context.engine.perform(this.expression, action, options.timeout));
  }

  async textContent(): Promise<string | null> {
    const node = await this.readGuarded();
    if (node.text === undefined) return null;
    return normalizeText(node.text);
  }

  async inputValue(): Promise<string> {
    const node = await this.readGuarded();
    if (node.value !== undefined) return node.value;
    if (isValueControl(node)) return '';
    throw new TestError('ACTION_FAILED', `Node is not an <input>, <textarea> or <select> element, or it labels a secure field whose value is withheld: ${this.label}`);
  }

  async getAttribute(name: string): Promise<string | null> {
    const node = await this.readGuarded(readsFieldValue(name));
    return attributeOf(node, name);
  }

  async isVisible(): Promise<boolean> {
    return isNodeVisible(await this.context.engine.readNow(this.expression));
  }

  async isHidden(): Promise<boolean> {
    return !(await this.isVisible());
  }

  async isEnabled(): Promise<boolean> {
    const node = await this.readGuarded(false);
    return node.states?.disabled !== true;
  }

  async isDisabled(): Promise<boolean> {
    return !(await this.isEnabled());
  }

  async isChecked(): Promise<boolean> {
    const node = await this.readGuarded(false);
    if (!isCheckable(node)) throw new TestError('ACTION_FAILED', `Not a checkbox or radio button: ${this.label}`);
    return node.states?.checked === true;
  }

  async boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> {
    const node = await this.readGuarded(false);
    return node.rect ?? null;
  }

  screenshot(label?: string): Promise<string> {
    if (label !== undefined && typeof label !== 'string') {
      throw new TestError('INVALID_ARGUMENT', `locator.screenshot() takes a label for the file's name, got ${describeValue(label)}; the file is saved with the attempt's artifacts and its path is returned`);
    }
    const { artifacts, engine, steps } = this.context;
    return steps.run('locator', 'locator.screenshot', label === undefined ? this.label : `${this.label} → ${label}`, async () => {
      const { captureMatch } = await import('./element-screenshot.ts');
      const relative = await captureMatch(engine, artifacts.dir, this.expression, label);
      steps.attachArtifact(artifacts.register('screenshot', relative));
      return nodePath.join(artifacts.dir, relative);
    });
  }

  async count(): Promise<number> {
    return (await this.context.engine.readAllNow(this.expression)).length;
  }

  async all(): Promise<Locator[]> {
    const count = await this.count();
    return Array.from({ length: count }, (_, index) => this.nth(index));
  }

  async allTextContents(): Promise<string[]> {
    const nodes = await this.context.engine.readAllNow(this.expression);
    denySecureRead(nodes, this.label);
    return nodes.map((node) => normalizeText(node.text ?? ''));
  }

  async waitFor(options?: { state?: WaitForState; timeout?: number }): Promise<void> {
    rejectUnknownOptions('waitFor', options, ['state', 'timeout']);
    const state = options?.state === undefined ? 'visible' : options.state;
    if (!WAIT_FOR_STATES.includes(state)) {
      throw new TestError(
        'INVALID_ARGUMENT',
        `waitFor state must be one of ${WAIT_FOR_STATES.join(', ')}, got ${JSON.stringify(state)}`,
      );
    }
    await this.context.steps.run('locator', 'locator.waitFor', `${this.label} → ${state}`, async () => {
      const { engine } = this.context;
      const deadline = engine.deadline(options?.timeout);
      const samples = new SampleHistory('waitFor', (text) => engine.redact(text));
      let absent = false;
      await samples.record(engine, () =>
        pollReads({
          deadline,
          reads: engine.reads(deadline),
          signal: engine.signal,
          negated: false,
          evaluate: async (reads) => {
            const { node } = await engine.tryRead(this.expression, reads, ABSENCE_STATES.has(state) ? 'empty' : 'wait');
            absent = node === null;
            if (node === null) samples.add('absent');
            else samples.add(isNodeVisible(node) ? 'visible' : 'hidden');
            return inWaitForState(node, state);
          },
          onTimeout: async (cause) =>
            new TestError('LOCATOR_NOT_FOUND', withHint(`locator did not become ${state}: ${this.label}`, absent ? await engine.missHint() : ''), {
              details: locatorDetails(this.expression, deadline.elapsed()),
              ...(cause === undefined ? {} : { cause }),
            }),
        }),
      );
    }, { verifies: true });
  }

  filter(options: { hasText?: TextMatch; hasNotText?: TextMatch; has?: Locator; hasNot?: Locator }): Locator {
    rejectUnknownOptions('filter', options, ['hasText', 'hasNotText', 'has', 'hasNot'], 'INVALID_LOCATOR');
    const { hasText, hasNotText, has, hasNot } = options ?? {};
    const hasPart = has === undefined ? undefined : joinedLocator(this.context, has, 'filter({ has })');
    const hasNotPart =
      hasNot === undefined ? undefined : joinedLocator(hasPart?.context ?? this.context, hasNot, 'filter({ hasNot })');
    return new LocatorImpl(
      hasNotPart?.context ?? hasPart?.context ?? this.context,
      filterExpression(this.expression, {
        ...(hasText !== undefined ? { hasText } : {}),
        ...(hasNotText !== undefined ? { hasNotText } : {}),
        ...(hasPart !== undefined ? { has: hasPart.expression } : {}),
        ...(hasNotPart !== undefined ? { hasNot: hasNotPart.expression } : {}),
      }),
    );
  }

  or(other: Locator): Locator {
    const right = joinedLocator(this.context, other, 'or');
    return new LocatorImpl(right.context, { kind: 'union', left: this.expression, right: right.expression });
  }

  first(): Locator {
    return new LocatorImpl(this.context, indexExpression(this.expression, 'first'));
  }

  last(): Locator {
    return new LocatorImpl(this.context, indexExpression(this.expression, 'last'));
  }

  nth(index: number): Locator {
    return new LocatorImpl(this.context, indexExpression(this.expression, index));
  }

  private async readGuarded(guardSecure = true): Promise<SemanticNode> {
    const node = await this.context.engine.read(this.expression);
    if (guardSecure) denySecureRead([node], this.label);
    return node;
  }
}

function requireScrollEdge(edge: unknown): asserts edge is ScrollEdge {
  if (!(SCROLL_EDGES as readonly unknown[]).includes(edge)) {
    throw new TestError('INVALID_ARGUMENT', `scrollTo takes an edge: ${SCROLL_EDGES.map((name) => `'${name}'`).join(', ')}; got ${describeValue(edge)}`);
  }
}

function isSwipePath(options: SwipeOptions | SwipePathOptions): options is SwipePathOptions {
  return typeof options === 'object' && options !== null && ('from' in options || 'to' in options);
}

function requirePoint(point: Point | undefined, what: string): Point {
  const at = requireFinitePoint(point, what);
  if (at.x < 0 || at.y < 0) {
    throw new TestError('INVALID_ARGUMENT', `${what} requires a point { x, y } of non-negative numbers`);
  }
  return at;
}

function requireScreenPoint(point: ScreenPoint | undefined, what: string): ScreenPoint {
  const { x, y } = (point ?? {}) as { readonly x?: unknown; readonly y?: unknown };
  return { x: requireCoordinate(x, what), y: requireCoordinate(y, what) };
}

function requireCoordinate(value: unknown, what: string): ScreenCoordinate {
  if (isPercentage(value)) return value;
  if (typeof value === 'string') {
    throw new TestError('INVALID_ARGUMENT', `${what} takes a percentage from '0%' through '100%', got ${JSON.stringify(value)}`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TestError('INVALID_ARGUMENT', `${what} requires a point { x, y } of finite numbers or percentages`);
  }
  if (value < 0) {
    throw new TestError('INVALID_ARGUMENT', `${what} requires a point { x, y } of non-negative numbers`);
  }
  return value;
}

function requireSelectOption(value: unknown): void {
  if (Array.isArray(value)) {
    throw new TestError(
      'INVALID_ARGUMENT',
      'selectOption takes one option per call; an array of options is not supported',
    );
  }
  if (typeof value === 'string') return;
  if (isPlainObject(value) && Object.getOwnPropertyNames(value).length === 1) {
    const { label, value: attribute, index } = value;
    if (typeof label === 'string' || typeof attribute === 'string') return;
    if (typeof index === 'number' && Number.isInteger(index) && index >= 0) return;
  }
  throw new TestError(
    'INVALID_ARGUMENT',
    'selectOption takes a label string or exactly one of { label }, { value }, { index } with a nonnegative integer index',
  );
}

function describePoint(point: ScreenPoint): string {
  return `(${point.x}, ${point.y})`;
}

function validateDelay(delay: number | undefined): number | undefined {
  if (delay === undefined) return undefined;
  if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) {
    throw new TestError('INVALID_ARGUMENT', 'pressSequentially delay must be a non-negative number of milliseconds');
  }
  return delay;
}

function validateLongPress(durationMs: number | undefined): number | undefined {
  if (durationMs === undefined) return undefined;
  if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 10_000) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `longPress duration must be an integer from 100 through 10000, got ${String(durationMs)}`,
    );
  }
  return durationMs;
}

function requireTapCount(value: unknown, api: string): number {
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TestError('INVALID_ARGUMENT', `${api}() count must be a positive safe integer, got ${describeValue(value)}`);
  }
  return value;
}

function requireModifiers(value: unknown, api: string): { modifiers?: readonly KeyModifier[] } {
  if (value === undefined) return {};
  if (!Array.isArray(value)) {
    throw new TestError('INVALID_ARGUMENT', `${api}() modifiers must be an array of ${KEY_MODIFIERS.join(', ')}`);
  }
  const modifiers: KeyModifier[] = [];
  for (const modifier of value) {
    if (!isKeyModifier(modifier)) {
      throw new TestError(
        'INVALID_ARGUMENT',
        `${api}() modifier ${describeValue(modifier)} is not one of ${KEY_MODIFIERS.join(', ')}`,
      );
    }
    if (modifiers.includes(modifier)) throw new TestError('INVALID_ARGUMENT', `${api}() names a modifier twice`);
    modifiers.push(modifier);
  }
  return { modifiers };
}
