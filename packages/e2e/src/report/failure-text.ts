import path from 'node:path';
import { modelLabel } from '@e2e-dev/core/lib/config/agent';
import { collapseText } from '@e2e-dev/core/lib/internal/text';
import { isLoopbackHost } from '@e2e-dev/core/lib/internal/urls';
import type { AppLogSource } from '@e2e-dev/core/lib/engine/surface';
import type { AppLogRecord, StepCacheInfo, StepCacheRecord, StepEvent, StepTurn } from '@e2e-dev/core/lib/run/steps';
import type { Report1Document, ReportError, ReportResult, ReportSource, ReportStep } from './build.ts';
import { cell, code, formatDuration, link, MAX_CELL_CHARS, MAX_ID_CHARS, MAX_LABEL_CHARS, MAX_PATH_CHARS, MAX_TITLE_CHARS, plural } from './markdown-text.ts';
import { ellipsize, repeatSuffix, STATUS_WORD, withActor } from './format.ts';
import { isAppLogArtifact, type AttemptView, type Outcome } from './outcome.ts';

type ReportArtifact = ReportResult['attempts'][number]['artifacts'][number];

export const MAX_DETAIL_CHARS = 600;
const MAX_SUMMARY_TURNS = 3;
const MAX_SCREEN_CHARS = 24_000;
const MAX_SUMMARY_CANDIDATES = 3;

export interface TracePageOptions {
  readonly sourceUrl?: ((file: string, line: number) => string) | undefined;
  readonly artifactsUrl?: string | undefined;
  readonly artifactsDir?: string | undefined;
  readonly pageDir?: string | undefined;
  readonly readArtifact?: ((reportPath: string) => string | undefined) | undefined;
  readonly cacheDir?: string | undefined;
  readonly running?: boolean | undefined;
}

export interface TracePageReport {
  readonly run: Pick<Report1Document['run'], 'id' | 'runner' | 'targets'>;
}

export function detailLines(error: ReportError | undefined): string[] {
  const details = error?.details;
  if (details === undefined) return [];
  const lines: string[] = [];
  const { expected, observed, matches, role, name, testId, waitedMs } = details;
  const matched = matches === undefined ? undefined : `${matches} ${matches === 1 ? 'match' : 'matches'}`;
  if (expected !== undefined) lines.push(`Expected: ${cell(expected, MAX_DETAIL_CHARS)}`);
  if (observed !== undefined) lines.push(`Observed: ${cell(observed, MAX_DETAIL_CHARS)}${matched === undefined ? '' : ` (${matched})`}`);
  else if (matched !== undefined) lines.push(`Matched: ${matched}`);
  const asked = [
    ...(role === undefined ? [] : [cell(role, MAX_ID_CHARS)]),
    ...(name === undefined ? [] : [`"${cell(name, MAX_LABEL_CHARS)}"`]),
    ...(testId === undefined ? [] : [`test id "${cell(testId, MAX_LABEL_CHARS)}"`]),
  ];
  if (asked.length > 0) lines.push(`Asked for: ${asked.join(' ')}`);
  if (waitedMs !== undefined && waitedMs > 0) lines.push(`Waited: ${formatDuration(waitedMs)}`);
  return lines;
}

export function stepLabel(step: ReportStep, max = MAX_LABEL_CHARS): string {
  if (step.label === '') return '';
  return hasAuthoredLabel(step) ? `"${cell(step.label, max)}"` : code(step.label, max);
}

export function hasAuthoredLabel(step: Pick<ReportStep, 'kind'>): boolean {
  return step.kind === 'agent' || step.kind === 'step';
}

export function nestingMarks(steps: readonly { readonly index: number; readonly parent?: number | undefined }[]): (step: { readonly index: number }) => string {
  const depths = new Map<number, number>();
  for (const step of steps) depths.set(step.index, step.parent === undefined ? 0 : (depths.get(step.parent) ?? 0) + 1);
  return (step) => '↳ '.repeat(depths.get(step.index) ?? 0);
}

function screenUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return isLoopbackHost(parsed.hostname) ? `${parsed.pathname}${parsed.search}${parsed.hash}` : url;
  } catch {
    return url;
  }
}

export function toldAttempt(result: ReportResult, final: Outcome): AttemptView {
  if (result.status === 'flaky') return final.lastFailed ?? final.final;
  return final.verdict;
}

function flakyLine(final: Outcome): string {
  if (final.failedAttempts === 0) return 'Its serial group passed on a retry; this test failed in none of its own attempts.  ';
  return `Passed after ${plural(final.failedAttempts, 'failed attempt')}; this page tells the last failure.  `;
}

export type FailedStep = ReportStep & { readonly status: Exclude<ReportStep['status'], 'passed'> };

export function failedStepOf(attempt: { readonly steps: readonly ReportStep[]; readonly error?: ReportError | undefined }): { index: number; step: FailedStep } | undefined {
  const error = attempt.error;
  if (error === undefined) return undefined;
  const phase = error.phase;
  const candidates = attempt.steps.flatMap((step, index) =>
    step.status !== 'passed' && (phase === undefined || (step.phase ?? 'body') === phase) ? [{ index, step: step as FailedStep }] : [],
  );
  const alike = candidates.filter(({ step }) => step.error?.code === error.code);
  const line = error.source;
  if (line !== undefined && alike.length > 0) {
    return alike.findLast(({ step }) => step.error?.source?.file === line.file && step.error.source.line === line.line);
  }
  return alike.at(-1) ?? candidates.findLast(({ step }) => step.status === 'cancelled');
}

export function attemptsLine(result: ReportResult, final: Outcome): string | undefined {
  const failed = final.attempts
    .filter((attempt) => attempt.ran && attempt.status !== 'passed' && attempt.status !== 'skipped' && attempt.status !== 'interrupted' && (attempt.error !== undefined || attempt.steps.length > 0))
    .map((attempt) => ({
      code: cell(attempt.error?.code ?? attempt.status, 128),
      step: failedStepOf(attempt)?.index,
    }));
  const [first] = failed;
  if (first === undefined || final.attempts.length < 2 || failed.length < 2) return undefined;
  const where = (step: number | undefined): string => (step === undefined ? '' : ` at step ${step + 1}`);
  const allAttempts = failed.length === 2 ? 'both attempts' : `all ${failed.length} attempts`;
  const count = failed.length === final.attempts.length ? allAttempts : plural(failed.length, 'attempt');
  const runs: { code: string; step: number | undefined; count: number }[] = [];
  for (const attempt of failed) {
    const last = runs.at(-1);
    if (last !== undefined && last.code === attempt.code && last.step === attempt.step) last.count += 1;
    else runs.push({ ...attempt, count: 1 });
  }
  if (runs.length === 1) {
    return `Failed the same way on ${count}: **${first.code}**${where(first.step)}.${result.status === 'flaky' ? ' The retry that passed is the exception.' : ''}`;
  }
  const told = runs.map((run, index) => {
    const named = index === 0 || run.code !== runs[index - 1]?.code;
    const place = `${named ? `**${run.code}**` : ''}${where(run.step)}`.trimStart();
    return run.count === 1 ? place : `${place} (${run.count} times)`;
  });
  return `Failed on ${count}: ${told.join(', then ')}.`;
}

export function failureSource(result: ReportResult, told: AttemptView): ReportSource {
  const fromError = told.error?.source;
  if (fromError !== undefined) return fromError;
  const step = failedStepOf(told)?.step;
  if (step !== undefined && step.source.file !== 'unknown') return step.source;
  return result.source;
}

export function sourceText(source: ReportSource, sourceUrl: TracePageOptions['sourceUrl']): string {
  const text = `${source.file}:${source.line}`;
  return sourceUrl === undefined ? code(text) : link(cell(text), sourceUrl(source.file, source.line));
}

function turnLine(turn: StepTurn, max = MAX_DETAIL_CHARS): string {
  const calls = turn.calls.length === 0 ? 'no tool call' : turn.calls.map((call) => code(call, MAX_LABEL_CHARS * 2)).join(', ');
  const outcome = turn.outcome.split('\n').find((line) => line.trim() !== '') ?? '';
  return `Turn ${turn.index}: ${calls}${outcome === '' ? '' : ` → ${cell(outcome, max)}`}`;
}

export function lastTurnLines(step: ReportStep | undefined): string[] {
  const turns = step?.turns?.filter((turn) => !(turn.calls.length > 0 && turn.calls.every((call) => call.startsWith('complete_step('))));
  if (turns === undefined) return [];
  return turns.slice(-MAX_SUMMARY_TURNS).map((turn) => turnLine(turn, 160));
}

export function screenLines(told: AttemptView): string[] {
  const failure = told.failure;
  if (failure === undefined) return [];
  const lines: string[] = [];
  if (failure.url !== undefined) lines.push(`Screen: ${code(screenUrl(failure.url), MAX_PATH_CHARS)}`);
  const candidates = failure.candidates ?? [];
  if (candidates.length > 0) {
    const shown = candidates.slice(0, MAX_SUMMARY_CANDIDATES).map((line) => code(line, MAX_CELL_CHARS));
    if (candidates.length > shown.length) shown.push(`and ${candidates.length - shown.length} more`);
    lines.push(`Closest to the locator: ${shown.join(', ')}`);
  }
  return lines;
}

const MAX_SUMMARY_APP_ERRORS = 3;

export interface AppErrors {
  readonly count: number;
  readonly shown: readonly { readonly label: string; readonly text: string }[];
  readonly more: string | undefined;
}

export function appErrorsOf(appLog: readonly AppLogRecord[]): AppErrors {
  const errors = appLog.filter((entry) => entry.level === 'error').toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const shown = errors.slice(0, MAX_SUMMARY_APP_ERRORS).map((entry) => ({ label: `${APP_SOURCE_TEXT[entry.source]} error`, text: shortenLoopback(entry.text) }));
  const left = errors.length - shown.length;
  return { count: errors.length, shown, more: left === 0 ? undefined : `${plural(left, 'more app error')} logged` };
}

export function appErrorLines(told: AttemptView): string[] {
  const { shown, more } = appErrorsOf(told.appLog);
  return [...shown.map(({ label, text }) => `App ${label}: ${code(text, MAX_DETAIL_CHARS)}`), ...(more === undefined ? [] : [more])];
}

export function failureScreenshot(told: AttemptView): ReportArtifact | undefined {
  const id = told.failure?.screenshot;
  return id === undefined ? undefined : told.artifacts.find((artifact) => artifact.id === id);
}

export function evidenceOf(told: AttemptView): ReportArtifact[] {
  const owned = told.owned.map(({ artifact }) => artifact);
  const byId = new Map(owned.map((artifact) => [artifact.id, artifact]));
  const own = [told.failure?.screenshot, told.failure?.screen].flatMap((id) => (id === undefined ? [] : (byId.get(id) ?? [])));
  const seen = new Set(own.map((artifact) => artifact.id));
  const rest: ReportArtifact[] = [];
  const kinds = new Set<string>();
  for (const artifact of owned) {
    if (seen.has(artifact.id) || kinds.has(artifact.kind) || artifact.kind === 'log') continue;
    kinds.add(artifact.kind);
    rest.push(artifact);
  }
  return [...own, ...rest];
}

const MAX_TURN_LINES = 12;
const LOOP_NOTE_PREFIX = '[loop] ';

function turnOutcomeLines(outcome: string): string[] {
  const lines = outcome.split('\n');
  const notes = lines.filter((line) => line.startsWith(LOOP_NOTE_PREFIX));
  const results = lines.filter((line) => !line.startsWith(LOOP_NOTE_PREFIX));
  return [...results.slice(0, MAX_TURN_LINES), ...(results.length > MAX_TURN_LINES ? ['…'] : []), ...notes];
}

const MAX_STEP_EVENTS = 20;
const MAX_STEP_NETWORK_LINES = 15;
const MAX_TRACE_ERROR_BODY_CHARS = 600;

const CACHE_REASON_TEXT: Readonly<Record<NonNullable<StepCacheInfo['reason']>, string>> = {
  retry: 'a retry never replays',
  'no-entry': 'nothing recorded for this step yet',
  'invalid-entry': 'the entry could not be read',
  truncated: 'the recording is incomplete',
  'wrong-context': 'the recording started on another screen',
  gap: 'the recording reached an action it cannot replay',
  'target-not-found': 'a recorded target is not on the screen',
  'target-ambiguous': 'a recorded target cannot be told from its look-alikes',
  'viewport-changed': 'the viewport changed size',
  'action-failed': 'a recorded action failed',
  'action-uncertain': 'a recorded action may or may not have landed',
  'end-mismatch': 'the recorded end state did not show',
};

const CACHE_WRITE_TEXT: Readonly<Record<NonNullable<StepCacheRecord['write']>, string>> = {
  saved: 'recording saved',
  kept: 'recording kept',
  unconfirmed: 'recording not saved: no check passed after this step',
  evicted: 'recording deleted: its replay ended in a failure or a repair, or no check confirmed it',
  'no-change': 'nothing recorded: no check proved a fresh outcome',
  'not-written': 'recording not saved: the cache store did not write it',
};

const APP_SOURCE_TEXT: Readonly<Record<AppLogSource, string>> = {
  console: 'console',
  error: 'uncaught',
  network: 'network',
  system: 'system',
};

interface PageItem {
  readonly at: string;
  readonly important: boolean;
  readonly line: string;
  readonly children?: readonly string[];
}

function importantThenLatest(items: readonly PageItem[], max: number): { readonly shown: readonly PageItem[]; readonly left: number } {
  const ordered = items.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (ordered.length <= max) return { shown: ordered, left: 0 };
  const kept = new Set(ordered.filter((item) => item.important).slice(-max));
  for (const item of ordered.toReversed()) {
    if (kept.size >= max) break;
    kept.add(item);
  }
  const shown = ordered.filter((item) => kept.has(item));
  return { shown, left: ordered.length - shown.length };
}

function appLogLine(entry: AppLogRecord, format: 'markdown' | 'text' = 'markdown'): string {
  const glyph = { error: '✗', warning: '⚠', info: 'ℹ' }[entry.level];
  const detail = shortenLoopback(entry.text);
  const text = format === 'markdown' ? code(detail, MAX_DETAIL_CHARS) : ellipsize(collapseText(detail), MAX_DETAIL_CHARS);
  const source = APP_SOURCE_TEXT[entry.source];
  return entry.level === 'info' ? `${glyph} ${source}: ${text}` : `${glyph} ${source} ${entry.level}: ${text}`;
}

function networkLevel(net: NonNullable<StepEvent['network']>): 'error' | 'warning' | 'info' {
  const status = net.status ?? 0;
  if (net.error !== undefined || status >= 500) return 'error';
  return status >= 400 ? 'warning' : 'info';
}

function networkItem(event: StepEvent): PageItem {
  const net = event.network;
  if (net === undefined) {
    const detail = shortenLoopback(event.detail ?? 'network');
    const important = event.status !== 'passed';
    const glyph = important ? '✗' : '⇄';
    return { at: event.startedAt, important, line: `${glyph} ${code(detail, MAX_DETAIL_CHARS)} (${formatDuration(event.durationMs)})` };
  }
  const level = networkLevel(net);
  const important = level !== 'info';
  const glyph = { error: '✗', warning: '⚠', info: '⇄' }[level];
  const target = code(`${net.method} ${shortenLoopback(net.url)}`, MAX_DETAIL_CHARS);
  const outcome = [
    net.status === undefined ? undefined : String(net.status),
    net.error === undefined ? undefined : cell(net.error, MAX_DETAIL_CHARS),
  ]
    .filter((part) => part !== undefined)
    .join(' ');
  const count = (event.count ?? 1) > 1 ? ` ×${event.count}` : '';
  const body = net.responseBody;
  const children = body === undefined ? undefined : [`body: ${code(body, MAX_TRACE_ERROR_BODY_CHARS)}`];
  const line = `${glyph} ${target}${outcome === '' ? '' : ` ${outcome}`}${count} (${formatDuration(event.durationMs)})`;
  return {
    at: event.startedAt,
    important,
    line,
    ...(children === undefined ? {} : { children }),
  };
}

function stepDetailLines(step: ReportStep, appLog: readonly AppLogRecord[], options: Pick<TracePageOptions, 'cacheDir'> = {}): string[] {
  const lines: string[] = [];
  if (step.cache !== undefined) lines.push(`   - ${cacheLine(step.cache, options.cacheDir)}`);
  const networkEvents = step.events.filter((event) => event.kind === 'network');
  const representedNetwork = new Map<string, number>();
  for (const event of networkEvents) {
    if (event.detail !== undefined) representedNetwork.set(event.detail, (representedNetwork.get(event.detail) ?? 0) + (event.count ?? 1));
  }
  const otherItems: PageItem[] = [
    ...step.events
      .filter((event) => event.kind === 'engine' || event.kind === 'navigation' || (event.kind === 'poll' && ((event.count ?? 0) > 1 || event.status !== 'passed')))
      .map((event) => ({ at: event.startedAt, important: event.status !== 'passed', line: eventLine(event) })),
    ...appLog
      .filter((entry) => {
        if (entry.step !== step.index) return false;
        if (entry.source !== 'network') return true;
        const remaining = representedNetwork.get(entry.text) ?? 0;
        if (remaining === 0) return true;
        representedNetwork.set(entry.text, remaining - 1);
        return false;
      })
      .map((entry) => ({ at: entry.at, important: entry.level !== 'info', line: appLogLine(entry) })),
  ];
  const networkItems: PageItem[] = networkEvents.map(networkItem);
  const { shown: shownOther, left: leftOther } = importantThenLatest(otherItems, MAX_STEP_EVENTS);
  const { shown: shownNetwork, left: leftNetwork } = importantThenLatest(networkItems, MAX_STEP_NETWORK_LINES);
  if (leftOther > 0) lines.push(`   - ${leftOther} ${leftOther === 1 ? 'event' : 'events'} left out`);
  if (leftNetwork > 0) lines.push(`   - ${leftNetwork} ${leftNetwork === 1 ? 'request' : 'requests'} left out`);
  const merged = [...shownOther, ...shownNetwork].toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const item of merged) {
    lines.push(`   - ${item.line}`);
    if (item.children !== undefined) {
      for (const child of item.children) lines.push(`     - ${child}`);
    }
  }
  return lines;
}

const MAX_APP_LOG_LINES = 50;

function appLogLines(steps: readonly ReportStep[], appLog: readonly AppLogRecord[]): string[] {
  const items = numberedAppLogLines(steps, appLog);
  const { shown, left } = importantThenLatest(items, MAX_APP_LOG_LINES);
  return [...(left === 0 ? [] : [`${left} ${left === 1 ? 'line' : 'lines'} left out`]), ...shown.map((item) => item.line)];
}

export function numberedAppLogLines(
  steps: readonly Pick<ReportStep, 'index'>[],
  appLog: readonly AppLogRecord[],
  format: 'markdown' | 'text' = 'markdown',
): PageItem[] {
  const numbers = new Map(steps.map((step, position) => [step.index, position + 1]));

  return appLog.map((entry) => {
    const number = entry.step === undefined ? undefined : numbers.get(entry.step);
    const prefix = number === undefined ? 'before step 1' : `step ${number}`;
    return { at: entry.at, important: entry.level !== 'info', line: `${prefix} · ${appLogLine(entry, format)}` };
  });
}

function replaySummary(cache: StepCacheRecord): string {
  const total = plural(cache.totalActions, 'recorded action');
  if (cache.mode === 'self-finalized') return `replayed all ${total}, no model call`;
  if (cache.mode !== 'agent-concluded' && cache.replayedActions === 0) return `no replay: ${CACHE_REASON_TEXT[cache.reason ?? 'no-entry']}`;
  const outcome = cache.mode === 'agent-concluded' ? 'the agent took over' : 'stopped with no hand-off to the agent';
  return `replayed ${cache.replayedActions} of ${total}, then ${outcome}: ${CACHE_REASON_TEXT[cache.reason ?? 'action-failed']}`;
}

function cacheLine(cache: StepCacheRecord, cacheDir: string | undefined): string {
  const parts = [
    `cache: ${replaySummary(cache)}`,
    ...(cache.recordedBy === undefined ? [] : [`recorded with ${code(modelLabel({ provider: cache.recordedBy.provider, id: cache.recordedBy.model }), MAX_DETAIL_CHARS)}`]),
    ...(cache.detail === undefined ? [] : [cell(cache.detail, MAX_DETAIL_CHARS)]),
    ...(cache.write === undefined ? [] : [CACHE_WRITE_TEXT[cache.write]]),
    ...(cache.notRecorded === 'param-collision' ? ['nothing recorded: a fresh param overlaps another value or has no safe fill binding'] : []),
  ];
  const entry = cache.entry === undefined || cacheDir === undefined ? '' : ` (${code(`${cacheDir}/*.${cache.entry.slice(0, 16)}.replay.yaml`, MAX_PATH_CHARS)})`;
  return `${parts.join('; ')}${entry}`;
}

function eventLine(event: StepEvent): string {
  const detail = event.detail === undefined ? undefined : cell(shortenLoopback(event.detail), MAX_DETAIL_CHARS);
  switch (event.kind) {
    case 'navigation':
      return `↪ ${cell(shortenLoopback(event.detail ?? 'navigated'), MAX_DETAIL_CHARS)}`;
    case 'poll': {
      const verb = event.status === 'passed' ? 'passed after' : 'gave up after';
      return `${event.name === undefined ? 'poll' : cell(event.name, MAX_ID_CHARS)} ${verb} ${plural(event.count ?? 1, 'read')} in ${formatDuration(event.durationMs)}${detail === undefined ? '' : `: ${detail}`}`;
    }
    default: {
      const what = detail ?? cell(event.name ?? event.kind, MAX_ID_CHARS);
      if (event.status === 'passed') return `${what} (${formatDuration(event.durationMs)})`;
      return `${event.status === 'cancelled' ? '–' : '✗'} ${what}${event.code === undefined ? '' : `: **${cell(event.code, 128)}**`}`;
    }
  }
}

function stepScreenLines(screen: ReportStep['screen']): string[] {
  if (screen === undefined) return [];
  const where = screen.location === undefined ? '' : ` at ${code(shortenLoopback(screen.location), MAX_CELL_CHARS)}`;
  if (screen.since === undefined) return [`   - screen: ${plural(screen.nodes, 'node')}${where}`];
  const since = `step ${screen.since + 1}`;
  if (screen.changes.length === 0) return [`   - screen: unchanged since ${since}${where}`];
  const total = screen.changes.length + (screen.more ?? 0);
  return [
    `   - screen: ${plural(total, 'change')} since ${since}${where}, ${plural(screen.nodes, 'node')}`,
    ...screen.changes.map((change) => `     - ${code(shortenLoopback(change), MAX_DETAIL_CHARS)}`),
    ...(screen.more === undefined ? [] : [`     - ${screen.more} more`]),
  ];
}

function shortenLoopback(text: string): string {
  return text.replaceAll(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?=\/)/g, '');
}

interface TimedVideo {
  readonly artifact: ReportArtifact;
  readonly startsAt: number;
  readonly endsAt: number;
}

function timedVideos(told: AttemptView): TimedVideo[] {
  const ends = new Map(told.steps.map((step) => [step.id, Date.parse(step.startedAt) + step.durationMs]));
  return told.artifacts
    .filter((artifact) => artifact.kind === 'video' && artifact.startedAt !== undefined)
    .map((artifact) => ({
      artifact,
      startsAt: Date.parse(artifact.startedAt!),
      endsAt: artifact.producer.kind === 'step' ? (ends.get(artifact.producer.stepId) ?? Infinity) : Infinity,
    }))
    .toSorted((a, b) => a.startsAt - b.startsAt);
}

function videoOffset(step: ReportStep, all: readonly TimedVideo[]): string {
  const videos = all.filter((candidate) => candidate.artifact.actor === step.actor);
  const at = Date.parse(step.startedAt);
  const timed =
    videos.findLast((candidate) => candidate.startsAt <= at && at < candidate.endsAt) ??
    videos.find((candidate) => candidate.endsAt === Infinity && at < candidate.startsAt);
  if (timed === undefined) return '';
  const video = timed.artifact;
  const seconds = Math.max(0, Math.floor((at - timed.startsAt) / 1000));
  const name = video.actor ?? (all.length > 1 && video.path !== undefined ? (video.path.split('/').at(-1) ?? 'video').replace(/\.[^.]+$/u, '') : 'video');
  return `, ${name} ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const STEP_GLYPH: Record<ReportStep['status'], string> = { passed: '✓', failed: '✗', blocked: '✗', 'timed-out': '✗', cancelled: '–' };

function artifactPath(artifact: ReportArtifact, options: TracePageOptions, label: string = artifact.kind): string {
  const kind = cell(label, MAX_ID_CHARS);
  if (artifact.url !== undefined) return link(kind, artifact.url);
  const fromPage = artifact.path === undefined ? undefined : pageHref(artifact.path, options);
  const url = options.artifactsUrl ?? fromPage;
  const named = url === undefined ? kind : link(kind, url);
  if (artifact.path === undefined) return named;
  const shown = options.artifactsDir === undefined ? artifact.path : `${options.artifactsDir}/${artifact.path}`;
  return `${named} ${code(shown, MAX_PATH_CHARS)}`;
}

function pageHref(reportPath: string, options: TracePageOptions): string | undefined {
  return options.pageDir === undefined ? undefined : path.posix.relative(options.pageDir, reportPath);
}

function errorLines(error: ReportError): string[] {
  const phase = error.phase === undefined || error.phase === 'body' ? '' : ` in ${cell(error.phase, MAX_ID_CHARS)}`;
  const lines = [`**${cell(error.code, 128)}**${phase}`, '', '```text', error.message.replaceAll('```', "'''"), '```', ''];
  const { expected, observed } = error.details ?? {};
  const spelled = expected !== undefined && observed !== undefined && error.message.includes(expected) && error.message.includes(observed);
  if (!spelled) for (const line of detailLines(error)) lines.push(`${line}  `);
  return lines;
}

export function renderTracePage(report: TracePageReport, result: ReportResult, final: Outcome, options: TracePageOptions = {}): string {
  const run = report.run;
  const told = toldAttempt(result, final);
  const manyTargets = run.targets.length > 1;
  const title = `${result.titlePath.map((part) => cell(part, MAX_TITLE_CHARS)).join(' › ')}${repeatSuffix(result.repeat)}`;
  const lines: string[] = [`# ${result.status === 'passed' ? '✓' : '✗'} ${title}`, ''];
  const about = [
    code(result.file, MAX_PATH_CHARS),
    ...(manyTargets ? [`target ${code(result.targetId, MAX_ID_CHARS)}`] : []),
    ...(result.agent === 'default' ? [] : [`agent ${code(result.agent, MAX_ID_CHARS)}`]),
    STATUS_WORD[result.status],
    formatDuration(final.durationMs),
  ];
  lines.push(about.join(' · '), '');
  const ranOn = Object.entries(told.environment ?? {});
  if (ranOn.length > 0) lines.push(`Ran on: ${ranOn.map(([name, value]) => `${cell(name, MAX_ID_CHARS)} ${code(value, MAX_CELL_CHARS)}`).join(' · ')}`, '');

  const mark = result.attempts.at(-1)?.expectedFailure;
  if (mark !== undefined) lines.push(`Expected to fail: ${cell(mark.reason)}`, '');
  const errors = [told.error, mark?.error].filter((error): error is ReportError => error !== undefined);
  for (const error of errors) lines.push(...errorLines(error));
  if (errors.length === 0 && result.status !== 'passed') {
    lines.push(`_${STATUS_WORD[result.status]}: no error was recorded._`);
  }
  if (result.status !== 'passed') lines.push(`Look at: ${sourceText(failureSource(result, told), options.sourceUrl)}  `);
  if (told.status !== 'skipped' && told.skip !== undefined) lines.push(`Also skipped: ${cell(told.skip.reason)}  `);
  const attempts = attemptsLine(result, final);
  if (attempts !== undefined) lines.push(`${attempts}  `);
  if (result.status === 'flaky') lines.push(flakyLine(final));
  if (lines.at(-1) !== '') lines.push('');

  const at = failedStepOf(told);
  if (told.steps.length > 0) {
    const videos = timedVideos(told);
    lines.push('## Steps', '');
    const nesting = nestingMarks(told.steps);
    told.steps.forEach((step, index) => {
      const own = step.source.file === 'unknown' ? '' : ` — ${code(`${step.source.file}:${step.source.line}`, MAX_PATH_CHARS)}`;
      const calls = step.metrics === undefined || step.metrics.modelCalls === 0 ? '' : `, ${plural(step.metrics.modelCalls, 'model call')}`;
      const failed = step.status === 'passed' ? '' : ` — **${cell(step.error?.code ?? step.status, 128)}**`;
      const offset = videoOffset(step, videos);
      const hook = step.phase === undefined ? '' : ` in ${step.phase}`;
      const label = stepLabel(step, MAX_CELL_CHARS);
      const call = withActor(step.actor === undefined ? undefined : cell(step.actor, MAX_ID_CHARS), code(step.api, MAX_ID_CHARS));
      lines.push(`${index + 1}. ${STEP_GLYPH[step.status]} ${nesting(step)}${call}${label === '' ? '' : ` ${label}`} (${formatDuration(step.durationMs)}${calls}${offset}${hook})${failed}${own}`);
      if (step.status !== 'passed' && step.explanation !== undefined && step.explanation.trim() !== '') {
        lines.push(`   > ${cell(step.explanation, MAX_DETAIL_CHARS)}`);
      }
      lines.push(...stepDetailLines(step, told.appLog, options));
      for (const artifact of told.artifacts) {
        if (artifact.kind === 'screenshot' && step.artifacts.includes(artifact.id)) lines.push(`   - ${artifactPath(artifact, options)}`);
      }
      lines.push(...stepScreenLines(step.screen));
    });
    lines.push('');
  }

  const appLog = appLogLines(told.steps, told.appLog);
  const appLogFiles = told.owned.flatMap(({ artifact }) => (isAppLogArtifact(artifact) ? [artifact] : []));
  if (appLog.length > 0 || appLogFiles.length > 0) lines.push('## App log', '');
  if (appLog.length > 0) {
    lines.push('What the app logged, oldest first, with the step it happened in.', '');
    for (const line of appLog) lines.push(`- ${line}`);
    lines.push('');
  }
  if (appLogFiles.length > 0) {
    lines.push('Every console entry and uncaught error the attempt kept, one JSON object per line:', '');
    for (const file of appLogFiles) lines.push(`- ${artifactPath(file, options, file.actor === undefined ? 'app log' : `${file.actor} app log`)}`);
    lines.push('');
  }

  const turns = at?.step.turns;
  if (turns !== undefined && turns.length > 0) {
    lines.push(`## Agent turns of step ${at!.index + 1}`, '');
    lines.push(`The last ${plural(turns.length, 'turn')} the model took, oldest first: what it called and what came back.`, '');
    for (const turn of turns) {
      const calls = turn.calls.length === 0 ? '_no tool call_' : turn.calls.map((call) => code(call, MAX_CELL_CHARS)).join(', ');
      lines.push(`**Turn ${turn.index}** ${calls}  `);
      for (const line of turnOutcomeLines(turn.outcome)) lines.push(`> ${cell(line, MAX_CELL_CHARS)}`);
      lines.push('');
    }
  }

  const failure = told.failure;
  if (failure !== undefined) {
    lines.push(at?.step.actor === undefined ? '## Screen at failure' : `## Screen of the test's own session at failure`, '');
    const screen = failure.screen === undefined ? undefined : told.artifacts.find((artifact) => artifact.id === failure.screen);
    const listing = screen?.path === undefined ? undefined : options.readArtifact?.(screen.path);
    const where = [
      ...(failure.url === undefined ? [] : [code(failure.url, MAX_PATH_CHARS)]),
      ...(failure.viewport === undefined ? [] : [`viewport ${failure.viewport.width}x${failure.viewport.height}`]),
      ...(failure.nodes === undefined ? [] : [plural(failure.nodes, 'node')]),
    ];
    if (where.length > 0) lines.push(`${where.join(' · ')}  `);
    const shot = failureScreenshot(told);
    const shotHref = shot?.path === undefined ? undefined : pageHref(shot.path, options);
    if (shotHref !== undefined) lines.push('', `!${link('screenshot at failure', shotHref)}`, '');
    if (failure.candidates !== undefined && failure.candidates.length > 0) {
      lines.push('Closest to what the locator asked for:  ');
      for (const candidate of failure.candidates) lines.push(`- ${code(candidate, MAX_CELL_CHARS)}`);
    }
    if (listing !== undefined) {
      const body = listing.length > MAX_SCREEN_CHARS ? `${listing.slice(0, MAX_SCREEN_CHARS)}\n…[cut at ${MAX_SCREEN_CHARS} characters; the file has the rest]` : listing;
      if (lines.at(-1) !== '') lines.push('');
      lines.push('The screen as the agent reads it, one node per line: `#id role "name" text="…" [states]`.', '', '```text', body.replaceAll('```', "'''").trimEnd(), '```');
    } else if (screen !== undefined) {
      lines.push(`${artifactPath(screen, options, 'screen')}  `);
    }
    lines.push('');
  }

  if (told.secondaryErrors.length > 0) {
    lines.push('## Also failed', '');
    for (const secondary of told.secondaryErrors) {
      const phase = secondary.phase === undefined ? '' : ` in ${cell(secondary.phase, MAX_ID_CHARS)}`;
      lines.push(`- **${cell(secondary.code, 128)}**${phase}: ${cell(secondary.message, MAX_DETAIL_CHARS)}`);
    }
    lines.push('');
  }

  const evidence = evidenceOf(told);
  if (evidence.length > 0) {
    lines.push('## Evidence', '');
    for (const artifact of evidence) lines.push(`- ${artifactPath(artifact, options, artifact.id === failure?.screen ? 'screen' : artifact.kind)}`);
    lines.push('');
  }

  const setupAttempts = result.kind === 'setup' ? result.attempts.filter((attempt) => attempt.shard !== undefined) : [];
  if (setupAttempts.length > 1) {
    lines.push('## Shard executions', '');
    for (const attempt of setupAttempts) {
      lines.push(`- Shard ${attempt.shard}, attempt ${attempt.index + 1} · ${STATUS_WORD[attempt.status]}`);
      for (const artifact of attempt.artifacts) lines.push(`  - ${artifactPath(artifact, options)}`);
    }
    lines.push('');
  }

  lines.push(footerLine(run, options));
  return `${lines.join('\n')}\n`;
}

function footerLine(run: TracePageReport['run'], options: Pick<TracePageOptions, 'running'>): string {
  const footer = `e2e ${cell(run.runner.version, MAX_ID_CHARS)} · run ${code(run.id, MAX_ID_CHARS)}`;
  const whole = options.running === true ? 'written while the run was still going; `report.json` has the whole run once it ends' : 'the whole run is in `report.json`';
  return `<sub>${footer} · ${whole}</sub>`;
}
