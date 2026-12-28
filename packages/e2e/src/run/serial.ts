import { videoDisposition } from './recording-modes.ts';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import {
  classifyError,
  ConfigurationError,
  serializeError,
  type SerializedError,
} from '@e2e-dev/core/lib/internal/errors';
import { canonicalDigest, timestamp, uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import type { CollectedTest } from '../collect/collect.ts';
import { groupTitles, type RegisteredTest } from '../collect/registry.ts';
import { pairRecordings, type TestTargetPair } from '../collect/select.ts';
import type { SkipInfo } from './records.ts';
import type { ResolvedTarget } from '../config/project.ts';
import type { ArtifactStore } from '../types/artifacts.ts';
import { createAttemptArtifacts } from './artifacts.ts';
import { attemptSegments, resultSegment } from './result-paths.ts';
import type { AttemptContext, TargetExecutor } from './execute.ts';
import type { EngineHost } from '@e2e-dev/core/lib/run/engine-host';
import { isOwnStep, type StepRecord } from '@e2e-dev/core/lib/run/steps';
import { findRegistered, type FileRef, type Realm, RealmManager } from './realm.ts';
import type { AttemptRecord, ResultRecord, ResultStatus, SerialAttemptRecord, SerialGroupRecord, SerialMemberRecord, FailedStatus } from './records.ts';
import { isFailedStatus, memberRan } from './records.ts';
import { isCutSerialRetry, isRetryEligible, retryVerdict, runWithRetries } from './retry.ts';
import { interruptedSkip, pairResult } from './units.ts';

export interface SharedSerialSession {
  readonly session: TargetSession;
  readonly attemptId: string;
  readonly artifactSegments: readonly string[];
  readonly priorSteps: StepRecord[];
  readonly memory: Map<string, unknown>;
}

export interface SerialHost {
  readonly target: ResolvedTarget;
  readonly artifactsRoot: string;
  readonly rerunDir: string | undefined;
  readonly runId: string;
  readonly artifactStore: ArtifactStore | undefined;
  readonly interruptSignal: AbortSignal;
  readonly engine: Pick<EngineHost, 'startupFailed' | 'closeSession'>;
  readonly realms: RealmManager;
  readonly launchSession: TargetExecutor['launchSession'];
  runAttempt(
    pair: TestTargetPair,
    registered: RegisteredTest,
    realm: Realm,
    attemptIndex: number,
    context: AttemptContext,
  ): Promise<AttemptRecord>;
  emit(result: ResultRecord): void;
  pairStarted(pair: TestTargetPair): void;
  emitSerialGroup(group: SerialGroupRecord): void;
  serialMemberFinished(groupId: string, attempt: SerialAttemptStart, member: SerialMemberRecord): void;
  serialAttemptFinished(groupId: string, attempt: SerialAttemptRecord): void;
}

export type SerialAttemptStart = Pick<SerialAttemptRecord, 'id' | 'index' | 'startedAt'>;

function finishedSerialAttempt(record: SerialAttemptRecord, reachedMembers: boolean): SerialAttemptRecord {
  record.cutRetry = isCutSerialRetry(record.status, record.index, reachedMembers);
  return record;
}

export function serialGroupId(serialId: string, targetName: string, agent: string, repeat: number): string {
  return canonicalDigest(
    repeat === 0 ? { serialId, targetId: targetName, agent } : { serialId, targetId: targetName, agent, repeat },
  );
}

export async function runSerialUnit(
  host: SerialHost,
  members: readonly TestTargetPair[],
  file: FileRef,
): Promise<SerialGroupRecord> {
  const group = newSerialGroup(members, host.target);
  const finalStatus = await runWithRetries(
    members[0]!.options.retries + 1,
    host.interruptSignal,
    async (attemptIndex) => {
      const attempt = await runSerialAttempt(host, group.id, members, file, attemptIndex);
      group.attempts.push(attempt);
      host.serialAttemptFinished(group.id, attempt);
      if (attempt.error?.code === 'HOOK_FAILED') return undefined;
      return attempt;
    },
    (attempt) => !host.engine.startupFailed && !suiteHookFailed(attempt),
  );

  if (group.attempts.length === 0) {
    group.status = 'skipped';
    group.skip = interruptedSkip(host.interruptSignal);
  } else {
    group.status = finalStatus;
  }

  host.emitSerialGroup(group);
  for (const result of memberResults(group, members)) host.emit(result);
  return group;
}

function newSerialGroup(members: readonly TestTargetPair[], target: ResolvedTarget): SerialGroupRecord {
  const first = members[0]!;
  const serialId = first.test.serialId!;
  const { agent, repeat } = first;
  return {
    id: serialGroupId(serialId, target.name, agent, repeat),
    serialId,
    declarationIndex: first.test.declarationIndex,
    file: first.test.file,
    titlePath: serialTitlePath(first.test),
    targetId: target.name,
    platform: target.platform,
    agent,
    repeat,
    memberTestIds: members.map((member) => member.test.id),
    status: 'failed',
    attempts: [],
  };
}

export function memberResults(group: SerialGroupRecord, members: readonly TestTargetPair[]): ResultRecord[] {
  const verdicts = new Map<string, SerialMemberRecord>();
  for (const attempt of group.attempts) {
    if (!attempt.cutRetry) for (const member of attempt.members) verdicts.set(member.testId, member);
  }
  return members.map((member) => {
    const memberRecord = verdicts.get(member.test.id);
    let status: ResultStatus;
    let skip: SkipInfo | undefined;
    if (memberRecord?.status === 'skipped') {
      status = 'skipped';
      skip = memberRecord.skip;
    } else if (group.status === 'passed' || group.status === 'flaky') {
      status = group.status;
    } else if (memberRecord === undefined) {
      status = 'skipped';
      skip = { cause: 'serial-predecessor-failed', reason: 'group attempt did not reach this member' };
    } else {
      status = memberRecord.status;
    }
    return pairResult(member, {
      status,
      selected: true,
      ...(skip !== undefined ? { skip } : {}),
      attempts: [],
      serialGroupId: group.id,
    });
  });
}

interface SettledSerialGroup {
  readonly group: SerialGroupRecord;
  readonly results: readonly ResultRecord[];
}

export class SerialGroupProgress {
  private readonly finished: SerialAttemptRecord[] = [];
  private current: SerialAttemptStart | undefined;
  private currentMembers: SerialMemberRecord[] = [];
  private running: string | undefined;

  memberStarted(testId: string): void {
    this.running = testId;
  }

  memberFinished(attempt: SerialAttemptStart, member: SerialMemberRecord): void {
    this.current = attempt;
    this.currentMembers.push(member);
    if (this.running === member.testId) this.running = undefined;
  }

  attemptFinished(attempt: SerialAttemptRecord): void {
    this.finished.push(attempt);
    this.current = undefined;
    this.currentMembers = [];
    this.running = undefined;
  }

  crashed(
    members: readonly TestTargetPair[],
    target: ResolvedTarget,
    error: SerializedError,
    status: 'failed' | 'timed-out',
  ): SettledSerialGroup | undefined {
    const last = this.finished.at(-1);
    if (!this.inFlight) {
      if (last === undefined) return undefined;
      if (!retryFollows(last, this.finished.length, members)) {
        const closed: SerialAttemptRecord = { ...last, secondaryErrors: [...last.secondaryErrors, error], cleanup: 'forced' };
        return this.settled([...this.finished.slice(0, -1), closed], members, target);
      }
      const record = this.attemptInFlight('failed', error);
      endBeforeMembers(record, members, error, NEVER_INTERRUPTED);
      return this.settled([...this.finished, finishedSerialAttempt(record, false)], members, target);
    }
    const next = this.currentMembers.length;
    const wasRunning = this.running !== undefined && this.running === members[next]?.test.id;
    const record = this.attemptInFlight(wasRunning ? status : 'failed', error);
    const skip: SkipInfo = wasRunning
      ? predecessorFailed(members[next])
      : { cause: 'infrastructure-unavailable', reason: 'worker process exited during this group attempt' };
    for (const [memberIndex, member] of members.entries()) {
      if (memberIndex < next) continue;
      record.members.push(
        wasRunning && memberIndex === next
          ? memberFailedWith(record, memberIndex, member.test.id, error, status)
          : skippedMember(record.id, memberIndex, member.test.id, skip),
      );
    }
    return this.settled([...this.finished, finishedSerialAttempt(record, true)], members, target);
  }

  interrupted(members: readonly TestTargetPair[], target: ResolvedTarget, skip: SkipInfo): SettledSerialGroup | undefined {
    if (!this.inFlight) return this.finished.length === 0 ? undefined : this.settled(this.finished, members, target);
    const record = this.attemptInFlight('interrupted', undefined);
    for (const [memberIndex, member] of members.entries()) {
      if (memberIndex >= this.currentMembers.length) record.members.push(skippedMember(record.id, memberIndex, member.test.id, skip));
    }
    return this.settled([...this.finished, finishedSerialAttempt(record, true)], members, target);
  }

  private get inFlight(): boolean {
    return this.currentMembers.length > 0 || this.running !== undefined;
  }

  private attemptInFlight(status: SerialAttemptRecord['status'], error: SerializedError | undefined): SerialAttemptRecord {
    return {
      id: this.current?.id ?? uuidv7(),
      cutRetry: false,
      index: this.finished.length,
      status,
      startedAt: this.current?.startedAt ?? timestamp(),
      durationMs: 0,
      members: [...this.currentMembers],
      artifacts: [],
      ...(error === undefined ? {} : { error }),
      secondaryErrors: [],
      cleanup: 'forced',
    };
  }

  private settled(
    attempts: readonly SerialAttemptRecord[],
    members: readonly TestTargetPair[],
    target: ResolvedTarget,
  ): SettledSerialGroup {
    const group = newSerialGroup(members, target);
    group.status = retryVerdict(attempts);
    group.attempts = [...attempts];
    return { group, results: memberResults(group, members) };
  }
}

function suiteHookFailed(record: SerialAttemptRecord): boolean {
  return record.error?.code === 'HOOK_FAILED' || record.secondaryErrors.some((error) => error.code === 'HOOK_FAILED');
}

function retryFollows(record: SerialAttemptRecord, attempts: number, members: readonly TestTargetPair[]): boolean {
  return attempts < members[0]!.options.retries + 1 && isRetryEligible(record) && !suiteHookFailed(record);
}

const NEVER_INTERRUPTED = new AbortController().signal;

async function runSerialAttempt(
  host: SerialHost,
  groupId: string,
  members: readonly TestTargetPair[],
  file: FileRef,
  attemptIndex: number,
): Promise<SerialAttemptRecord> {
  const attemptId = uuidv7();
  const startedAt = timestamp();
  const startedMs = Date.now();
  const memberRecords: SerialMemberRecord[] = [];
  const first = members[0]!;
  const recordings = pairRecordings(first, attemptIndex);
  const artifactSegments = attemptSegments(
    host.rerunDir,
    resultSegment({ id: groupId, file: first.test.file, titlePath: serialTitlePath(first.test) }),
    attemptIndex,
  );
  const artifacts = createAttemptArtifacts({
    artifactsRoot: host.artifactsRoot,
    segments: artifactSegments,
    attemptId,
    ...(host.artifactStore === undefined ? {} : { store: host.artifactStore }),
    identity: { runId: host.runId, testId: first.test.serialId!, attemptId },
  });
  const record: SerialAttemptRecord = {
    id: attemptId,
    cutRetry: false,
    index: attemptIndex,
    status: 'passed',
    startedAt,
    durationMs: 0,
    members: memberRecords,
    artifacts: artifacts.records,
    secondaryErrors: [],
    trace: recordings.trace,
    cleanup: 'complete',
  };
  const start: SerialAttemptStart = { id: attemptId, index: attemptIndex, startedAt };
  const finishMember = (member: SerialMemberRecord): void => {
    memberRecords.push(member);
    host.serialMemberFinished(groupId, start, member);
  };

  let realm: Realm;
  try {
    realm = await host.realms.create(file);
  } catch (cause) {
    endBeforeMembers(record, members, serializeError(classifyError(cause), { phase: 'collection' }), host.interruptSignal);
    record.durationMs = Date.now() - startedMs;
    return finishedSerialAttempt(record, false);
  }

  let shared: SharedSerialSession;
  try {
    shared = {
      session: await host.launchSession({ attemptId, session: first.options.session, recordings }, artifacts.dir, host.interruptSignal, record),
      attemptId,
      artifactSegments,
      priorSteps: [],
      memory: new Map(),
    };
  } catch (cause) {
    endBeforeMembers(record, members, serializeError(classifyError(cause), { phase: 'launch' }), host.interruptSignal);
    record.durationMs = Date.now() - startedMs;
    await host.realms.leave(realm);
    return finishedSerialAttempt(record, false);
  }

  let skipRemaining: SkipInfo | undefined;
  let hookFailure: SerializedError | undefined;
  for (let memberIndex = 0; memberIndex < members.length; memberIndex += 1) {
    const member = members[memberIndex]!;
    const memberId = `${attemptId}:member:${memberIndex}`;
    if (skipRemaining === undefined && host.interruptSignal.aborted) {
      skipRemaining = interruptedMemberSkip(host.interruptSignal);
    }
    if (skipRemaining !== undefined) {
      finishMember(skippedMember(attemptId, memberIndex, member.test.id, skipRemaining));
      continue;
    }
    const registered = findRegistered(realm, member.test);
    if (registered === undefined) {
      finishMember({
        id: memberId,
        index: memberIndex,
        testId: member.test.id,
        status: 'failed',
        startedAt: timestamp(),
        durationMs: 0,
        steps: [],
        error: serializeError(
          new ConfigurationError('COLLECTION_ERROR', 'member disappeared on re-import'),
        ),
        secondaryErrors: [],
      });
      skipRemaining = predecessorFailed(member);
      continue;
    }
    hookFailure = await host.realms.enterScopes(realm, registered);
    if (hookFailure !== undefined) {
      skipRemaining = { cause: 'hook-failed', reason: hookFailure.message };
      finishMember(skippedMember(attemptId, memberIndex, member.test.id, skipRemaining));
      continue;
    }
    host.pairStarted(member);
    const memberAttempt = await host.runAttempt(member, registered, realm, attemptIndex, {
      kind: 'serial',
      shared,
      memberId,
    });
    shared.priorSteps.push(...memberAttempt.steps.filter(isOwnStep));
    if (memberAttempt.cleanup === 'failed') {
      record.cleanup = 'failed';
    }
    finishMember({
      id: memberId,
      index: memberIndex,
      testId: member.test.id,
      status: memberAttempt.status,
      startedAt: memberAttempt.startedAt,
      durationMs: memberAttempt.durationMs,
      steps: memberAttempt.steps,
      ...(memberAttempt.appLog !== undefined ? { appLog: memberAttempt.appLog } : {}),
      ...(memberAttempt.error !== undefined ? { error: memberAttempt.error } : {}),
      ...(memberAttempt.failure !== undefined ? { failure: memberAttempt.failure } : {}),
      ...(memberAttempt.skip !== undefined ? { skip: memberAttempt.skip } : {}),
      secondaryErrors: memberAttempt.secondaryErrors,
    });
    record.artifacts.push(...memberAttempt.artifacts);
    if (memberAttempt.environment !== undefined) record.environment = memberAttempt.environment;
    if (isFailedStatus(memberAttempt.status)) skipRemaining = predecessorFailed(member);
    const teardownFailure = await host.realms.leaveFinished(realm, members.slice(memberIndex + 1));
    if (teardownFailure !== undefined) {
      hookFailure = teardownFailure;
      skipRemaining ??= { cause: 'hook-failed', reason: teardownFailure.message };
    }
  }
  const finalFailure = await host.realms.leave(realm);
  hookFailure ??= finalFailure;
  const failedMember = memberRecords.find(isFailedMember);
  if (host.interruptSignal.aborted) {
    record.status = 'interrupted';
  } else if (failedMember === undefined && hookFailure !== undefined) {
    record.status = 'failed';
    record.error = hookFailure;
  } else if (failedMember === undefined) {
    record.status = 'passed';
  } else {
    record.status = failedMember.status;
    if (failedMember.error !== undefined) record.error = failedMember.error;
    if (hookFailure !== undefined) record.secondaryErrors.push(hookFailure);
  }
  await host.engine.closeSession(shared.session, { video: videoDisposition(recordings.video, record.status) }, artifacts.sink, (cause) => {
    record.cleanup = 'failed';
    record.secondaryErrors.push(serializeError(classifyError(cause), { phase: 'cleanup' }));
  });
  await artifacts.settle();
  record.durationMs = Date.now() - startedMs;
  return finishedSerialAttempt(record, memberRecords.some(memberRan));
}

function endBeforeMembers(
  record: SerialAttemptRecord,
  members: readonly TestTargetPair[],
  error: SerializedError,
  interruptSignal: AbortSignal,
): void {
  record.error = error;
  if (interruptSignal.aborted) {
    record.status = 'interrupted';
    const skip = interruptedMemberSkip(interruptSignal);
    members.forEach((member, memberIndex) => record.members.push(skippedMember(record.id, memberIndex, member.test.id, skip)));
    return;
  }
  record.status = 'failed';
  members.forEach((member, memberIndex) => {
    record.members.push(
      memberIndex === 0
        ? memberFailedWith(record, 0, member.test.id, error, 'failed')
        : skippedMember(record.id, memberIndex, member.test.id, predecessorFailed(members[0])),
    );
  });
}

function memberFailedWith(
  record: SerialAttemptRecord,
  index: number,
  testId: string,
  error: SerializedError,
  status: 'failed' | 'timed-out',
): SerialMemberRecord {
  return {
    id: `${record.id}:member:${index}`,
    index,
    testId,
    status,
    startedAt: record.startedAt,
    durationMs: 0,
    steps: [],
    error,
    secondaryErrors: [],
  };
}

function isFailedMember(member: SerialMemberRecord): member is SerialMemberRecord & { status: FailedStatus } {
  return isFailedStatus(member.status);
}

function interruptedMemberSkip(interruptSignal: AbortSignal): SkipInfo {
  return interruptedSkip(interruptSignal, {
    cause: 'infrastructure-unavailable',
    reason: 'run interrupted during this group attempt',
  });
}

function predecessorFailed(member: TestTargetPair | undefined): SkipInfo {
  return {
    cause: 'serial-predecessor-failed',
    reason: member === undefined ? 'a member failed in this group attempt' : `"${member.test.title}" failed in this group attempt`,
  };
}

function skippedMember(
  attemptId: string,
  index: number,
  testId: string,
  skip: SkipInfo,
): SerialMemberRecord {
  return {
    id: `${attemptId}:member:${index}`,
    index,
    testId,
    status: 'skipped',
    startedAt: timestamp(),
    durationMs: 0,
    steps: [],
    skip,
    secondaryErrors: [],
  };
}

function serialTitlePath(test: CollectedTest): string[] {
  const titles = groupTitles(test.serialRoot);
  return titles.length === 0 ? [test.title] : titles;
}
