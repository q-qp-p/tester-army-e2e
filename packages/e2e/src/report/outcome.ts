import type { SkipInfo } from '../run/records.ts';
import type { FailureEvidence } from '../run/records.ts';
import { isFailedStatus, memberRan } from '../run/records.ts';
import type { AppLogRecord } from '@e2e-dev/core/lib/run/steps';
import { isCutSerialRetry } from '../run/retry.ts';
import type { ReportError, ReportResult, ReportSerialGroup, ReportStep } from './build.ts';

type ReportArtifact = ReportResult['attempts'][number]['artifacts'][number];
type ReportSerialAttempt = ReportSerialGroup['attempts'][number];

export function isAppLogArtifact(artifact: Pick<ReportArtifact, 'kind' | 'mediaType'>): boolean {
  return artifact.kind === 'log' && artifact.mediaType === 'application/x-ndjson';
}

export interface OwnedArtifact {
  readonly artifact: ReportArtifact;
  readonly shared: boolean;
}

export interface AttemptView {
  readonly id: string | undefined;
  readonly startedAt: string | undefined;
  readonly ran: boolean;
  readonly status: ReportResult['attempts'][number]['status'] | 'skipped';
  readonly durationMs: number;
  readonly cut: boolean;
  readonly error: ReportError | undefined;
  readonly steps: readonly ReportStep[];
  readonly appLog: readonly AppLogRecord[];
  readonly failure: FailureEvidence | undefined;
  readonly artifacts: readonly ReportArtifact[];
  readonly owned: readonly OwnedArtifact[];
  readonly secondaryErrors: readonly ReportError[];
  readonly environment?: Readonly<Record<string, string>> | undefined;
  readonly skip: SkipInfo | undefined;
}

export interface Outcome {
  readonly durationMs: number;
  readonly final: AttemptView;
  readonly verdict: AttemptView;
  readonly lastFailed: AttemptView | undefined;
  readonly attempts: readonly AttemptView[];
  readonly failedAttempts: number;
}

export function listedInCi(result: ReportResult): boolean {
  return result.selected !== false || result.skip?.filter !== undefined;
}

const NO_ATTEMPT: AttemptView = { id: undefined, startedAt: undefined, ran: false, owned: [], status: 'skipped', durationMs: 0, cut: false, error: undefined, steps: [], appLog: [], failure: undefined, artifacts: [], secondaryErrors: [], skip: undefined };

export function outcome(result: ReportResult, groups: ReadonlyMap<string, ReportSerialGroup>): Outcome {
  const views = attemptViews(result, groups);
  const failures = views.slice(0, -1).filter((view) => view.ran && isFailedStatus(view.status));
  const final = views.at(-1) ?? NO_ATTEMPT;
  const verdict = views.findLast((view) => !view.cut && reachedVerdict(result.status, view.status)) ?? final;
  return {
    durationMs: verdict.durationMs,
    final,
    verdict,
    lastFailed: failures.at(-1),
    attempts: views,
    failedAttempts: failures.length,
  };
}

function attemptViews(result: ReportResult, groups: ReadonlyMap<string, ReportSerialGroup>): AttemptView[] {
  if (result.serialGroupId === undefined) {
    return result.attempts.map((attempt) => ({
      id: attempt.id,
      startedAt: attempt.startedAt,
      ran: true,
      get owned(): readonly OwnedArtifact[] {
        return attempt.artifacts.map((artifact) => ({ artifact, shared: false }));
      },
      status: attempt.status,
      durationMs: attempt.durationMs,
      cut: false,
      error: attempt.error,
      steps: attempt.steps,
      appLog: attempt.appLog ?? [],
      failure: attempt.failure,
      artifacts: attempt.artifacts,
      secondaryErrors: attempt.secondaryErrors,
      environment: attempt.environment,
      skip: attempt.skip,
    }));
  }
  const attempts = groups.get(result.serialGroupId)?.attempts ?? [];
  return attempts.map((attempt, index) => {
    const member = attempt.members.find((candidate) => candidate.testId === result.testId);
    const hideGroupError = member?.status === 'passed' || (member?.status === 'skipped' && member.skip?.cause !== 'hook-failed');
    const ran = member !== undefined && memberRan(member) && (!attempt.cutRetry || attempt.status === 'interrupted');
    return {
      id: member?.id,
      startedAt: member?.startedAt,
      ran,
      get owned(): readonly OwnedArtifact[] {
        return ran ? memberArtifacts(attempt, result.testId) : [];
      },
      status: member?.status ?? attempt.status,
      durationMs: member?.durationMs ?? 0,
      cut: attempt.cutRetry ?? isCutSerialRetry(attempt.status, index, true),
      error: member?.error ?? (hideGroupError ? undefined : attempt.error),
      steps: member?.steps ?? [],
      appLog: member?.appLog ?? [],
      failure: member?.failure,
      artifacts: attempt.artifacts,
      secondaryErrors: [...(member?.secondaryErrors ?? []), ...attempt.secondaryErrors],
      environment: attempt.environment,
      skip: member?.skip,
    };
  });
}

const OWNERS = new WeakMap<ReportSerialAttempt, ReadonlyMap<string, ReadonlySet<string>>>();

function ownersOf(attempt: ReportSerialAttempt): ReadonlyMap<string, ReadonlySet<string>> {
  const cached = OWNERS.get(attempt);
  if (cached !== undefined) return cached;
  const owners = new Map<string, Set<string>>();
  const name = (id: string, testId: string): void => {
    const set = owners.get(id) ?? new Set<string>();
    set.add(testId);
    owners.set(id, set);
  };
  const stepOwner = new Map<string, string>();
  for (const member of attempt.members) {
    for (const step of member.steps) {
      stepOwner.set(step.id, member.testId);
      for (const id of step.artifacts) name(id, member.testId);
    }
    for (const id of [member.failure?.screenshot, member.failure?.screen]) if (id !== undefined) name(id, member.testId);
  }
  for (const artifact of attempt.artifacts) {
    const owner = artifact.producer.kind === 'step' ? stepOwner.get(artifact.producer.stepId) : undefined;
    if (owner !== undefined) name(artifact.id, owner);
    const logged = isAppLogArtifact(artifact) ? attempt.members.find((member) => artifact.id.startsWith(`${member.id}:artifact:`)) : undefined;
    if (logged !== undefined) name(artifact.id, logged.testId);
  }
  OWNERS.set(attempt, owners);
  return owners;
}

function memberArtifacts(attempt: ReportSerialAttempt, testId: string): OwnedArtifact[] {
  const owners = ownersOf(attempt);
  const owned: OwnedArtifact[] = [];
  for (const artifact of attempt.artifacts) {
    const named = owners.get(artifact.id);
    if (named === undefined) owned.push({ artifact, shared: true });
    else if (named.has(testId)) owned.push({ artifact, shared: false });
  }
  return owned;
}

function reachedVerdict(result: ReportResult['status'], attempt: AttemptView['status']): boolean {
  if (result === 'failed' || result === 'timed-out') return attempt === 'failed' || attempt === 'timed-out';
  return attempt === result;
}
