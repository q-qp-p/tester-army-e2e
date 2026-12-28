interface ReportEvent {
  readonly kind: string;
  readonly durationMs: number;
  readonly count?: number;
  readonly bytes?: number;
}

interface ReportStep {
  readonly kind: string;
  readonly api: string;
  readonly label?: string;
  readonly status: string;
  readonly durationMs: number;
  readonly error?: { readonly code?: string };
  readonly cache?: { readonly mode: string; readonly reason?: string };
  readonly metrics?: { readonly modelCalls: number };
  readonly events?: readonly ReportEvent[];
}

interface ReportAttempt {
  readonly status: string;
  readonly durationMs: number;
  readonly error?: { readonly code?: string };
  readonly steps?: readonly ReportStep[];
  readonly members?: readonly { readonly status: string; readonly skip?: { readonly cause?: string }; readonly steps: readonly ReportStep[] }[];
}

interface ReportCase {
  readonly file: string;
  readonly titlePath: readonly string[];
  readonly targetId: string;
  readonly agent: string;
  readonly repeat: number;
  readonly status: string;
  readonly serialGroupId?: string;
  readonly skip?: { readonly cause?: string };
  readonly attempts: readonly ReportAttempt[];
}

export interface ReportDocument {
  readonly run: {
    readonly exitCode: number;
    readonly results: readonly ReportCase[];
    readonly serialGroups: readonly ReportCase[];
    readonly usage: { readonly modelTokens?: number };
  };
}

interface CaseSample {
  readonly durationMs: number;
  readonly signature: string;
  readonly timings: Readonly<Record<string, number>>;
}

export interface Sample {
  readonly exitCode: number;
  readonly wallMs: number;
  readonly counters: Readonly<Record<string, number>>;
  readonly cases: ReadonlyMap<string, CaseSample>;
}

function caseKey(entry: ReportCase): string {
  const variant = [entry.targetId, entry.agent === 'default' ? undefined : entry.agent, entry.repeat > 0 ? `repeat ${entry.repeat}` : undefined]
    .filter((part) => part !== undefined)
    .join(', ');
  return `${entry.file} › ${entry.titlePath.join(' › ')} (${variant})`;
}

function stepsOf(attempt: ReportAttempt): readonly ReportStep[] {
  return attempt.steps ?? attempt.members?.flatMap((member) => member.steps) ?? [];
}

function stepLine(step: ReportStep): string {
  const parts = [step.kind, step.api, JSON.stringify(step.label ?? ''), step.status];
  if (step.error?.code !== undefined) parts.push(step.error.code);
  if (step.cache !== undefined) parts.push(`cache:${step.cache.mode}${step.cache.reason === undefined ? '' : `:${step.cache.reason}`}`);
  return parts.join(' ');
}

function add(into: Record<string, number>, key: string, value: number): void {
  into[key] = (into[key] ?? 0) + value;
}

export function sampleFromReport(report: ReportDocument, wallMs: number): Sample {
  const counters: Record<string, number> = {};
  const cases = new Map<string, CaseSample>();
  const entries = [...report.run.results.filter((entry) => entry.serialGroupId === undefined), ...report.run.serialGroups];
  for (const entry of entries) {
    if (entry.attempts.length === 0 && entry.status !== 'skipped') continue;
    add(counters, `tests ${entry.status}`, 1);
    add(counters, 'attempts', entry.attempts.length);
    const timings: Record<string, number> = {};
    let durationMs = 0;
    const lines = [`status ${entry.status}${entry.skip?.cause === undefined ? '' : ` (${entry.skip.cause})`}`, `attempts ${entry.attempts.length}`];
    entry.attempts.forEach((attempt, index) => {
      durationMs += attempt.durationMs;
      lines.push(`attempt ${index + 1} ${attempt.status}${attempt.error?.code === undefined ? '' : ` ${attempt.error.code}`}`);
      attempt.members?.forEach((member, memberIndex) =>
        lines.push(`  member ${memberIndex + 1} ${member.status}${member.skip?.cause === undefined ? '' : ` (${member.skip.cause})`}`));
      for (const step of stepsOf(attempt)) {
        lines.push(`  ${stepLine(step)}`);
        add(counters, 'steps', 1);
        add(timings, `step ${step.api}`, step.durationMs);
        if (step.cache !== undefined) add(counters, `cache ${step.cache.mode}`, 1);
        if (step.metrics !== undefined) add(counters, 'model calls', step.metrics.modelCalls);
        for (const event of step.events ?? []) {
          add(counters, `events ${event.kind}`, 1);
          if (event.kind === 'observation') {
            add(timings, 'observe (events)', event.durationMs);
            add(counters, 'observed nodes', event.count ?? 0);
            add(counters, 'observed bytes', event.bytes ?? 0);
          } else if (event.kind === 'engine') {
            add(timings, 'action (events)', event.durationMs);
          } else if (event.kind === 'model') {
            add(timings, 'model (events)', event.durationMs);
          }
        }
      }
    });
    cases.set(caseKey(entry), { durationMs, signature: lines.join('\n'), timings });
  }
  add(counters, 'run exit code', report.run.exitCode);
  add(counters, 'model tokens', report.run.usage.modelTokens ?? 0);
  return { exitCode: report.run.exitCode, wallMs, counters, cases };
}
