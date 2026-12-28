import { realPath } from './real-path.ts';
import { findSourceMap, type SourceMap } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import util from 'node:util';
import { testCaseBrand } from '@e2e-dev/core/lib/internal/brands';
import { describeValue } from '@e2e-dev/core/lib/config/validate';
import { isRecordingMode, legacyTraceSpelling, RECORDING_MODES } from '../run/recording-modes.ts';
import { CollectionError } from '@e2e-dev/core/lib/internal/errors';
import { cancelledError, MAX_TIMER_MS, NEVER_ABORTS, withAbort } from '@e2e-dev/core/lib/internal/time';
import { validateTitle } from '@e2e-dev/core/lib/internal/ids';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import { abandonedLoadSlot, registrarModuleSlot } from '../internal/registrar-modules.ts';
import { expectedFailureOption, markRunningTestExpectedToFail } from '../internal/expected-failure.ts';
import { setRunningTestTimeout, slowRunningTest } from '../internal/test-timeout.ts';
import { runTestStep } from '../internal/test-step.ts';
import { readCondition } from '../internal/condition.ts';
import { isPromiseLike } from '../internal/promise-like.ts';
import { fixmeReason, parseModifierCall, skipRunningTest } from '../internal/skip.ts';
import { formatEachTitle, readRows } from './each.ts';
import { isPlainObject, unknownKeyMessage } from '@e2e-dev/core/lib/internal/options';
import type { SourceLocation } from '@e2e-dev/core/lib/internal/source';
import { fixtureNames, type FixtureUserFn } from './fixture-names.ts';
import { checkDeclaredFixtures, describeFixture, describeUser } from './fixture-plan.ts';
import { calledFrom, DIRECT_FRAMES, evaluatingModule, evaluatingModuleFromStack, MODULE_LOADER } from './evaluating-module.ts';
import { onBun } from '../internal/runtime.ts';
import { fixtureIdentities } from './fixture-identity.ts';
import { checkParallel, checkParallelNesting, configuredParallel } from './parallel.ts';
import type { Engine } from '@e2e-dev/core/lib/engine/index';
import type { FixtureScope, TestFixtures } from '../types/fixtures.ts';
import type { ConfigBase, ConfigFixtures, FixtureFn, InferredConfig, WorkerFixtures } from '../types/fixtures.ts';
import { displayPath } from '@e2e-dev/core/lib/internal/paths';
import { configSourceOf, type ActiveConfigContext } from '../config/config-identity.ts';
import type {
  DescribeAPI,
  DescribeConfigureOptions,
  DescribeOptions,
  DescribeRegistrar,
  EachFn,
  EachRegistrar,
  SetupOptions,
  TestAPI,
  TestCase,
  TestHookFn,
  TestOptions,
  TestRegistrar,
} from '../types/test.ts';

export interface GroupNode {
  readonly title: string;
  readonly options: DescribeOptions;
  readonly parent: GroupNode | undefined;
  readonly serial: boolean;
  /** The group's `parallel`, from its options or a `describe.configure()` call in its body. */
  parallel: boolean | undefined;
}

/**
 * How a test was registered; `fixme` and `todo` carry their own skip causes.
 * Focus is separate: `only` in its options or its groups' (`focusedTests`).
 */
export type TestMode = 'normal' | 'skip' | 'fixme' | 'todo';

/**
 * A registered test or hook body. `TestAPI` types what each receives; at run
 * time it gets the object its attempt or suite hook binds (`bindFixtures`).
 */
export type TestBody = TestHookFn<object>;

/**
 * One fixture a `test.extend()` call defined: its name, its setup/teardown
 * function, and how long one instance lives. A worker keeps one instance per
 * `identity` and the instances of the worker fixtures it names. The fixtures it
 * depends on are the ones its function names (`fixtureNames`). One named
 * like a built-in fixture, or like an earlier fixture of its chain, extends
 * it: inside its function its own name is the fixture it extends.
 */
export interface FixtureDefinition {
  readonly name: string;
  readonly fn: FixtureFn<object, unknown>;
  /** The fixtures `fn` names in its first parameter: what it depends on. */
  readonly names: readonly string[];
  /**
   * The scope it declares. A plain function declares none: it has the scope
   * of the fixture it extends, and is a test fixture when it extends none.
   */
  readonly scope: FixtureScope | undefined;
  /**
   * Whether it declares itself set up for every test (or once per worker)
   * whether or not anything names it. One that does not say has the `auto`
   * of the fixture it extends, and is set up on demand when it extends none.
   */
  readonly auto: boolean | undefined;
  /**
   * Which `test.extend()` call of its chain defined it, counted from 0. A
   * fixture sees the fixtures of its own call and of the ones before it.
   */
  readonly layer: number;
  /** Where its `test.extend()` call is. */
  readonly source?: SourceLocation | undefined;
  /** What every evaluation of its module calls it (`fixture-identity.ts`); a worker keys instances by identity and the instances of the worker fixtures it names. */
  readonly identity?: string | undefined;
}

export interface RegisteredTest {
  readonly kind: 'test' | 'setup';
  readonly title: string;
  readonly titlePath: readonly string[];
  readonly declarationIndex: number;
  readonly options: TestOptions;
  readonly sessions: readonly string[];
  /** Masked tags in declaration order, outermost first, each once. */
  readonly tags: readonly string[];
  readonly matchesOriginalTag?: (tag: string) => boolean;
  /** The body, called with the fixtures it names; its `test` typed what those are. */
  readonly fn: TestBody;
  /** The fixtures `fn` names in its first parameter: the ones its attempt sets up for it. */
  readonly names: readonly string[];
  /** The `test.extend()` chain the test was registered through, outermost definition first. */
  readonly fixtures: readonly FixtureDefinition[];
  readonly group: GroupNode | undefined;
  readonly mode: TestMode;
  readonly source: SourceLocation | undefined;
}

interface HookBase {
  readonly group: GroupNode | undefined;
  readonly declarationIndex: number;
  readonly fn: TestBody;
  /** The fixtures `fn` names in its first parameter. */
  readonly names: readonly string[];
  /** The `test.extend()` chain the hook was registered through. */
  readonly fixtures: readonly FixtureDefinition[];
  /** Where the hook was registered. */
  readonly source?: SourceLocation | undefined;
}

/**
 * A per-test hook: runs with the attempt's fixtures. At run time the hook
 * receives the test's fixture object, which the test's own chain shapes.
 */
export interface TestHook extends HookBase {
  readonly kind: 'beforeEach' | 'afterEach';
}

/**
 * A suite hook: runs once per scope instance with worker fixtures only, the
 * built-in ones and the worker fixtures of the chain it was registered through.
 */
export interface SuiteHook extends HookBase {
  readonly kind: 'beforeAll' | 'afterAll';
}

export type RegisteredHook = TestHook | SuiteHook;
type HookDeclaration = Pick<RegisteredHook, 'kind' | 'fn' | 'fixtures'>;

export interface ModuleRegistration {
  readonly tests: readonly RegisteredTest[];
  readonly hooks: readonly RegisteredHook[];
  /** The file scope's `parallel`, set by a top-level `describe.configure()`. */
  readonly parallel?: boolean | undefined;
}

const SESSION_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

export type CollectionSecrets = Pick<SecretLedger, 'redact' | 'containsSecret'>;

class Collector {
  readonly tests: RegisteredTest[] = [];
  readonly hooks: RegisteredHook[] = [];
  private currentGroup: GroupNode | undefined = undefined;
  private declarationCounter = 0;
  private closed = false;
  private fileParallel: boolean | undefined = undefined;
  private readonly groups: GroupNode[] = [];
  private readonly moduleFile: string | undefined;
  readonly sourceMaps = new Map<string, SourceMap | undefined>();
  private readonly tagLabel = (tag: string): string => redactTag(tag, this.secrets);

  constructor(
    moduleFile: string | undefined,
    private readonly secrets: CollectionSecrets,
    readonly activeConfig?: ActiveConfigContext,
  ) {
    this.moduleFile = moduleFile === undefined ? undefined : realPath(moduleFile);
  }

  close(): ModuleRegistration {
    this.closed = true;
    checkParallelNesting(this.groups, this.fileParallel);
    return { tests: this.tests, hooks: this.hooks, parallel: this.fileParallel };
  }

  private title(raw: string): string {
    const rawError = validateTitle(raw);
    if (rawError !== null) throw new CollectionError(rawError);
    const title = this.secrets.redact(raw).normalize('NFC');
    const error = title === raw.normalize('NFC') ? null : validateTitle(title);
    if (error !== null) throw new CollectionError(`${error} once secret values are redacted`);
    return title;
  }

  private assertOpen(api: string): void {
    if (this.closed) {
      throw new CollectionError(
        `${api} was called after module evaluation finished; registration must be synchronous`,
      );
    }
  }

  get inSerialGroup(): boolean {
    return insideSerial(this.currentGroup);
  }

  registerTest(
    kind: 'test' | 'setup',
    mode: TestMode,
    title: string,
    options: TestOptions,
    sessions: readonly string[],
    fn: TestBody,
    fixtures: readonly FixtureDefinition[],
    namedBy?: { readonly fn: FixtureUserFn; readonly position: number },
    frames?: CapturedFrames,
  ): TestCase {
    this.assertOpen(kind === 'setup' ? 'test.setup()' : 'test()');
    const normalizedTitle = this.title(title);
    if (typeof fn !== 'function') throw new CollectionError('test body must be a function');
    if (kind === 'setup') {
      if (this.currentGroup !== undefined) {
        throw new CollectionError('setup tests must be top-level; they cannot appear in describe');
      }
      if (sessions.length === 0) {
        throw new CollectionError('setup tests must declare at least one session');
      }
      if (Array.isArray(options.agent)) {
        throw new CollectionError(
          'a setup test runs once per target and pins at most one agent; agent must be a single name',
        );
      }
      for (const name of sessions) {
        if (!SESSION_NAME_PATTERN.test(name)) {
          throw new CollectionError(
            `invalid session name ${JSON.stringify(name)}: names are 1 through 128 ASCII letters, numbers, "_", "-", or "."`,
          );
        }
      }
      if (new Set(sessions).size !== sessions.length) {
        throw new CollectionError('duplicate session names in one setup declaration');
      }
    }
    validateTestOptions(options, this.currentGroup, kind, this.tagLabel);
    const titlePath = [...groupTitles(this.currentGroup), normalizedTitle];
    const source = captureSource(this.moduleFile, frames);
    const declared = declaredTags(this.currentGroup, options);
    const tags = declared.map(this.tagLabel);
    const registered: RegisteredTest = {
      kind,
      title: normalizedTitle,
      titlePath,
      declarationIndex: this.declarationCounter,
      options,
      sessions,
      tags: [...new Set(tags)],
      ...(tags.some((tag, index) => tag !== declared[index]) ? { matchesOriginalTag: (tag: string) => declared.includes(tag) } : {}),
      fn,
      names: fixtureNames(namedBy?.fn ?? fn, describeUser({ kind, titlePath }), source, namedBy?.position),
      fixtures,
      group: this.currentGroup,
      mode,
      source,
    };
    this.declarationCounter += 1;
    this.tests.push(registered);
    return Object.freeze({ [testCaseBrand]: true as const });
  }

  registerDescribe(title: string, given: DescribeOptions, body: () => unknown, api: string, mark: GroupMark | undefined): void {
    this.assertOpen(api);
    const normalizedTitle = this.title(title);
    if (typeof body !== 'function') throw new CollectionError('describe body must be a function');
    validateDescribeOptions(given, this.currentGroup, mark, this.tagLabel);
    checkParallel('describe options', given.parallel, given.serial === true);
    const options = mark === undefined ? given : { ...given, [mark]: true };
    const group: GroupNode = {
      title: normalizedTitle,
      options,
      parent: this.currentGroup,
      serial: options.serial === true,
      parallel: options.parallel,
    };
    this.groups.push(group);
    const previous = this.currentGroup;
    this.currentGroup = group;
    try {
      const result = body();
      if (isPromiseLike(result)) {
        throw new CollectionError(
          `describe body for ${JSON.stringify(group.title)} must finish synchronously`,
        );
      }
    } finally {
      this.currentGroup = previous;
    }
  }

  configure(options: DescribeConfigureOptions): void {
    this.assertOpen('describe.configure()');
    const scope = this.currentGroup;
    const parallel = configuredParallel(options, scope === undefined ? this.fileParallel : scope.parallel, scope?.serial === true);
    if (parallel === undefined) return;
    reportRegistrar(this.moduleFile);
    if (scope === undefined) this.fileParallel = parallel;
    else scope.parallel = parallel;
  }

  registerHook(hook: HookDeclaration): void {
    this.assertOpen(`${hook.kind}()`);
    if (typeof hook.fn !== 'function') {
      throw new CollectionError(`${hook.kind} hook must be a function`);
    }
    const source = captureSource(this.moduleFile);
    this.hooks.push({
      ...hook,
      names: fixtureNames(hook.fn, describeUser(hook), source),
      source,
      group: this.currentGroup,
      declarationIndex: this.declarationCounter,
    });
    this.declarationCounter += 1;
  }
}

export function groupChain(group: GroupNode | undefined): GroupNode[] {
  const chain: GroupNode[] = [];
  for (let node = group; node !== undefined; node = node.parent) {
    chain.unshift(node);
  }
  return chain;
}

export function groupTitles(group: GroupNode | undefined): string[] {
  return groupChain(group).map((node) => node.title);
}

export function redactTag(tag: string, secrets: CollectionSecrets): string {
  if (!secrets.containsSecret(tag)) return tag;
  const masked = secrets.redact(tag);
  const label = isTagName(tag) ? masked.replaceAll(',', '%2C') : masked;
  return secrets.containsSecret(label) ? '…' : label;
}

function declaredTags(group: GroupNode | undefined, options: TestOptions): string[] {
  const layers = [...groupChain(group).map((node) => node.options), options];
  return layers.flatMap((layer) => layer.tags ?? []);
}

export type Scope = GroupNode | undefined;

export function scopeChain(test: Pick<RegisteredTest, 'group'>): Scope[] {
  return [undefined, ...groupChain(test.group)];
}

export function hooksFor(registration: Pick<ModuleRegistration, 'hooks'>, test: Pick<RegisteredTest, 'group'>): RegisteredHook[] {
  return scopeChain(test).flatMap((scope) => registration.hooks.filter((hook) => hook.group === scope));
}

export function outermostSerialGroup(group: GroupNode | undefined): GroupNode | undefined {
  return groupChain(group).find((node) => node.serial);
}

const TEST_OPTION_KEYS: readonly string[] = Object.keys({
  timeout: true,
  retries: true,
  tags: true,
  skip: true,
  fail: true,
  only: true,
  platforms: true,
  targets: true,
  session: true,
  sessions: true,
  agentContext: true,
  agent: true,
  trace: true,
  video: true,
  failOnAppError: true,
} satisfies Record<keyof TestOptions, true>);

const SETUP_OPTION_KEYS: readonly string[] = Object.keys({
  timeout: true,
  retries: true,
  tags: true,
  platforms: true,
  targets: true,
  agentContext: true,
  agent: true,
  trace: true,
  video: true,
  failOnAppError: true,
} satisfies Record<Exclude<keyof SetupOptions, 'sessions'>, true>);

const DESCRIBE_OPTION_KEYS: readonly string[] = Object.keys({
  timeout: true,
  retries: true,
  tags: true,
  skip: true,
  fail: true,
  platforms: true,
  targets: true,
  session: true,
  sessions: true,
  agentContext: true,
  agent: true,
  trace: true,
  video: true,
  failOnAppError: true,
  serial: true,
  parallel: true,
  only: true,
} satisfies Record<keyof DescribeOptions, true>);

type GroupMark = 'fail' | 'only';

function validateCommonOptions(options: TestOptions | DescribeOptions, label: string, keys: readonly string[], redact: (text: string) => string): void {
  if (Object.hasOwn(options, 'requires')) {
    throw new CollectionError(`${label}: requires was removed; scope the test to targets with platforms, e.g. platforms: ['web']`);
  }
  const unknown = unknownKeyMessage(label, options, keys);
  if (unknown !== undefined) throw new CollectionError(unknown);
  if (options.only !== undefined && typeof options.only !== 'boolean') {
    throw new CollectionError(`${label}: only must be true or false, got ${describeValue(options.only)}`);
  }
  if (options.failOnAppError !== undefined && typeof options.failOnAppError !== 'boolean') {
    throw new CollectionError(`${label}: failOnAppError must be true or false, got ${describeValue(options.failOnAppError)}`);
  }
  if (options.timeout !== undefined) {
    if (!Number.isSafeInteger(options.timeout) || options.timeout <= 0) {
      throw new CollectionError(`${label}: timeout must be a positive safe integer`);
    }
    if (options.timeout > MAX_TIMER_MS) {
      throw new CollectionError(`${label}: timeout must be at most ${MAX_TIMER_MS} milliseconds, got ${options.timeout}`);
    }
  }
  if (options.retries !== undefined) {
    if (!Number.isInteger(options.retries) || options.retries < 0 || options.retries > 10) {
      throw new CollectionError(`${label}: retries must be an integer from 0 through 10`);
    }
  }
  if (options.agent !== undefined) validateAgentOption(options.agent, label);
  if (options.tags !== undefined) validateTagsOption(options.tags, label, redact);
  if (options.targets !== undefined) validateTargetsOption(options.targets, label);
  if ('sessions' in options && options.sessions !== undefined) validateSessionsOption(options.sessions, label);
  for (const kind of ['trace', 'video'] as const) {
    const mode = options[kind];
    if (mode !== undefined && !isRecordingMode(mode)) {
      const legacy = kind === 'trace' ? legacyTraceSpelling(mode) : undefined;
      throw new CollectionError(
        legacy === undefined
          ? `${label}: ${kind} must be one of ${RECORDING_MODES.join(', ')}, got ${describeValue(mode)}`
          : `${label}: trace ${legacy.was} is the old spelling of trace: '${legacy.mode}'; the modes are ${RECORDING_MODES.join(', ')}`,
      );
    }
  }
}

function validateTagsOption(tags: unknown, label: string, redact: (text: string) => string): void {
  if (!Array.isArray(tags)) {
    throw new CollectionError(
      `${label}: tags must be a list of tag names, e.g. tags: ['smoke'], got ${redact(describeValue(tags))}`,
    );
  }
  const seen = new Set<string>();
  for (const tag of tags) {
    if (!isTagName(tag)) {
      throw new CollectionError(
        `${label}: every tag must be a non-blank string with no comma and no leading or trailing whitespace, got ${redact(describeValue(tag))}`,
      );
    }
    if (seen.has(tag)) throw new CollectionError(`${label}: tags lists ${JSON.stringify(redact(tag))} twice`);
    seen.add(tag);
  }
}

function validateTargetsOption(targets: unknown, label: string): void {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new CollectionError(
      `${label}: targets must be a non-empty list of target names, e.g. targets: ['chromium'], got ${describeValue(targets)}`,
    );
  }
  for (const name of targets) {
    if (typeof name !== 'string' || name === '') {
      throw new CollectionError(`${label}: every entry of targets must be the name of a configured target, got ${describeValue(name)}`);
    }
  }
  if (new Set(targets).size !== targets.length) {
    throw new CollectionError(`${label}: targets lists each name once`);
  }
}

function validateSessionsOption(sessions: unknown, label: string): void {
  if (!Array.isArray(sessions)) {
    throw new CollectionError(`${label}: sessions must be a list of session names, e.g. sessions: ['reviewer'], got ${describeValue(sessions)}`);
  }
  for (const name of sessions) {
    if (typeof name !== 'string' || !SESSION_NAME_PATTERN.test(name)) {
      throw new CollectionError(`${label}: every entry of sessions must be the name of a session a setup test saves (1 through 128 ASCII letters, numbers, "_", "-", or "."), got ${describeValue(name)}`);
    }
  }
  if (new Set(sessions).size !== sessions.length) {
    throw new CollectionError(`${label}: sessions lists each name once`);
  }
}

function isTagName(tag: unknown): tag is string {
  return typeof tag === 'string' && tag !== '' && tag.trim() === tag && !tag.includes(',');
}

function validateAgentOption(agent: unknown, label: string): void {
  if (typeof agent === 'string') {
    if (agent === '') throw new CollectionError(`${label}: agent must be the name of a configured agent`);
    return;
  }
  if (!Array.isArray(agent) || agent.length === 0) {
    throw new CollectionError(
      `${label}: agent must be the name of a configured agent, or a non-empty list of names`,
    );
  }
  for (const name of agent) {
    if (typeof name !== 'string' || name === '') {
      throw new CollectionError(`${label}: every entry of agent must be the name of a configured agent`);
    }
  }
  if (new Set(agent).size !== agent.length) {
    throw new CollectionError(`${label}: agent lists each name once`);
  }
}

function insideSerial(group: GroupNode | undefined): boolean {
  return outermostSerialGroup(group) !== undefined;
}

function validateTestOptions(options: TestOptions, group: GroupNode | undefined, kind: 'test' | 'setup', redact: (text: string) => string): void {
  if (kind === 'setup') validateCommonOptions(options, 'setup options', SETUP_OPTION_KEYS, redact);
  else validateCommonOptions(options, 'test options', TEST_OPTION_KEYS, redact);
  validateFailOption(options.fail, 'test options');
  if (insideSerial(group)) {
    const forbidden: (keyof TestOptions)[] = ['retries', 'trace', 'video', 'session', 'sessions', 'platforms', 'targets', 'skip', 'fail', 'only'];
    for (const key of forbidden) {
      if (options[key] !== undefined) {
        throw new CollectionError(
          `test option "${key}" cannot be overridden inside a serial group; it belongs to the unit`,
        );
      }
    }
  }
}

function validateFailOption(fail: unknown, label: string): void {
  if (fail !== undefined && typeof fail !== 'boolean' && typeof fail !== 'string') {
    throw new CollectionError(`${label}: fail must be true, false, or a reason string, got ${describeValue(fail)}`);
  }
}

function validateDescribeOptions(options: DescribeOptions, parent: GroupNode | undefined, mark: GroupMark | undefined, redact: (text: string) => string): void {
  validateCommonOptions(options, 'describe options', DESCRIBE_OPTION_KEYS, redact);
  validateFailOption(options.fail, 'describe options');
  if (options.serial === true && insideSerial(parent)) {
    throw new CollectionError('nested serial groups are collection errors');
  }
  if ((mark === 'only' || options.only !== undefined) && insideSerial(parent)) {
    throw new CollectionError('describe option "only" cannot be set inside a serial group, which runs as one unit; focus the serial group instead');
  }
  if ((mark === 'fail' || options.fail !== undefined) && (options.serial === true || insideSerial(parent))) {
    throw new CollectionError('describe option "fail" cannot be set on or inside a serial group, which runs as one unit');
  }
  if (options.serial === true && groupChain(parent).some((group) => expectedFailureOption(group.options.fail) !== undefined)) {
    throw new CollectionError('a serial group cannot sit inside a group marked fail; its members cannot be expected to fail');
  }
  for (const key of ['skip', 'platforms', 'session'] as const) {
    if (options[key] !== undefined && insideSerial(parent)) {
      throw new CollectionError(`describe option "${key}" cannot be set inside a serial group, which runs as one unit; set it on the serial group or a group around it`);
    }
  }
  if (options.targets !== undefined && insideSerial(parent)) {
    throw new CollectionError('describe option "targets" cannot be set inside a serial group, which runs as one unit; set it on the serial group or a group around it');
  }
  if (options.sessions !== undefined && insideSerial(parent)) {
    throw new CollectionError('describe option "sessions" cannot be set inside a serial group, which runs as one unit; set it on the serial group or a group around it');
  }
  for (const kind of ['trace', 'video'] as const) {
    if (options[kind] !== undefined && insideSerial(parent)) {
      throw new CollectionError(`describe option "${kind}" cannot be set inside a serial group; set it on the serial group or a group around it`);
    }
  }
}

const collectorSlot = realmSlot<Collector>('e2e.activeCollector.v1');

export async function collectModule(
  load: () => Promise<unknown>,
  moduleFile?: string,
  secrets: CollectionSecrets = new SecretLedger(),
  activeConfig?: ActiveConfigContext,
  signal: AbortSignal = NEVER_ABORTS,
): Promise<ModuleRegistration> {
  if (collectorSlot.get(globalThis) !== undefined) {
    throw new CollectionError('collection is already in progress');
  }
  const collector = new Collector(moduleFile, secrets, activeConfig);
  collectorSlot.set(globalThis, collector);
  try {
    await withAbort(load, signal, cancelledError);
  } finally {
    collector.sourceMaps.clear();
    collectorSlot.delete(globalThis);
  }
  return collector.close();
}

function collectionError(message: string): CollectionError {
  return new CollectionError(message);
}

function currentCollector(): Collector | undefined {
  const abandoned = abandonedLoadSlot.get(globalThis);
  return abandoned !== undefined && calledFrom(abandoned) ? undefined : collectorSlot.get(globalThis);
}

function requireCollector(api: string): Collector {
  const collector = currentCollector();
  if (collector === undefined) {
    throw new CollectionError(
      `${api} can only be called while a test module is being collected by the e2e runner; call it at the top level of a test file (not inside a test body or async callback) and run it with \`e2e run\``,
    );
  }
  return collector;
}

const PACKAGE_ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const RUNNER_ROOTS = ['src', 'dist'].map((dir) => `${path.join(PACKAGE_ROOT, dir)}${path.sep}`);
const NODE_MODULES_SEGMENT = /[\\/]node_modules[\\/]/;

const STACK_FRAME = /^at (?:async )?(?:[^(]*? \()?(.+?):(\d+)(?::(\d+))?\)?$/;

interface CapturedFrames {
  readonly frames: readonly SourceLocation[];
  readonly evaluatingFile: string | undefined;
  readonly hasLoader: boolean;
  registrarReported: boolean;
}

function filePath(location: string): string | undefined {
  if (!location.startsWith('file:')) return location;
  try {
    return fileURLToPath(location);
  } catch {
    return undefined;
  }
}

function resolveCallSite(
  site: util.CallSiteObject,
  file: string,
  sourceMaps: Map<string, SourceMap | undefined> | undefined,
): SourceLocation | undefined {
  const { lineNumber: line, columnNumber: column, scriptName } = site;
  if (!(line >= 1) || !(column >= 1)) return undefined;
  if (!process.sourceMapsEnabled) return { file, line, column };
  let map = sourceMaps?.get(scriptName);
  if (map === undefined && !sourceMaps?.has(scriptName)) {
    map = findSourceMap(scriptName);
    sourceMaps?.set(scriptName, map);
  }
  if (map === undefined) return { file, line, column };
  const entry = map.findEntry(line - 1, column - 1);
  if (!('originalSource' in entry) || typeof entry.originalSource !== 'string') return { file, line, column };
  const mappedFile = filePath(entry.originalSource);
  if (mappedFile !== file || !(entry.originalLine >= 0) || !(entry.originalColumn >= 0)) return undefined;
  return { file, line: entry.originalLine + 1, column: entry.originalColumn + 1 };
}

function stackLocations(): SourceLocation[] {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = Infinity;
  let stack: string;
  try {
    stack = new Error().stack ?? '';
  } finally {
    Error.stackTraceLimit = limit;
  }
  return stack.split('\n').slice(1).flatMap((line) => {
    const text = line.trim();
    const match = STACK_FRAME.exec(text);
    if (match === null) return [];
    const file = match[1]!.startsWith('file:') ? fileURLToPath(match[1]!) : match[1]!;
    if (!path.isAbsolute(file)) return [];
    return [{ file, line: Number(match[2]), column: Number(match[3] ?? 1) }];
  });
}

function captureFrames(): CapturedFrames {
  if (onBun) return { frames: userFrames(), evaluatingFile: undefined, hasLoader: false, registrarReported: false };
  const sourceMaps = collectorSlot.get(globalThis)?.sourceMaps;
  let evaluatingFile: string | undefined;
  let hasLoader = false;
  let frames: SourceLocation[] | undefined = [];
  for (const site of util.getCallSites(DIRECT_FRAMES, { sourceMap: false })) {
    const { scriptName } = site;
    if (scriptName.startsWith(MODULE_LOADER)) {
      hasLoader = true;
      break;
    }
    if (!scriptName.startsWith('file:') && !path.isAbsolute(scriptName)) continue;
    const file = filePath(scriptName);
    if (file === undefined) {
      frames = undefined;
      continue;
    }
    evaluatingFile = file;
    if (frames === undefined || RUNNER_ROOTS.some((root) => file.startsWith(root))) continue;
    const location = resolveCallSite(site, file, sourceMaps);
    if (location === undefined) frames = undefined;
    else frames.push(location);
  }
  return { frames: hasLoader && frames !== undefined ? frames : userFrames(), evaluatingFile, hasLoader, registrarReported: false };
}

function captureSource(moduleFile: string | undefined, captured: CapturedFrames = captureFrames()): SourceLocation | undefined {
  if (!captured.registrarReported) {
    captured.registrarReported = true;
    reportRegistrar(moduleFile, captured);
  }
  let inModule: SourceLocation | undefined;
  let outsideModule: SourceLocation | undefined;
  for (const location of captured.frames) {
    const { file } = location;
    const own = moduleFile !== undefined && (file === moduleFile || realPath(file) === moduleFile);
    if (own) inModule ??= location;
    else if (!NODE_MODULES_SEGMENT.test(file)) outsideModule ??= location;
  }
  if (inModule === undefined && captured.hasLoader && moduleFile !== undefined) {
    inModule = userFrames().find(({ file }) => file === moduleFile || realPath(file) === moduleFile);
  }
  return inModule ?? outsideModule;
}

function userFrames(): SourceLocation[] {
  return stackLocations().filter(({ file }) => !RUNNER_ROOTS.some((root) => file.startsWith(root)) && !file.startsWith('node:'));
}

function rowFrames(opened: CapturedFrames): CapturedFrames {
  const current = captureFrames();
  const [opening, ...openingCallers] = opened.frames;
  const [call, ...callers] = current.frames;
  if (opening === undefined || call === undefined || opening.file !== call.file) return current;
  const sameCallers = callers.length === openingCallers.length && callers.every(({ file, line, column }, index) => {
    const other = openingCallers[index]!;
    return file === other.file && line === other.line && column === other.column;
  });
  return sameCallers ? { ...current, frames: [opening, ...callers] } : current;
}

function reportRegistrar(moduleFile: string | undefined, captured?: CapturedFrames): void {
  const report = registrarModuleSlot.get(globalThis);
  if (moduleFile === undefined || report === undefined) return;
  const fallback = captured === undefined ? evaluatingModule : evaluatingModuleFromStack;
  const file = captured?.hasLoader ? captured.evaluatingFile : fallback();
  if (file === undefined || file === moduleFile || realPath(file) === moduleFile) return;
  if (!NODE_MODULES_SEGMENT.test(file) && !RUNNER_ROOTS.some((root) => file.startsWith(root))) report(file);
}

function normalizeArgs<Fn extends TestBody | EachFn<unknown[]>>(
  optionsOrFn: TestOptions | Fn,
  maybeFn: Fn | undefined,
): { options: TestOptions; fn: Fn } {
  if (typeof optionsOrFn === 'function') {
    return { options: {}, fn: optionsOrFn };
  }
  if (maybeFn === undefined) throw new CollectionError('test body function is required');
  return { options: optionsOrFn, fn: maybeFn };
}

function validateFixtureDefinitions(
  definitions: unknown,
  chain: readonly FixtureDefinition[],
): FixtureDefinition[] {
  if (Array.isArray(definitions) || !isPlainObject(definitions)) {
    throw new CollectionError(
      'test.extend() takes a plain object of fixture definitions, one function per fixture name',
    );
  }
  const added: FixtureDefinition[] = [];
  const layer = (chain.at(-1)?.layer ?? -1) + 1;
  const source = captureSource(undefined);
  const identify = fixtureIdentities(currentCollector(), source);
  for (const [name, fn] of Object.entries(definitions)) {
    if (name === '') throw new CollectionError('test.extend(): a fixture name must not be empty');
    const definition = fixtureDefinition(name, fn);
    const names = fixtureNames(definition.fn, describeFixture(name, definition.scope), source);
    added.push({ name, ...definition, names, layer, source, identity: identify(name) });
  }
  checkDeclaredFixtures([...chain, ...added], added);
  return added;
}

function fixtureDefinition(name: string, entry: unknown): Pick<FixtureDefinition, 'fn' | 'scope' | 'auto'> {
  const shape = `test.extend(): fixture "${name}" must be a function ({ ...fixtures }, use) => Promise<void>, or [fn, { scope: 'test' | 'worker', auto: boolean }]`;
  if (typeof entry === 'function') return { fn: entry as FixtureFn<object, unknown>, scope: undefined, auto: undefined };
  if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'function') throw new CollectionError(shape);
  const options: unknown = entry[1];
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new CollectionError(shape);
  const unknown = unknownKeyMessage(`test.extend(): fixture "${name}" options`, options, ['scope', 'auto']);
  if (unknown !== undefined) throw new CollectionError(unknown);
  const { scope, auto } = options as { scope?: unknown; auto?: unknown };
  if (scope !== undefined && scope !== 'test' && scope !== 'worker') {
    throw new CollectionError(`test.extend(): fixture "${name}" scope must be 'test' or 'worker', got ${describeValue(scope)}`);
  }
  if (auto !== undefined && typeof auto !== 'boolean') {
    throw new CollectionError(`test.extend(): fixture "${name}" auto must be true or false, got ${describeValue(auto)}`);
  }
  return { fn: entry[0] as FixtureFn<object, unknown>, scope, auto };
}

function registrationMode(skip: boolean | 'fixme' | 'todo' | undefined, given: TestOptions): { mode: TestMode; options: TestOptions } {
  if (typeof skip === 'string') {
    return { mode: skip, options: { ...given, skip: skip === 'fixme' ? fixmeReason() : 'todo' } };
  }
  if (skip === true) {
    const reason = typeof given.skip === 'string' && given.skip !== '' ? given.skip : true;
    return { mode: 'skip', options: { ...given, skip: reason } };
  }
  return { mode: given.skip ? 'skip' : 'normal', options: given };
}

function createTestAPI(
  chain: readonly FixtureDefinition[],
  checkConfig?: (collector: Collector) => void,
): TestAPI {
  const activeCollector = (api: string): Collector => {
    const collector = requireCollector(api);
    checkConfig?.(collector);
    return collector;
  };
  const registerOne = (
    api: string,
    skip: boolean | 'fixme' | 'todo' | undefined,
    title: string,
    given: TestOptions,
    fn: TestBody,
    namedBy?: { readonly fn: FixtureUserFn; readonly position: number },
    frames?: CapturedFrames,
  ): TestCase => {
    const collector = activeCollector(api);
    if (skip !== undefined && collector.inSerialGroup) {
      throw new CollectionError(
        `${api} cannot be used inside a serial group, which skips as one unit; ` +
          'set skip on the serial describe instead',
      );
    }
    const { mode, options } = registrationMode(skip, given);
    return collector.registerTest('test', mode, title, options, [], fn, chain, namedBy, frames);
  };
  const registrar = (api: string, skip?: boolean | 'fixme'): TestRegistrar<object> => (
    title: string,
    optionsOrFn: TestOptions | TestBody,
    maybeFn?: TestBody,
  ): TestCase => {
    activeCollector(api);
    const { options, fn } = normalizeArgs(optionsOrFn, maybeFn);
    return registerOne(api, skip, title, options, fn);
  };
  const testFunction = registrar('test()');

  const eachRegistrar = (api: string, rows: readonly unknown[], spread: boolean): EachRegistrar<unknown[]> => {
    const spreadRows = spread && Array.from(rows).every((row) => Array.isArray(row));
    const opened = captureFrames();
    return (
      title: string,
      optionsOrFn: TestOptions | EachFn<unknown[]>,
      maybeFn?: EachFn<unknown[]>,
    ): readonly TestCase[] => {
      activeCollector(api);
      const { options, fn: body } = normalizeArgs(optionsOrFn, maybeFn);
      if (typeof body !== 'function') throw new CollectionError('test body must be a function');
      const frames = rowFrames(opened);
      return Array.from(rows, (row, index) => {
        const args: unknown[] = spreadRows ? [...(row as unknown[])] : [row];
        const rowTitle = typeof title === 'string' ? formatEachTitle(title, row, index) : title;
        return registerOne(api, undefined, rowTitle, options, (fixtures) => body(...args, fixtures), {
          fn: body,
          position: args.length,
        }, frames);
      });
    };
  };

  const groupRegistrar = (api: string, mark: GroupMark | undefined): DescribeRegistrar => <Result>(
    title: string,
    optionsOrBody: DescribeOptions | (() => Result),
    maybeBody?: () => Result,
  ): void => {
    const given = typeof optionsOrBody === 'function' ? {} : optionsOrBody;
    const body = typeof optionsOrBody === 'function' ? optionsOrBody : maybeBody;
    if (body === undefined) throw new CollectionError('describe body function is required');
    const collector = activeCollector(api);
    const marks = mark !== undefined && typeof given === 'object' && given !== null ? mark : undefined;
    if (marks === 'fail' && given.fail !== undefined) {
      throw new CollectionError(`${api} takes no fail option; give a reason with describe(title, { fail: 'reason' }, fn)`);
    }
    if (marks === 'only' && given.only !== undefined) {
      throw new CollectionError(`${api} takes no only option; it focuses the group already`);
    }
    collector.registerDescribe(title, given, body, api, marks);
  };
  const describe: DescribeAPI = Object.assign(groupRegistrar('describe()', undefined), {
    fail: groupRegistrar('describe.fail()', 'fail'),
    only: groupRegistrar('describe.only()', 'only'),
    configure: (options: DescribeConfigureOptions): void => activeCollector('describe.configure()').configure(options),
  });

  const api: TestAPI = Object.assign(testFunction, {
    skip(...args: [first?: string | boolean, second?: TestBody | string]): TestCase | undefined {
      const call = parseModifierCall(args);
      if (call.kind === 'register') {
        return registrar('test.skip()', true)(call.title, call.fn as TestBody);
      }
      skipRunningTest('test.skip', call.condition, call.reason);
      return undefined;
    },
    todo(title: string, ...args: unknown[]): TestCase {
      if (args.length > 0) {
        throw new CollectionError('test.todo() takes a title only; register a test with a body through test.skip(title, fn) or test.fixme(title, fn)');
      }
      return registerOne('test.todo()', 'todo', title, {}, () => {});
    },
    fixme(...args: [first?: string | boolean, second?: TestBody | string]): TestCase | undefined {
      const call = parseModifierCall(args);
      if (call.kind === 'register') {
        return registrar('test.fixme()', 'fixme')(call.title, call.fn as TestBody);
      }
      skipRunningTest('test.fixme', call.condition, fixmeReason(call.reason));
      return undefined;
    },
    fail(...args: [first?: string | boolean, second?: TestBody | string]): TestCase | undefined {
      const call = parseModifierCall(args);
      if (call.kind === 'register') {
        return activeCollector('test.fail()').registerTest('test', 'normal', call.title, { fail: true }, [], call.fn as TestBody, chain);
      }
      markRunningTestExpectedToFail(call.condition, call.reason);
      return undefined;
    },
    setTimeout(timeout: number): void {
      setRunningTestTimeout(timeout);
    },
    slow(...args: [first?: string | boolean, second?: TestBody | string]): void {
      const call = parseModifierCall(args);
      if (call.kind === 'register') {
        throw new CollectionError(
          'test.slow() takes no test: call test.slow() inside the test body to triple its timeout, or pass { timeout } as the test option',
        );
      }
      slowRunningTest(call.condition);
    },
    step: runTestStep,
    skipIf(condition: unknown): TestRegistrar<object> {
      return registrar('test.skipIf()', readCondition('test.skipIf()', condition, collectionError));
    },
    runIf(condition: unknown): TestRegistrar<object> {
      return registrar('test.runIf()', !readCondition('test.runIf()', condition, collectionError));
    },
    each(rows: unknown): EachRegistrar<unknown[]> {
      return eachRegistrar('test.each()', readRows('test.each()', rows), true);
    },
    for(rows: unknown): EachRegistrar<unknown[]> {
      return eachRegistrar('test.for()', readRows('test.for()', rows), false);
    },
    only(title: string, fn: TestBody): TestCase {
      return activeCollector('test.only()').registerTest('test', 'normal', title, { only: true }, [], fn, chain);
    },
    setup(title: string, options: SetupOptions, fn: TestBody): TestCase {
      if (options === undefined || !Array.isArray(options.sessions)) {
        throw new CollectionError('test.setup() requires a static sessions list');
      }
      const { sessions, ...rest } = options;
      return activeCollector('test.setup()').registerTest('setup', 'normal', title, rest, sessions, fn, chain);
    },
    describe,
    beforeEach(fn: TestBody): void {
      activeCollector('beforeEach()').registerHook({ kind: 'beforeEach', fn, fixtures: chain });
    },
    afterEach(fn: TestBody): void {
      activeCollector('afterEach()').registerHook({ kind: 'afterEach', fn, fixtures: chain });
    },
    beforeAll(fn: TestBody): void {
      activeCollector('beforeAll()').registerHook({ kind: 'beforeAll', fn, fixtures: chain });
    },
    afterAll(fn: TestBody): void {
      activeCollector('afterAll()').registerHook({ kind: 'afterAll', fn, fixtures: chain });
    },
    extend(definitions?: unknown): TestAPI {
      if (definitions === undefined) return api;
      return createTestAPI([...chain, ...validateFixtureDefinitions(definitions, chain)], checkConfig);
    },
  }) as TestAPI;
  return api;
}

export const test: TestAPI = createTestAPI([]);

/**
 * Returns a `test` API tied to `config`, typed with each target's `context`,
 * `screen`, `app`, and configured `services`. Write the config with
 * `defineConfig` or `as const satisfies E2EConfig` so its target types are
 * inferred; engine-specific members live on `context` and narrow via
 * `context.platform`, `platform`, or the test's `platforms` option. Chain
 * `.extend(...)` on the result to add custom fixtures.
 */
export function createTest<
  const Config extends { readonly targets: readonly { readonly engine: Engine }[] } & InferredConfig<Config>,
>(
  config: Config,
): TestAPI<
  ConfigBase<TestFixtures, Config> & ConfigFixtures<Config, 'test'>,
  ConfigBase<WorkerFixtures, Config> & ConfigFixtures<Config, 'worker'>
> {
  const checkConfig = (collector: Collector): void => {
    const active = collector.activeConfig;
    if (active?.configPath === undefined) return;
    const passedPath = configSourceOf(config);
    if (passedPath !== undefined && realPath(passedPath) === realPath(active.configPath)) return;
    const loaded = displayPath(active.projectRoot, active.configPath);
    throw new CollectionError(
      `a fixture created with createTest(config) does not match ${loaded}; run with the config file it imports, import it with a plain path, and restart a process that already hit this error (or keep variants in one config)`,
    );
  };
  return createTestAPI([], checkConfig).extend<{}, {}, Config>();
}

/**
 * `test.describe` and the hooks as top-level imports. The per-test hooks
 * carry the core fixtures; a hook that needs a `test.extend()` fixture
 * registers through that `test`, or an engine's re-export of these.
 */
// oxlint-disable-next-line typescript/unbound-method -- the hooks close over their fixture chain and never read `this`
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
