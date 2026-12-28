import path from 'node:path';
import { recordedText, sanitizeRecordedText } from '@e2e-dev/core/lib/internal/errors';
import { builtinFile } from './builtin-id.ts';
import type { Reporter } from '../run-types.ts';
import type { Report1Document, ReportError, ReportResult, ReportSerialGroup, ReportStep } from './build.ts';
import { repeatSuffix } from './format.ts';
import { failedStepOf } from './failure-text.ts';
import { attachmentBase, errorBody as junitErrorBody, skippedMessage } from './junit.ts';
import { listedInCi, outcome, type AttemptView, type OwnedArtifact } from './outcome.ts';

const SPEC_VERSION = '0.3.0';

const EXTRA = 'e2e-inc.e2e';

type CtrfStatus = 'passed' | 'failed' | 'skipped' | 'pending' | 'other';
type Extra = Record<string, unknown>;

interface CtrfAttachment {
  name: string;
  contentType: string;
  path: string;
  extra: Extra;
}

interface CtrfStep {
  name: string;
  status: CtrfStatus;
  extra: Extra;
}

interface CtrfRetryAttempt {
  attempt: number;
  attemptId?: string;
  status: CtrfStatus;
  duration: number;
  start?: number;
  stop?: number;
  message?: string;
  trace?: string;
  attachments?: CtrfAttachment[];
  extra: Extra;
}

interface CtrfTest {
  testId: string;
  attemptId?: string;
  name: string;
  status: CtrfStatus;
  rawStatus: string;
  duration: number;
  start?: number;
  stop?: number;
  suite: string[];
  message?: string;
  trace?: string;
  line: number;
  tags: string[];
  labels: Record<string, string | number>;
  type: string;
  filePath: string;
  retries?: number;
  retryAttempts?: CtrfRetryAttempt[];
  flaky?: boolean;
  attachments?: CtrfAttachment[];
  steps?: CtrfStep[];
  extra?: Extra;
}

interface CtrfSummary {
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  pending: number;
  other: number;
  flaky: number;
  suites: number;
  start: number;
  stop: number;
  duration?: number;
}

interface CtrfDocument {
  reportFormat: 'CTRF';
  specVersion: string;
  reportId: string;
  timestamp: string;
  generatedBy: string;
  results: {
    tool: { name: string; version: string };
    summary: CtrfSummary;
    tests: CtrfTest[];
    environment: Record<string, string>;
    errors?: { message: string; extra: Extra }[];
  };
  extra: Extra;
}

export interface CtrfReportOptions {
  readonly artifactsDir?: string | undefined;
  readonly redact?: ((text: string) => string) | undefined;
}

type Clean = (text: string) => string;

function errorBody(clean: Clean, error: ReportError, actor?: string): string {
  return clean(junitErrorBody(error, actor));
}

function ctrfStatus(status: ReportResult['status'] | AttemptView['status'] | ReportStep['status']): CtrfStatus {
  switch (status) {
    case 'passed':
    case 'flaky':
      return 'passed';
    case 'failed':
    case 'timed-out':
      return 'failed';
    case 'skipped':
      return 'skipped';
    case 'interrupted':
    case 'blocked':
    case 'cancelled':
      return 'other';
  }
}

function epoch(timestamp: string | undefined): number | undefined {
  if (timestamp === undefined) return undefined;
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? undefined : ms;
}

function attachmentPath(artifact: OwnedArtifact['artifact'], options: CtrfReportOptions): string | undefined {
  if (artifact.url !== undefined) return artifact.url;
  if (artifact.ref !== undefined && /^https?:\/\//i.test(artifact.ref)) return artifact.ref;
  if (artifact.path === undefined || options.artifactsDir === undefined) return undefined;
  return path.posix.join(options.artifactsDir, artifact.path);
}

function attachments(view: AttemptView, options: CtrfReportOptions, clean: Clean): CtrfAttachment[] {
  const out: CtrfAttachment[] = [];
  for (const { artifact, shared } of view.owned) {
    if (artifact.kind === 'download') continue;
    const where = attachmentPath(artifact, options);
    if (where === undefined || clean(where) !== where) continue;
    out.push({
      name: clean(`${artifact.kind}-${artifact.id}`),
      contentType: clean(artifact.mediaType),
      path: where,
      extra: { [EXTRA]: { kind: artifact.kind, redaction: artifact.redaction, ...(shared ? { scope: 'serial-group' } : {}) } },
    });
  }
  return out;
}

function stepName(step: ReportStep, clean: Clean): string {
  return clean(step.label === '' ? step.api : `${step.api} ${step.label}`);
}

function renderStep(step: ReportStep, clean: Clean): CtrfStep {
  return {
    name: stepName(step, clean),
    status: ctrfStatus(step.status),
    extra: {
      [EXTRA]: {
        status: step.status,
        kind: step.kind,
        durationMs: step.durationMs,
        ...(step.actor === undefined ? {} : { actor: clean(step.actor) }),
        ...(step.parent === undefined ? {} : { parent: step.parent }),
        ...(step.error === undefined ? {} : { code: clean(step.error.code) }),
        ...(step.cache === undefined ? {} : { cache: step.cache.mode }),
        ...(step.explanation === undefined ? {} : { explanation: clean(step.explanation) }),
      },
    },
  };
}

function failedStepActor(view: AttemptView): string | undefined {
  return failedStepOf(view)?.step.actor;
}

function endedOnError(status: AttemptView['status']): boolean {
  return status === 'failed' || status === 'timed-out' || status === 'interrupted';
}

function attemptFields(view: AttemptView, clean: Clean): { attemptId?: string; start?: number; stop?: number; duration: number } {
  const start = epoch(view.startedAt);
  return {
    ...(view.id === undefined ? {} : { attemptId: clean(view.id) }),
    ...(start === undefined ? {} : { start, stop: start + view.durationMs }),
    duration: view.durationMs,
  };
}

function renderRetryAttempt(view: AttemptView, number: number, options: CtrfReportOptions, clean: Clean): CtrfRetryAttempt {
  const files = attachments(view, options, clean);
  const error = endedOnError(view.status) ? view.error : undefined;
  return {
    attempt: number,
    status: ctrfStatus(view.status),
    ...attemptFields(view, clean),
    ...(error === undefined ? {} : { message: clean(error.message), trace: errorBody(clean, error, failedStepActor(view)) }),
    ...(files.length === 0 ? {} : { attachments: files }),
    extra: { [EXTRA]: { status: view.status } },
  };
}

function representedAttempts(views: readonly AttemptView[], verdict: AttemptView): { before: AttemptView[]; represented: AttemptView | undefined; after: number } {
  const at = views.indexOf(verdict);
  if (at === -1) return { before: [], represented: undefined, after: 0 };
  return {
    before: views.slice(0, at).filter((view) => view.ran),
    represented: verdict.ran ? verdict : undefined,
    after: views.slice(at + 1).filter((view) => view.ran).length,
  };
}

function resultMessage(result: ReportResult, status: CtrfStatus, final: AttemptView, represented: AttemptView | undefined): string | undefined {
  if (result.status === 'skipped') return skippedMessage(result);
  if (result.status === 'interrupted') return `interrupted: ${final.error?.message ?? 'the run was stopped'}`;
  if (status === 'failed') return represented?.error?.message ?? result.status;
  return undefined;
}

function setupHistory(result: ReportResult): ReportResult {
  if (result.kind !== 'setup' || result.attempts[0]?.shard === undefined) return result;
  let start = 0;
  for (const [index, attempt] of result.attempts.entries()) {
    if (attempt.shard === result.attempts[index + 1]?.shard) continue;
    const attempts = result.attempts.slice(start, index + 1);
    const last = attempts.findLast(({ status }) => status !== 'interrupted')?.status ?? 'interrupted';
    const flaky = last === 'passed' && attempts.some(({ status }) => status === 'failed' || status === 'timed-out');
    if ((flaky ? 'flaky' : last) === result.status) return { ...result, attempts };
    start = index + 1;
  }
  return { ...result, attempts: [] };
}

function renderResult(result: ReportResult, groups: ReadonlyMap<string, ReportSerialGroup>, options: CtrfReportOptions, clean: Clean): CtrfTest {
  const view = outcome(setupHistory(result), groups);
  const { before, represented, after } = representedAttempts(view.attempts, view.verdict);
  const agent = result.agent === 'default' ? '' : ` [${result.agent}]`;
  const status = ctrfStatus(result.status);
  const flaky =
    result.serialGroupId === undefined
      ? result.status === 'flaky'
      : represented?.status === 'passed' && before.some((attempt) => attempt.status === 'failed' || attempt.status === 'timed-out');
  const expected = result.attempts.find((attempt) => attempt.id === represented?.id)?.expectedFailure;
  const error = represented?.error;
  const reason = resultMessage(result, status, view.final, represented);
  const message = reason === undefined ? undefined : clean(reason);
  const files = represented === undefined ? [] : attachments(represented, options, clean);
  const steps = represented?.steps ?? [];
  const extra = {
    ...(status === 'failed' && error !== undefined && error.category !== 'test' ? { errorCategory: error.category } : {}),
    ...(expected === undefined ? {} : { expectedFailure: { reason: clean(expected.reason), ...(expected.error === undefined ? {} : { code: clean(expected.error.code), message: clean(expected.error.message) }) } }),
    ...(after === 0 ? {} : { cutAttempts: after }),
    ...(result.skip === undefined ? {} : { skipCause: result.skip.cause }),
  };
  return {
    testId: clean(result.id),
    name: clean(`${result.file} > ${result.titlePath.join(' > ')}${repeatSuffix(result.repeat)} [${result.targetId}]${agent}`),
    status,
    rawStatus: result.status,
    ...(represented === undefined ? { duration: 0 } : attemptFields(represented, clean)),
    suite: [result.file, ...result.titlePath.slice(0, -1)].map(clean),
    ...(message === undefined ? {} : { message }),
    ...(status === 'failed' && error !== undefined && represented !== undefined ? { trace: errorBody(clean, error, failedStepActor(represented)) } : {}),
    line: result.source.line,
    tags: result.tags.map(clean),
    labels: {
      target: clean(result.targetId),
      platform: clean(result.platform),
      agent: clean(result.agent),
      repeat: result.repeat,
    },
    type: result.kind === 'setup' ? 'setup' : 'e2e',
    filePath: clean(result.source.file),
    ...(before.length === 0 ? {} : { retries: before.length, retryAttempts: before.map((attempt, index) => renderRetryAttempt(attempt, index + 1, options, clean)) }),
    ...(flaky ? { flaky: true } : {}),
    ...(files.length === 0 ? {} : { attachments: files }),
    ...(steps.length === 0 ? {} : { steps: steps.map((step) => renderStep(step, clean)) }),
    ...(Object.keys(extra).length === 0 ? {} : { extra: { [EXTRA]: extra } }),
  };
}

function osFields(os: string, clean: Clean): Record<string, string> {
  const text = clean(os);
  const space = text.indexOf(' ');
  if (space === -1) return { osPlatform: text };
  return { osPlatform: text.slice(0, space), osRelease: text.slice(space + 1) };
}

export function renderCtrfReport(report: Report1Document, options: CtrfReportOptions = {}): string {
  const { run } = report;
  const { redact } = options;
  const clean: Clean = redact === undefined ? sanitizeRecordedText : (text) => recordedText(text, redact);
  const groups = new Map(run.serialGroups.map((group) => [group.id, group]));
  const tests: CtrfTest[] = [];
  for (const result of run.results) {
    if (listedInCi(result)) tests.push(renderResult(result, groups, options, clean));
  }
  const count = (status: CtrfStatus): number => tests.filter((test) => test.status === status).length;
  const start = epoch(run.startedAt) ?? 0;
  const stop = epoch(run.finishedAt) ?? start;
  const document: CtrfDocument = {
    reportFormat: 'CTRF',
    specVersion: SPEC_VERSION,
    reportId: run.id,
    timestamp: run.finishedAt,
    generatedBy: 'e2e',
    results: {
      tool: { name: 'e2e', version: clean(run.runner.version) },
      summary: {
        tests: tests.length,
        passed: count('passed'),
        failed: count('failed'),
        skipped: count('skipped'),
        pending: count('pending'),
        other: count('other'),
        flaky: tests.filter((test) => test.flaky === true).length,
        suites: new Set(tests.map((test) => test.suite[0])).size,
        start,
        stop,
        ...(run.durationMs === undefined ? {} : { duration: run.durationMs }),
      },
      tests,
      environment: {
        ...(run.git === undefined ? {} : { commit: clean(run.git.commit), ...(run.git.branch === undefined ? {} : { branchName: clean(run.git.branch) }) }),
        ...osFields(run.environment.os, clean),
      },
      ...(run.errors.length === 0
        ? {}
        : {
            errors: run.errors.map((error) => ({
              message: errorBody(clean, error),
              extra: { [EXTRA]: { code: clean(error.code), category: error.category, ...(error.phase === undefined ? {} : { phase: error.phase }) } },
            })),
          }),
    },
    extra: {
      [EXTRA]: {
        runId: run.id,
        status: run.status,
        exitCode: run.exitCode,
        projectDigest: run.project.digest,
        usage: {
          modelTokens: run.usage.modelTokens,
          ...(run.usage.modelCachedTokens === undefined ? {} : { modelCachedTokens: run.usage.modelCachedTokens }),
          ...(run.usage.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: run.usage.estimatedCostUsd }),
        },
      },
    },
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** Options of the built-in `ctrf` reporter. */
export interface CtrfReporterOptions {
  /** Where the JSON goes, from the project root; `ctrf.json` in the output directory by default. */
  readonly outputFile?: string;
}

/**
 * The built-in `ctrf` reporter: the report in the Common Test Report Format
 * in `ctrf.json` beside `report.json`, for any CTRF consumer. Writes nothing
 * when the report itself was not written.
 */
export function ctrf(options: CtrfReporterOptions = {}): Reporter {
  return builtinFile('ctrf', (run) => ({
    path: options.outputFile ?? path.join(run.outputDir, 'ctrf.json'),
    content: renderCtrfReport(run.report, { artifactsDir: attachmentBase(run), redact: (text) => run.redact(text) }),
    label: 'CTRF',
  }));
}
