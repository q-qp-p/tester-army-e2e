import { readFile } from 'node:fs/promises';
import { ConfigurationError, errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import { isOffTarget } from './records.ts';
import { isCutSerialRetry } from './retry.ts';
import type { Report1Document } from '../report/build.ts';
import { summarizeResults } from '../report/summary.ts';

type ReportResult = Report1Document['run']['results'][number];
type ReportError = Report1Document['run']['errors'][number];
type ReportSerialGroup = Report1Document['run']['serialGroups'][number];
type ReportSerialAttempt = ReportSerialGroup['attempts'][number];
type ReportCarried = NonNullable<Report1Document['run']['carried']>;

const UNDELIVERED_SKIPS = new Set<NonNullable<ReportResult['skip']>['cause']>([
  'setup-failed',
  'serial-predecessor-failed',
  'hook-failed',
  'infrastructure-unavailable',
  'failure-limit',
  'time-limit',
]);

function rerunId(result: ReportResult): string {
  return resultId(result.testId, result.targetId, result.agent);
}

export function isSuiteHookFailure(error: ReportError): boolean {
  return error.phase === 'beforeAll' || error.phase === 'afterAll';
}

function isStrayRejection(error: ReportError): boolean {
  return error.code === 'UNHANDLED_REJECTION';
}

export function isUnreached(result: ReportResult): boolean {
  return result.status === 'interrupted' || (result.status === 'skipped' && result.skip !== undefined && UNDELIVERED_SKIPS.has(result.skip.cause));
}

function didNotPass(result: ReportResult): boolean {
  return result.status === 'failed' || result.status === 'timed-out' || isUnreached(result);
}

function inHookScope(result: ReportResult, error: ReportError): boolean {
  const scope = error.scope;
  if (scope === undefined) return true;
  return (
    result.file === scope.file &&
    result.targetId === scope.targetId &&
    result.titlePath.length > scope.titlePath.length &&
    scope.titlePath.every((title, index) => result.titlePath[index] === title)
  );
}

function noLastRun(message: string, cause?: unknown): ConfigurationError {
  return new ConfigurationError('NO_LAST_RUN', message, cause === undefined ? {} : { cause });
}

export async function readLastRun(reportPath: string): Promise<Report1Document> {
  let text: string;
  try {
    text = await readFile(reportPath, 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      throw noLastRun(`--last-failed needs the report of a previous run, and none is at ${reportPath}; run once without the flag first`);
    }
    throw noLastRun(`--last-failed could not read the previous run's report at ${reportPath}: ${errorMessage(cause)}`, cause);
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (cause) {
    throw noLastRun(`--last-failed found no report in ${reportPath}: ${errorMessage(cause)}`, cause);
  }
  if (!isReport(document)) {
    throw noLastRun(`--last-failed needs a report-1 document at ${reportPath}, which holds something else; run once without the flag to write one`);
  }
  return document;
}

export async function readWithReruns(filePath: string, lastRun: Report1Document): Promise<Report1Document | undefined> {
  try {
    const document: unknown = JSON.parse(await readFile(filePath, 'utf8'));
    return isReport(document) && isFoldable(document) && document.run.id === lastRun.run.id ? document : undefined;
  } catch {
    return undefined;
  }
}

const USAGE_FIELDS = [
  'maxAgentContextBytes',
  'maxLedgerBytes',
  'maxObservationBytes',
  'artifactBytes',
  'downloads',
  'events',
  'modelTokens',
  'maxModelCallsInStep',
  'maxActionStepsInStep',
] as const;

function isFoldable(document: Report1Document): boolean {
  const run = document.run as Partial<Record<keyof Report1Document['run'], unknown>> & { project?: { id?: unknown }; usage?: Record<string, unknown> };
  const results = [...document.run.results, ...(document.run.carried?.results ?? [])] as Partial<Record<keyof ReportResult, unknown>>[];
  return (
    typeof run.id === 'string' &&
    typeof run.project?.id === 'string' &&
    typeof run.startedAt === 'string' &&
    (typeof run.durationMs === 'number' || typeof run.finishedAt === 'string') &&
    typeof run.usage === 'object' &&
    run.usage !== null &&
    USAGE_FIELDS.every((field) => typeof run.usage?.[field] === 'number') &&
    results.every(
      (result) =>
        typeof result.testId === 'string' && typeof result.targetId === 'string' && typeof result.agent === 'string' && typeof result.repeat === 'number',
    ) &&
    [...document.run.serialGroups, ...(document.run.carried?.serialGroups ?? [])].every(isFoldableGroup)
  );
}

function isFoldableGroup(group: unknown): boolean {
  const { id, repeat, memberTestIds, attempts } = group as { id?: unknown; repeat?: unknown; memberTestIds?: unknown; attempts?: unknown };
  return (
    typeof id === 'string' &&
    typeof repeat === 'number' &&
    Array.isArray(memberTestIds) &&
    memberTestIds.every((testId) => typeof testId === 'string') &&
    Array.isArray(attempts) &&
    attempts.every((attempt) => {
      const { members } = attempt as { members?: unknown };
      return (
        Array.isArray(members) &&
        members.every((member) => typeof member === 'object' && member !== null && typeof (member as { testId?: unknown }).testId === 'string' && typeof (member as { status?: unknown }).status === 'string')
      );
    })
  );
}

export function lastFailedIds(document: Report1Document): ReadonlySet<string> {
  const hookFailures = document.run.errors.filter(isSuiteHookFailure);
  const stray = document.run.errors.some(isStrayRejection);
  const rerun = (result: ReportResult): boolean =>
    didNotPass(result) ||
    (result.selected !== false && ((stray && result.kind !== 'setup') || hookFailures.some((error) => inHookScope(result, error))));
  const ids = new Set(document.run.results.filter(rerun).map(rerunId));
  for (const result of document.run.carried?.results ?? []) ids.add(rerunId(result));
  return ids;
}

function sameHook(a: ReportError, b: ReportError): boolean {
  if (a.phase !== b.phase) return false;
  if (a.scope === undefined || b.scope === undefined) return a.scope === b.scope;
  return (
    a.scope.file === b.scope.file &&
    a.scope.targetId === b.scope.targetId &&
    a.scope.titlePath.length === b.scope.titlePath.length &&
    a.scope.titlePath.every((title, index) => b.scope!.titlePath[index] === title)
  );
}

export interface RerunCollection {
  readonly testIds: ReadonlySet<string>;
  readonly uncollectedFiles: ReadonlySet<string>;
  readonly targetIds: ReadonlySet<string>;
  readonly uncollectedTargets?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly reported?: ReadonlySet<string>;
  readonly runs?: ReadonlySet<string>;
}

export function rerunPairKey(testId: string, targetId: string): string {
  return `${targetId}\u0000${testId}`;
}
function retainable(result: ReportResult, collection: RerunCollection): boolean {
  if (!collection.targetIds.has(result.targetId)) return false;
  if (collection.testIds.has(result.testId)) {
    const allowed = result.status === 'skipped' && !didNotPass(result) ? collection.reported : collection.runs;
    return allowed?.has(rerunPairKey(result.testId, result.targetId)) ?? true;
  }
  return collection.uncollectedFiles.has(result.file) && (collection.uncollectedTargets?.get(result.file)?.has(result.targetId) ?? true);
}
function stillRunnable(result: Pick<ReportResult, 'testId' | 'targetId' | 'file'>, collection: RerunCollection): boolean {
  if (!collection.targetIds.has(result.targetId)) return false;
  if (collection.testIds.has(result.testId)) {
    return collection.runs?.has(rerunPairKey(result.testId, result.targetId)) ?? true;
  }
  return collection.uncollectedFiles.has(result.file) && (collection.uncollectedTargets?.get(result.file)?.has(result.targetId) ?? true);
}

function withoutRetired(attempt: ReportSerialAttempt, has: (testId: string) => boolean): ReportSerialAttempt {
  const members = attempt.members.filter((member) => has(member.testId));
  const retired = attempt.members.filter((member) => !has(member.testId));
  const artifacts = attempt.artifacts.filter((artifact) => !retired.some((member) => artifact.id.startsWith(`${member.id}:artifact:`)));
  const settled = members.every((member) => member.status === 'passed' || (member.status === 'skipped' && !UNDELIVERED_SKIPS.has(member.skip?.cause ?? 'infrastructure-unavailable')));
  const hookFailed = attempt.error !== undefined && isSuiteHookFailure(attempt.error);
  if (retired.length === 0 || attempt.status === 'interrupted' || !settled || hookFailed) return { ...attempt, members, artifacts };
  const hook = attempt.secondaryErrors?.find(isSuiteHookFailure);
  if (hook !== undefined) {
    return { ...attempt, members, artifacts, status: 'failed', error: hook, secondaryErrors: attempt.secondaryErrors.filter((error) => error !== hook) };
  }
  const { error: _retiredError, ...rest } = attempt;
  return { ...rest, status: 'passed', members, artifacts };
}

function groupVerdict(attempts: readonly ReportSerialAttempt[]): ReportSerialGroup['status'] {
  const reached = attempts.filter((attempt, index) => !(attempt.cutRetry ?? isCutSerialRetry(attempt.status, index, true)));
  const last = (reached.at(-1) ?? attempts.at(-1))?.status ?? 'failed';
  return last === 'passed' && reached.some((attempt) => attempt.status !== 'passed') ? 'flaky' : last;
}

export function retainCollectedHistory(report: Report1Document, collection: RerunCollection): Report1Document {
  const { results, serialGroups, carried, ...run } = report.run;
  const retained = results.filter((result) => retainable(result, collection));
  const retainedCarried = carried?.results.filter((result) => stillRunnable(result, collection));
  if (retained.length === results.length && retainedCarried?.length === carried?.results.length) return report;

  const kept = [...retained, ...(retainedCarried ?? [])];
  const groups = new Set(kept.map((result) => result.serialGroupId));
  const memberKey = (result: ReportResult): string => `${result.serialGroupId}\u0000${result.testId}`;
  const keptMembers = new Set(kept.map(memberKey));
  const clearedGroups = new Map<string | undefined, ReportSerialGroup['status']>();
  const keepMembers = (group: ReportSerialGroup): ReportSerialGroup[] => {
    const has = (testId: string): boolean =>
      keptMembers.has(`${group.id}\u0000${testId}`) || stillRunnable({ testId, targetId: group.targetId, file: group.file }, collection);
    if (group.memberTestIds.every(has)) return [group];
    const pruned = group.attempts.map((attempt) => withoutRetired(attempt, has));
    const attempts = pruned.filter((attempt) => attempt.members.length > 0);
    if (group.status !== 'skipped' && attempts.length === 0) return [];
    const listed = group.memberTestIds.filter(has);
    const memberTestIds = listed.length > 0 ? listed : [...new Set(attempts.flatMap((attempt) => attempt.members.map((member) => member.testId)))];
    if (memberTestIds.length === 0) return [];
    const cleared = group.status !== 'skipped' && pruned.some((attempt, index) => attempt.status !== group.attempts[index]?.status);
    const status = cleared ? groupVerdict(attempts) : group.status;
    if (cleared) clearedGroups.set(group.id, status);
    return [{ ...group, status, memberTestIds, attempts }];
  };
  const withGroupVerdict = (result: ReportResult): ReportResult => {
    const status = clearedGroups.get(result.serialGroupId);
    const passes = (value: ReportResult['status'] | undefined): boolean => value === 'passed' || value === 'flaky';
    return status !== undefined && passes(status) && passes(result.status) ? { ...result, status } : result;
  };
  const retainedGroups = serialGroups.filter((group) => groups.has(group.id)).flatMap(keepMembers);
  const settled = retained.map(withGroupVerdict);
  return {
    ...report,
    run: {
      ...run,
      results: settled,
      serialGroups: retainedGroups,
      summary: summarizeResults(settled, retainedGroups),
      usage: { ...run.usage, discoveredResults: retained.length },
      ...(carried === undefined || retainedCarried === undefined || retainedCarried.length === 0
        ? {}
        : {
            carried: {
              results: retainedCarried,
              serialGroups: carried.serialGroups.filter((group) => groups.has(group.id)).flatMap(keepMembers),
              errors: carried.errors.filter((error) => retainedCarried.some((result) => inHookScope(result, error))),
            },
          }),
    },
  };
}

export function carryForward(lastRun: Report1Document, current: Report1Document, collected: RerunCollection): ReportCarried | undefined {
  const selected = new Set(current.run.results.filter((result) => result.selected !== false).map(rerunId));
  const notRun = (result: ReportResult): boolean => !selected.has(rerunId(result)) && stillRunnable(result, collected);

  const failedAgain = current.run.errors.filter(isSuiteHookFailure);
  const hooks = [...lastRun.run.errors, ...(lastRun.run.carried?.errors ?? [])].filter(isSuiteHookFailure);
  const reportedAgain = (error: ReportError): boolean => failedAgain.some((again) => sameHook(again, error));
  const passedAgain = (error: ReportError): boolean =>
    !reportedAgain(error) &&
    current.run.results.some((result) => result.selected !== false && result.status !== 'skipped' && inHookScope(result, error));
  const unresolved = hooks.filter((error) => !passedAgain(error));

  const owed = [lastRun.run, ...(lastRun.run.carried === undefined ? [] : [lastRun.run.carried])].map((part) => {
    const strays = part.errors.filter(isStrayRejection);
    const results = part.results.filter(
      (result) =>
        result.selected !== false &&
        notRun(result) &&
        ((strays.length > 0 && result.kind !== 'setup') || didNotPass(result) || unresolved.some((error) => inHookScope(result, error))),
    );
    return { results, strays: results.length > 0 ? strays : [] };
  });
  const results = owed.flatMap((part) => part.results);
  if (results.length === 0) return undefined;

  const groupIds = new Set(results.flatMap((result) => (result.serialGroupId === undefined ? [] : [result.serialGroupId])));
  const currentGroupIds = new Set(current.run.serialGroups.map((group) => group.id));
  const pruned = retainCollectedHistory(lastRun, collected).run;
  const serialGroups: ReportSerialGroup[] = [...pruned.serialGroups, ...(pruned.carried?.serialGroups ?? [])].filter(
    (group) => groupIds.has(group.id) && !currentGroupIds.has(group.id),
  );
  const hookErrors = unresolved.filter((error) => !reportedAgain(error) && results.some((result) => inHookScope(result, error)));
  const strays = new Map(owed.flatMap((part) => part.strays).map((error) => [error.message, error]));
  return { results, serialGroups, errors: [...hookErrors, ...strays.values()] };
}

export function reportArtifactPaths(document: Report1Document): ReadonlySet<string> {
  const parts = [document.run, ...(document.run.carried === undefined ? [] : [document.run.carried])];
  const attempts = parts.flatMap((part) => [
    ...part.results.flatMap((result) => result.attempts),
    ...part.serialGroups.flatMap((group) => group.attempts),
  ]);
  return new Set(attempts.flatMap((attempt) => attempt.artifacts.flatMap((artifact) => (artifact.path === undefined ? [] : [artifact.path]))));
}

function isReport(value: unknown): value is Report1Document {
  if (typeof value !== 'object' || value === null) return false;
  const document = value as { schemaVersion?: unknown; run?: { carried?: unknown } };
  return (
    document.schemaVersion === 'report-1' &&
    isRunPart(document.run) &&
    (document.run.carried === undefined || isRunPart(document.run.carried))
  );
}

function isRunPart(value: unknown): value is { results: ReportResult[]; errors: ReportError[]; serialGroups: unknown[] } {
  if (typeof value !== 'object' || value === null) return false;
  const part = value as { results?: unknown; errors?: unknown; serialGroups?: unknown };
  return (
    Array.isArray(part.results) &&
    part.results.every(isResult) &&
    Array.isArray(part.errors) &&
    part.errors.every(isError) &&
    Array.isArray(part.serialGroups) &&
    part.serialGroups.every((group: unknown) => typeof group === 'object' && group !== null && hasAttempts(group))
  );
}

function hasAttempts(value: object): boolean {
  const { attempts } = value as { attempts?: unknown };
  return Array.isArray(attempts) && attempts.every(hasArtifacts);
}

function hasArtifacts(attempt: unknown): boolean {
  if (typeof attempt !== 'object' || attempt === null) return false;
  const { artifacts } = attempt as { artifacts?: unknown };
  return (
    Array.isArray(artifacts) &&
    artifacts.every((artifact) => {
      if (typeof artifact !== 'object' || artifact === null) return false;
      const { path } = artifact as { path?: unknown };
      return path === undefined || typeof path === 'string';
    })
  );
}

function isResult(value: unknown): value is ReportResult {
  if (typeof value !== 'object' || value === null) return false;
  const result = value as Partial<Record<keyof ReportResult, unknown>>;
  const skip = result.skip as { cause?: unknown } | undefined;
  return (
    typeof result.id === 'string' &&
    typeof result.status === 'string' &&
    typeof result.file === 'string' &&
    Array.isArray(result.titlePath) &&
    hasAttempts(result) &&
    (skip === undefined || (typeof skip === 'object' && skip !== null && typeof skip.cause === 'string'))
  );
}

function isError(value: unknown): value is ReportError {
  if (typeof value !== 'object' || value === null) return false;
  const { phase, scope } = value as { phase?: unknown; scope?: { file?: unknown; targetId?: unknown; titlePath?: unknown } | null };
  return (
    (phase === undefined || typeof phase === 'string') &&
    (scope === undefined ||
      (typeof scope === 'object' &&
        scope !== null &&
        typeof scope.file === 'string' &&
        typeof scope.targetId === 'string' &&
        Array.isArray(scope.titlePath)))
  );
}

function leftUnmeasured(result: ReportResult): boolean {
  if ((result.selected === false && !isOffTarget(result.skip?.cause)) || result.status === 'interrupted' || result.attempts.some((attempt) => attempt.status === 'interrupted')) return true;
  return result.skip !== undefined && UNDELIVERED_SKIPS.has(result.skip.cause);
}

export function fileDurationsOf(report: Report1Document): ReadonlyMap<string, number> {
  const cutShort = report.run.serialGroups.filter((group) => group.attempts.some((attempt) => attempt.status === 'interrupted'));
  const partial = new Set([...report.run.results.filter(leftUnmeasured), ...cutShort].map((unit) => fileDurationKey(unit.targetId, unit.file)));
  const durations = new Map<string, number>();
  for (const unit of [...report.run.results, ...report.run.serialGroups]) {
    const key = fileDurationKey(unit.targetId, unit.file);
    if (unit.attempts.length === 0 || unit.repeat > 0 || partial.has(key)) continue;
    const ms = unit.attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0);
    durations.set(key, (durations.get(key) ?? 0) + ms);
  }
  return durations;
}

export async function previousFileDurations(reportPath: string): Promise<ReadonlyMap<string, number>> {
  try {
    return fileDurationsOf(await readLastRun(reportPath));
  } catch {
    return new Map();
  }
}

export function fileDurationKey(targetName: string, file: string): string {
  return `${targetName}::${file}`;
}
