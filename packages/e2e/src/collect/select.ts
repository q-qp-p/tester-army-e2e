import { staticSecretLedger } from '@e2e-dev/core/lib/run/secrecy';
import { ConfigurationError, CollectionError, recordedText, truncateUtf8 } from '@e2e-dev/core/lib/internal/errors';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import { testPattern } from '@e2e-dev/core/lib/internal/regexp';
import { expectedFailureOption } from '../internal/expected-failure.ts';
import { didYouMean } from '@e2e-dev/core/lib/internal/suggest';
import type { ResolvedConfig, ResolvedTarget } from '../config/project.ts';
import { attemptKeep, attemptVideo, pairRecording, type AttemptRecordings } from '../run/recording-modes.ts';
import type { RecordingMode } from '../types/project.ts';
import type { TestOptions } from '../types/test.ts';
import type { Collection, CollectedTest, UncollectedFile } from './collect.ts';
import { configuredNames } from './configured-names.ts';
import { assertFixtureUse } from './fixture-use.ts';
import { describeNoTests, FILTERED_REASON, nameFiles } from './no-tests.ts';
import { groupChain, type ModuleRegistration } from './registry.ts';
import { isOffTarget, type SkipInfo } from '../run/records.ts';

export interface ResolvedTestOptions {
  readonly timeout: number;
  readonly retries: number;
  readonly platforms: readonly string[] | undefined;
  readonly targets: readonly string[] | undefined;
  readonly session: string | undefined;
  readonly sessions: readonly string[];
  readonly agentContext: string | undefined;
  readonly agents: readonly string[];
  readonly skipReason: string | undefined;
  readonly expectedFailure: string | undefined;
  readonly serial: boolean;
  readonly trace: RecordingMode | undefined;
  readonly video: RecordingMode | undefined;
  readonly failOnAppError: boolean | undefined;
}

export interface TestTargetPair {
  readonly test: CollectedTest;
  readonly target: ResolvedTarget;
  readonly agent: string;
  readonly repeat: number;
  readonly options: ResolvedTestOptions;
  readonly disposition: 'run' | 'skip' | 'filtered';
  readonly skip: SkipInfo | undefined;
}

export interface TargetSelection {
  readonly target: ResolvedTarget;
  readonly pairs: readonly TestTargetPair[];
}

export interface Selection {
  readonly pairs: readonly TestTargetPair[];
  readonly perTarget: readonly TargetSelection[];
}

export interface TestExclusion {
  readonly filter: string;
  readonly reason: string;
}

/** How several `--tag` values combine: a test carries any of them, or every one. */
export type TagMode = 'any' | 'all';

/** One shard of a run split `total` ways, `index` counted from 1 (`--shard 2/3`). */
export interface Shard {
  readonly index: number;
  readonly total: number;
}

export interface SelectionFilters {
  readonly tags?: readonly string[];
  readonly tagMode?: TagMode;
  readonly excludeTags?: readonly string[];
  readonly grep?: readonly RegExp[];
  readonly grepInvert?: readonly RegExp[];
  readonly lastFailed?: ReadonlySet<string>;
  readonly shard?: Shard;
  readonly excluded?: ReadonlyMap<string, TestExclusion>;
  readonly targetIds?: readonly string[];
}

export function resolveOptions(test: CollectedTest, config: ResolvedConfig): ResolvedTestOptions {
  const chain = groupChain(test.group);
  const layers = [...chain.map((group) => group.options), test.options];

  let timeout = config.timeout;
  let retries = config.retries;
  let platforms: readonly string[] | undefined;
  let session: string | undefined;
  let sessions: readonly string[] = [];
  let skipReason: string | undefined;
  let fail: TestOptions['fail'];
  let trace: TestOptions['trace'];
  let video: TestOptions['video'];
  let failOnAppError: TestOptions['failOnAppError'];
  const agentContextParts: string[] = [];

  for (const layer of layers) {
    if (layer.timeout !== undefined) timeout = layer.timeout;
    if (layer.retries !== undefined) retries = layer.retries;
    if (layer.trace !== undefined) trace = layer.trace;
    if (layer.video !== undefined) video = layer.video;
    if (layer.failOnAppError !== undefined) failOnAppError = layer.failOnAppError;
    if (layer.platforms !== undefined) platforms = layer.platforms;
    if (layer.session !== undefined) session = layer.session;
    if (layer.sessions !== undefined) sessions = layer.sessions;
    if (layer.agentContext !== undefined) agentContextParts.push(layer.agentContext);
    if (layer.skip) {
      skipReason = typeof layer.skip === 'string' ? layer.skip : 'skipped';
    }
    if (typeof layer.fail === 'string' && layer.fail.trim() !== '') fail = layer.fail;
    else if (expectedFailureOption(layer.fail) !== undefined && fail === undefined) fail = true;
  }

  const serialRoot = test.serialRoot;
  if (serialRoot !== undefined) {
    let serialRetries = config.retries;
    let serialTrace: TestOptions['trace'];
    let serialVideo: TestOptions['video'];
    for (const group of chain) {
      if (group.options.retries !== undefined) serialRetries = group.options.retries;
      if (group.options.trace !== undefined) serialTrace = group.options.trace;
      if (group.options.video !== undefined) serialVideo = group.options.video;
      if (group === serialRoot) break;
    }
    retries = serialRetries;
    trace = serialTrace;
    video = serialVideo;
  }

  const { pin, targets } = configuredNames(test, config);

  return {
    timeout,
    retries,
    platforms,
    targets,
    session,
    sessions,
    agents: effectiveAgents(test, pin, config.agentNames),
    agentContext: agentContextParts.length === 0 ? undefined : agentContextParts.join('\n'),
    skipReason: skipReason === undefined ? undefined : recordedText(skipReason, staticSecretLedger(config.allSecrets).redact, 8192),
    expectedFailure: expectedFailureOption(fail),
    serial: serialRoot !== undefined,
    trace,
    video,
    failOnAppError,
  };
}

export function consumedSessions(options: Pick<ResolvedTestOptions, 'session' | 'sessions'>): readonly string[] {
  return [...new Set([...(options.session === undefined ? [] : [options.session]), ...options.sessions])];
}

export function consumesSession(registration: Pick<ModuleRegistration, 'tests'>): boolean {
  return registration.tests.some((test) => {
    const layers = [...groupChain(test.group).map((group) => group.options), test.options];
    const session = layers.findLast((layer) => layer.session !== undefined)?.session;
    const sessions = layers.findLast((layer) => layer.sessions !== undefined)?.sessions ?? [];
    return session !== undefined || sessions.length > 0;
  });
}

export function pairRecordings(pair: Pick<TestTargetPair, 'options' | 'target'>, attemptIndex: number): AttemptRecordings {
  return {
    trace: attemptKeep(pairRecording(pair, 'trace').mode, attemptIndex),
    video: attemptVideo(pairRecording(pair, 'video'), attemptIndex),
  };
}

function effectiveAgents(
  test: CollectedTest,
  pin: readonly string[] | undefined,
  runAgents: readonly string[],
): readonly string[] {
  if (test.kind === 'setup') return [pin?.[0] ?? runAgents[0]!];
  if (pin === undefined) return runAgents;
  const narrowed = pin.filter((name) => runAgents.includes(name));
  return narrowed.length === 0 ? pin : narrowed;
}

function assertSerialAgentsAgree(
  tests: readonly CollectedTest[],
  optionsByTest: ReadonlyMap<string, ResolvedTestOptions>,
): void {
  const agentsByGroup = new Map<string, readonly string[]>();
  for (const test of tests) {
    if (test.serialId === undefined) continue;
    const agents = optionsByTest.get(test.id)!.agents;
    const groupAgents = agentsByGroup.get(test.serialId);
    if (groupAgents === undefined) {
      agentsByGroup.set(test.serialId, agents);
      continue;
    }
    if (groupAgents.length === agents.length && groupAgents.every((name, i) => name === agents[i])) continue;
    throw new CollectionError(
      `serial group "${test.serialRoot?.title ?? test.serialId}" in ${test.file} runs as agents [${groupAgents.join(', ')}] but its member "${test.title}" pins [${agents.join(', ')}]; pin the agent on the serial describe and name another per call with { agent }`,
    );
  }
}

function matchesTags(has: (tag: string) => boolean, tags: readonly string[] | undefined, tagMode: TagMode): boolean {
  if (tags === undefined || tags.length === 0) return true;
  return tagMode === 'all' ? tags.every(has) : tags.some(has);
}

function grepText(test: Pick<CollectedTest, 'titlePath'>): string {
  return test.titlePath.join(' ');
}

function titleKept(target: Pick<ResolvedTarget, 'grep' | 'grepInvert'>, test: CollectedTest): boolean {
  const text = grepText(test);
  const any = (patterns: readonly RegExp[]): boolean => patterns.some((pattern) => testPattern(pattern.source, pattern.flags, text));
  if (target.grep !== undefined && !any(target.grep)) return false;
  return target.grepInvert === undefined || !any(target.grepInvert);
}
function membership(
  target: ResolvedTarget,
  test: CollectedTest,
  targetsOfFile: ReadonlyMap<string, ReadonlySet<string>>,
): 'outside' | 'title' | 'in' {
  const fileTargets = targetsOfFile.get(test.file);
  if (fileTargets !== undefined && !fileTargets.has(target.name)) return 'outside';
  if (test.kind !== 'test' || fileTargets === undefined) return 'in';
  return titleKept(target, test) ? 'in' : 'title';
}
function fileTargetsMap(collection: Pick<Collection, 'files'>): ReadonlyMap<string, ReadonlySet<string>> {
  const map = new Map<string, ReadonlySet<string>>();
  for (const file of collection.files) {
    if (file.targets !== undefined) map.set(file.file, file.targets);
  }
  return map;
}
function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

function patternFilters(filters: SelectionFilters): { grep: readonly RegExp[] | undefined; grepInvert: readonly RegExp[] | undefined } {
  const present = (patterns: readonly RegExp[] | undefined): readonly RegExp[] | undefined =>
    patterns !== undefined && patterns.length > 0 ? patterns : undefined;
  return { grep: present(filters.grep), grepInvert: present(filters.grepInvert) };
}

export function selectTargets(
  targets: readonly ResolvedTarget[],
  targetIds: readonly string[] | undefined,
): readonly ResolvedTarget[] {
  if (targetIds === undefined || targetIds.length === 0) return targets;
  const names = targets.map((target) => target.name);
  const known = new Set(names);
  for (const id of targetIds) {
    if (!known.has(id)) {
      throw new ConfigurationError(
        'UNKNOWN_TARGET',
        `unknown target ID "${id}"; the config declares ${names.map((name) => `"${name}"`).join(', ')}${didYouMean(id, names)}`,
      );
    }
  }
  const selected = new Set(targetIds);
  return targets.filter((target) => selected.has(target.name));
}

export function select(
  collection: Collection,
  config: ResolvedConfig,
  filters: SelectionFilters = {},
  flags: { passWithNoTests?: boolean; noTestsHint?: string } = {},
): Selection {
  const tagMode = filters.tagMode ?? 'any';
  const targets = selectTargets(config.targets, filters.targetIds);

  const targetsOfFile = fileTargetsMap(collection);
  const optionsByTest = new Map<string, ResolvedTestOptions>();
  for (const test of collection.tests) {
    optionsByTest.set(test.id, resolveOptions(test, config));
  }
  const focused = focusedTests(
    collection.tests,
    (test) => test.selected && targets.some((target) => membership(target, test, targetsOfFile) === 'in'),
  );
  if (focused.size > 0 && config.ci) {
    throw new ConfigurationError(
      'ONLY_IN_CI',
      `.only is rejected in CI: ${[...focused].map((test) => test.id).join(', ')}`,
    );
  }

  const excludedFiles = new Map<string, string>();
  for (const { file, selected } of collection.files) {
    if (!selected) excludedFiles.set(file, collection.includedFiles?.has(file) === false ? FILTERED_REASON.selection : FILTERED_REASON.file);
  }

  assertSerialAgentsAgree(collection.tests, optionsByTest);
  const sessionProducers = collectSessionProducers(collection.tests);
  const pairFilters =
    filters.lastFailed === undefined
      ? filters
      : {
          ...filters,
          lastFailed: withSerialUnits(
            withSetupConsumers(filters.lastFailed, collection.tests, targets, optionsByTest, sessionProducers),
            collection.tests,
            targets,
            targetsOfFile,
            optionsByTest,
          ),
        };

  const pairs: TestTargetPair[] = [];
  for (const target of targets) {
    for (const test of collection.tests) {
      const member = membership(target, test, targetsOfFile);
      if (member === 'outside') continue;
      const options = optionsByTest.get(test.id)!;
      for (const agent of options.agents) {
        pairs.push(classifyPair(test, target, agent, options, member, focused, excludedFiles, pairFilters, tagMode));
      }
    }
  }

  const withClosure = applySerialClosure(pairs);
  const withShard = filters.shard === undefined ? withClosure : applyShard(withClosure, filters.shard);
  const withExclusions =
    filters.excluded === undefined ? withShard : applySerialClosure(applyExclusions(withShard, filters.excluded));
  const withSetups = applySessionSelection(withExclusions, sessionProducers, collection.uncollected);
  const withSessions = withSetups.filter((pair) => !isTargetGrepFiltered(pair));
  assertFixtureUse(withSessions, collection, config.projectRoot);

  const runnableOrdinary = withSessions.filter(
    (pair) => pair.disposition === 'run' && pair.test.kind === 'test',
  );
  if (runnableOrdinary.length === 0 && flags.passWithNoTests !== true) {
    const shardCount = (all: readonly TestTargetPair[]): number =>
      shardItems(all, (pair) => pair.disposition === 'run' || (pair.skip?.cause === 'filtered' && pair.skip.otherShard === true)).length;
    throw new ConfigurationError(
      'NO_TESTS',
      `${describeNoTests(collection, config, targets, filters, withSetups, shardCount)}; ${flags.noTestsHint ?? 'pass --pass-with-no-tests to allow this'}`,
    );
  }

  return {
    pairs: withSessions,
    perTarget: targets.map((target) => ({
      target,
      pairs: withSessions.filter((pair) => pair.target.name === target.name),
    })),
  };
}

export function configPairs(
  collection: Collection,
  config: ResolvedConfig,
  keyOf: (testId: string, targetId: string) => string,
): { readonly reported: ReadonlySet<string>; readonly runs: ReadonlySet<string> } {
  const targetsOfFile = fileTargetsMap(collection);
  const optionsByTest = new Map<string, ResolvedTestOptions>();
  for (const test of collection.tests) {
    optionsByTest.set(test.id, resolveOptions(test, config));
  }
  const sessionProducers = collectSessionProducers(collection.tests);
  const initial: TestTargetPair[] = [];
  for (const target of config.targets) {
    for (const test of collection.tests) {
      const member = membership(target, test, targetsOfFile);
      if (member === 'outside') continue;
      const options = optionsByTest.get(test.id)!;
      for (const agent of options.agents) {
        const base = { test, target, agent, repeat: 0, options };
        initial.push(
          member === 'title'
            ? { ...base, disposition: 'filtered', skip: { cause: 'filtered', reason: FILTERED_REASON.targetGrep } }
            : standing(base),
        );
      }
    }
  }
  const withClosure = applySerialClosure(initial);
  const withSetups = promoteNeededSetups(withClosure, sessionProducers, collection.uncollected);
  const pairs = withSetups.filter((pair) => !isTargetGrepFiltered(pair));
  const reported = new Set<string>();
  const runs = new Set<string>();
  for (const pair of pairs) {
    const key = keyOf(pair.test.id, pair.target.name);
    reported.add(key);
    if (pair.disposition === 'run') runs.add(key);
  }
  return { reported, runs };
}
export function repeatEach(selection: Selection, times: number): Selection {
  if (times <= 1) return selection;
  const expand = (pairs: readonly TestTargetPair[]): TestTargetPair[] =>
    pairs.flatMap((pair) => {
      if (pair.disposition !== 'run' || pair.test.kind !== 'test') return [pair];
      return Array.from({ length: times }, (_, repeat) => ({ ...pair, repeat }));
    });
  return {
    pairs: expand(selection.pairs),
    perTarget: selection.perTarget.map(({ target, pairs }) => ({ target, pairs: expand(pairs) })),
  };
}

function collectSessionProducers(
  tests: readonly CollectedTest[],
): ReadonlyMap<string, CollectedTest> {
  const producers = new Map<string, CollectedTest>();
  for (const test of tests) {
    if (test.kind !== 'setup') continue;
    for (const session of test.sessions) {
      const existing = producers.get(session);
      if (existing !== undefined) {
        throw new CollectionError(
          `session "${session}" has duplicate producers: ${existing.id} and ${test.id}; a session name is one setup test's in the whole config, also across targets with their own tests, so name the two apart`,
        );
      }
      producers.set(session, test);
    }
  }
  return producers;
}

function withSetupConsumers(
  lastFailed: ReadonlySet<string>,
  tests: readonly CollectedTest[],
  targets: readonly ResolvedTarget[],
  optionsByTest: ReadonlyMap<string, ResolvedTestOptions>,
  sessionProducers: ReadonlyMap<string, CollectedTest>,
): ReadonlySet<string> {
  const widened = new Set(lastFailed);
  for (const target of targets) {
    for (const test of tests) {
      const options = optionsByTest.get(test.id)!;
      const rerun = consumedSessions(options).some((session) => {
        const producer = sessionProducers.get(session);
        return producer !== undefined && optionsByTest.get(producer.id)!.agents.some((agent) => lastFailed.has(resultId(producer.id, target.name, agent)));
      });
      if (rerun) for (const agent of options.agents) widened.add(resultId(test.id, target.name, agent));
    }
  }
  return widened;
}

function withSerialUnits(
  lastFailed: ReadonlySet<string>,
  tests: readonly CollectedTest[],
  targets: readonly ResolvedTarget[],
  targetsOfFile: ReadonlyMap<string, ReadonlySet<string>>,
  optionsByTest: ReadonlyMap<string, ResolvedTestOptions>,
): ReadonlySet<string> {
  const widened = new Set(lastFailed);
  const groups = new Map<string, CollectedTest[]>();
  for (const test of tests) {
    if (test.serialId === undefined) continue;
    const members = groups.get(test.serialId) ?? [];
    members.push(test);
    groups.set(test.serialId, members);
  }
  for (const target of targets) {
    for (const members of groups.values()) {
      const failedAgents = new Set<string>();
      for (const test of members) {
        if (membership(target, test, targetsOfFile) !== 'title') continue;
        const options = optionsByTest.get(test.id)!;
        for (const agent of options.agents) {
          if (!lastFailed.has(resultId(test.id, target.name, agent))) continue;
          if (standing({ test, target, agent, repeat: 0, options }).disposition === 'run') failedAgents.add(agent);
        }
      }
      if (failedAgents.size === 0) continue;
      for (const member of members) {
        if (membership(target, member, targetsOfFile) !== 'in') continue;
        const options = optionsByTest.get(member.id)!;
        for (const agent of failedAgents) {
          if (standing({ test: member, target, agent, repeat: 0, options }).disposition === 'run') {
            widened.add(resultId(member.id, target.name, agent));
          }
        }
      }
    }
  }
  return widened;
}
function focusedTests(tests: readonly CollectedTest[], eligible: (test: CollectedTest) => boolean): ReadonlySet<CollectedTest> {
  const markers = tests.map((test) => eligible(test) ? [
    ...groupChain(test.group).filter((group) => group.options.only === true),
    ...(test.options.only === true ? [test] : []),
  ] : []);
  const narrowed = new Set(markers.flatMap((onPath) => onPath.slice(0, -1)));
  return new Set(tests.filter((test, index) => {
    const innermost = markers[index]!.at(-1);
    return innermost === test || (innermost !== undefined && !narrowed.has(innermost));
  }));
}
function offTargetReason(option: 'platforms' | 'targets', names: readonly string[]): string {
  return truncateUtf8(`test declares ${option} [${names.join(', ')}]`, 8192);
}

function standing(pair: Omit<TestTargetPair, 'disposition' | 'skip'>): TestTargetPair {
  const { test, target, options } = pair;
  if (options.platforms !== undefined && !options.platforms.includes(target.platform)) {
    return {
      ...pair,
      disposition: 'filtered',
      skip: { cause: 'platform-unavailable', reason: offTargetReason('platforms', options.platforms) },
    };
  }
  if (options.targets !== undefined && !options.targets.includes(target.name)) {
    return {
      ...pair,
      disposition: 'filtered',
      skip: { cause: 'target-unavailable', reason: offTargetReason('targets', options.targets) },
    };
  }
  if (options.skipReason !== undefined) {
    return {
      ...pair,
      disposition: 'skip',
      skip: { cause: test.mode === 'fixme' || test.mode === 'todo' ? test.mode : 'explicit', reason: options.skipReason },
    };
  }
  if (test.kind === 'setup') {
    return { ...pair, disposition: 'filtered', skip: { cause: 'filtered', reason: 'setup test not required by selection' } };
  }
  return { ...pair, disposition: 'run', skip: undefined };
}

function filterReason(
  test: CollectedTest,
  target: ResolvedTarget,
  agent: string,
  focused: ReadonlySet<CollectedTest>,
  excludedFiles: ReadonlyMap<string, string>,
  filters: SelectionFilters,
  tagMode: TagMode,
): string | undefined {
  if (!test.selected) return excludedFiles.get(test.file) ?? FILTERED_REASON.line;
  if (focused.size > 0 && !focused.has(test)) return FILTERED_REASON.focus;
  if (filters.tags !== undefined || filters.excludeTags !== undefined) {
    const has = test.matchesOriginalTag ?? ((tag: string) => test.tags.includes(tag));
    if (!matchesTags(has, filters.tags, tagMode)) return FILTERED_REASON.tags;
    if (filters.excludeTags?.some(has)) return FILTERED_REASON.excludedTag;
  }
  const { grep, grepInvert } = patternFilters(filters);
  if (grep !== undefined && !matchesAny(grep, grepText(test))) return FILTERED_REASON.grep;
  if (grepInvert !== undefined && matchesAny(grepInvert, grepText(test))) return FILTERED_REASON.grepInvert;
  if (filters.lastFailed !== undefined && !filters.lastFailed.has(resultId(test.id, target.name, agent))) return FILTERED_REASON.lastFailed;
  return undefined;
}

function classifyPair(
  test: CollectedTest,
  target: ResolvedTarget,
  agent: string,
  options: ResolvedTestOptions,
  member: 'title' | 'in',
  focused: ReadonlySet<CollectedTest>,
  excludedFiles: ReadonlyMap<string, string>,
  filters: SelectionFilters,
  tagMode: TagMode,
): TestTargetPair {
  const base = { test, target, agent, repeat: 0, options };
  if (member === 'title') {
    return { ...base, disposition: 'filtered', skip: { cause: 'filtered', reason: FILTERED_REASON.targetGrep } };
  }
  if (test.kind === 'test') {
    const reason = filterReason(test, target, agent, focused, excludedFiles, filters, tagMode);
    if (reason !== undefined) return { ...base, disposition: 'filtered', skip: { cause: 'filtered', reason } };
  }
  return standing(base);
}

function applyExclusions(pairs: readonly TestTargetPair[], excluded: ReadonlyMap<string, TestExclusion>): TestTargetPair[] {
  return pairs.map((pair) => {
    const left = pair.disposition === 'run' && pair.test.kind === 'test' ? excluded.get(pair.test.id) : undefined;
    if (left === undefined) return pair;
    return { ...pair, disposition: 'filtered' as const, skip: { cause: 'filtered' as const, reason: left.reason, filter: left.filter } };
  });
}

function applySerialClosure(pairs: readonly TestTargetPair[]): TestTargetPair[] {
  const selectedSerialUnits = new Set<string>();
  for (const pair of pairs) {
    if (pair.disposition === 'run' && pair.test.serialId !== undefined) {
      selectedSerialUnits.add(shardItem(pair));
    }
  }
  return pairs.map((pair) => {
    if (pair.test.serialId === undefined) return pair;
    if (!selectedSerialUnits.has(shardItem(pair))) return pair;
    if (pair.disposition === 'run') return pair;
    if (pair.disposition === 'filtered' && pair.skip?.cause === 'filtered') {
      return standing(pair);
    }
    return pair;
  });
}

function shardItems(
  pairs: readonly TestTargetPair[],
  included: (pair: TestTargetPair) => boolean = (pair) => pair.disposition === 'run',
): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  for (const pair of pairs) {
    if (pair.test.kind !== 'test' || !included(pair)) continue;
    const item = shardItem(pair);
    if (seen.has(item)) continue;
    seen.add(item);
    items.push(item);
  }
  return items;
}

function shardItem(pair: TestTargetPair): string {
  return `${pair.target.name}::${pair.agent}::${pair.test.serialId ?? pair.test.id}`;
}

function applyShard(pairs: readonly TestTargetPair[], shard: Shard): TestTargetPair[] {
  const items = shardItems(pairs);
  const size = Math.floor(items.length / shard.total);
  const remainder = items.length % shard.total;
  const from = (shard.index - 1) * size + Math.min(shard.index - 1, remainder);
  const to = from + size + (shard.index - 1 < remainder ? 1 : 0);
  const kept = new Set(items.slice(from, to));
  let previousKept = shard.index === 1;
  return pairs.map((pair) => {
    if (pair.test.kind !== 'test') return pair;
    if (pair.disposition === 'filtered') return pair;
    if (pair.disposition === 'skip') {
      if (previousKept) return pair;
      return { ...pair, disposition: 'filtered' as const, ...(pair.skip === undefined ? {} : { skip: { ...pair.skip, otherShard: true as const } }) };
    }
    previousKept = kept.has(shardItem(pair));
    if (previousKept) return pair;
    return { ...pair, disposition: 'filtered' as const, skip: { cause: 'filtered' as const, reason: FILTERED_REASON.shard, otherShard: true as const } };
  });
}

function isTargetGrepFiltered(pair: TestTargetPair): boolean {
  return (
    pair.disposition === 'filtered' &&
    pair.skip?.cause === 'filtered' &&
    pair.skip.filter === undefined &&
    pair.skip.reason === FILTERED_REASON.targetGrep
  );
}

function promoteNeededSetups(
  pairs: readonly TestTargetPair[],
  sessionProducers: ReadonlyMap<string, CollectedTest>,
  uncollected: readonly UncollectedFile[],
): TestTargetPair[] {
  const needed = new Set<string>();
  for (const pair of pairs) {
    if (pair.disposition !== 'run') continue;
    for (const session of consumedSessions(pair.options)) {
      const producer = sessionProducers.get(session);
      if (producer !== undefined) needed.add(`${pair.target.name}::${producer.id}`);
    }
  }
  const hasUncollected = (targetName: string): boolean =>
    uncollected.some((entry) => entry.targets === undefined || entry.targets.has(targetName));
  return pairs.map((pair) => {
    if (pair.test.kind !== 'setup') return pair;
    if (!needed.has(`${pair.target.name}::${pair.test.id}`) && !hasUncollected(pair.target.name)) return pair;
    if (isOffTarget(pair.skip?.cause)) return pair;
    return { ...pair, disposition: 'run' as const, skip: undefined };
  });
}

function applySessionSelection(
  pairs: readonly TestTargetPair[],
  sessionProducers: ReadonlyMap<string, CollectedTest>,
  uncollected: readonly UncollectedFile[],
): TestTargetPair[] {
  const neededSetups = new Set<string>();
  const setupPairs = new Set(pairs.filter((pair) => pair.test.kind === 'setup').map((pair) => `${pair.target.name}::${pair.test.id}`));
  for (const pair of pairs) {
    if (pair.disposition !== 'run') continue;
    for (const session of consumedSessions(pair.options)) needs(pair, session);
  }
  function needs(pair: TestTargetPair, session: string): void {
    const producer = sessionProducers.get(session);
    if (producer === undefined) {
      const cause =
        uncollected.length === 0
          ? ''
          : `; it may be declared in a file that failed to collect: ${nameFiles(uncollected.map((entry) => `${entry.file} (${entry.reason})`))}`;
      const declared = [...sessionProducers.keys()];
      const known =
        declared.length === 0
          ? '; no collected setup test declares a session'
          : `; setup tests declare ${declared.map((name) => `"${name}"`).join(', ')}${didYouMean(session, declared)}`;
      throw new CollectionError(
        `test "${pair.test.titlePath.join(' > ')}" in ${pair.test.file} consumes session "${session}" but no setup test produces it${known}${cause}`,
      );
    }
    const key = `${pair.target.name}::${producer.id}`;
    if (!setupPairs.has(key)) {
      throw new CollectionError(
        `test "${pair.test.titlePath.join(' > ')}" in ${pair.test.file} consumes session "${session}" on target "${pair.target.name}", but its setup test "${producer.titlePath.join(' > ')}" is in ${producer.file}, which the target's tests globs do not match; add ${producer.file} to target "${pair.target.name}" tests`,
      );
    }
    neededSetups.add(key);
  }
  return pairs.map((pair) => {
    if (pair.test.kind !== 'setup') return pair;
    if (!neededSetups.has(`${pair.target.name}::${pair.test.id}`)) return pair;
    if (isOffTarget(pair.skip?.cause)) {
      throw new CollectionError(
        `setup test ${pair.test.id} is required by a session consumer but cannot run on target "${pair.target.name}": ${pair.skip?.reason ?? ''}`,
      );
    }
    return { ...pair, disposition: 'run' as const, skip: undefined };
  });
}
