import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FinishedRun, MarkdownReportOptions, Reporter, ReporterSummary } from 'e2e';
import { detectActions, type ActionsContext, type ActionsDeps } from './actions.ts';
import { upsertArtifact, upsertComment } from './post.ts';

const SUMMARY_LABEL = 'GitHub';
const ARTIFACT_SUMMARY_LABEL = 'GitHub artifact';
const FLAKY_DOCS_URL = 'https://e2e.com/docs/debugging#flaky-tests';

function flakySummaryHint(report: FinishedRun['report']): string | undefined {
  if (report.run.explore !== undefined) return undefined;
  const flaky = report.run.results.filter((result) => result.selected !== false && result.status === 'flaky').length;
  if (flaky === 0) return undefined;
  const subject = flaky === 1 ? '1 test' : `${flaky} tests`;
  return `${subject} marked flaky. Reproduce locally with \`e2e run --repeat-each 5\`, or see [debugging flaky tests](${FLAKY_DOCS_URL}).`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function notPublished(detail: string): { readonly label: string; readonly text: string } {
  return { label: ARTIFACT_SUMMARY_LABEL, text: `not published: ${detail}` };
}

/** One document to publish to the pull request's Artifacts tab. */
export interface GitHubArtifact {
  /** `'html'` publishes as `embedded_html`; `'markdown'` publishes as `generic`. */
  readonly format: 'html' | 'markdown';
  readonly body: string;
  /** Optional artifact name on the Artifacts tab; defaults to a derived per-job name. */
  readonly name?: string;
}

/** Renders a pull request artifact for a finished run; returning `undefined` skips publishing. */
export type GitHubArtifactRenderer = (
  run: FinishedRun,
  signal: AbortSignal,
) => GitHubArtifact | undefined | Promise<GitHubArtifact | undefined>;

export interface GitHubArtifactOptions {
  /** `'markdown'` for the built-in Markdown report, or a renderer such as `htmlReport()` from `@e2e-dev/html-reporter`. */
  readonly report: 'markdown' | GitHubArtifactRenderer;
  /**
   * Explicit artifact name on the pull request's Artifacts tab, overriding
   * the derived per-job name (and any `name` returned by the renderer).
   *
   * GitHub requires names to be 1-231 characters, start with a letter or
   * number, end with a letter, number, or combining mark, contain only
   * letters, numbers, combining marks attached to letters/numbers, spaces,
   * periods, hyphens, and underscores, and not be all ASCII digits.
   */
  readonly name?: string;
}

export interface GitHubOptions {
  /**
   * Tells one job's comment (and pull request artifact) apart from another's
   * when the workflow, job, and project are the same, as in a matrix:
   * `key: process.env.MATRIX_BROWSER`.
   * Without it, matrix replicas of one job share a comment and the last one
   * to finish wins. Never the run id: a rerun must find the old comment. The
   * key is also the comment's name in its headline: `e2e chromium: 77 passed`.
   */
  key?: string;
  /**
   * Whether to post or update the pull request comment. Defaults to `true`.
   * Set `false` to publish only the job summary and/or pull request `artifact`.
   */
  comment?: boolean;
  /**
   * Publishes a report to the pull request's Artifacts tab:
   * - `'markdown'`: publishes the built-in Markdown report (`type: 'generic'`).
   * - a `GitHubArtifactRenderer` function, such as `htmlReport()` from
   *   `@e2e-dev/html-reporter`, or a custom function returning `{ format, body, name? }`.
   * - `{ report, name? }`: pairs `'markdown'` or a renderer with an explicit artifact name.
   */
  artifact?: 'markdown' | GitHubArtifactRenderer | GitHubArtifactOptions;
}

export interface ReportDeps extends ActionsDeps {
  readonly fetch: typeof fetch;
  readonly appendFile: (file: string, text: string) => Promise<void>;
  readonly exists: (file: string) => boolean;
}

/**
 * The GitHub reporter. Add it to `reporters` beside the built-in ids:
 *
 * ```ts
 * import { github } from '@e2e-dev/github';
 * export default { targets, reporters: ['list', github()] } satisfies E2EConfig;
 * ```
 *
 * On GitHub Actions it writes the run to the job summary and, for a pull
 * request, posts or updates one comment. A `--last-failed` rerun updates it
 * as one run: the tests the rerun left out keep the results of the run it
 * selected from, and a test that failed and then passed reads as flaky.
 * Everything it reads (the token, the event, the repository) is read when the
 * run finishes, never when the config loads, so constructing it has no side
 * effects.
 */
export function github(options: GitHubOptions = {}): Reporter {
  return {
    name: 'github',
    onRunFinished: (run, signal) =>
      reportRun(run, signal, options, {
        fetch: globalThis.fetch,
        env: process.env,
        readFile: (file) => readFile(file, 'utf8'),
        appendFile: (file, text) => appendFile(file, text, 'utf8'),
        exists: existsSync,
      }),
  };
}

const MAX_MARKER_FIELD_CHARS = 200;
const MARKER_DIGEST_CHARS = 16;

function markerField(value: string): string {
  const encoded = encodeURIComponent(value);
  if (encoded.length <= MAX_MARKER_FIELD_CHARS) return encoded;
  const digest = createHash('sha256').update(value).digest('hex').slice(0, MARKER_DIGEST_CHARS);
  const prefix = encoded.slice(0, MAX_MARKER_FIELD_CHARS - MARKER_DIGEST_CHARS - 1).replace(/%[0-9A-F]?$/, '');
  return `${prefix}#${digest}`;
}

function commentMarker(run: FinishedRun, context: ActionsContext, key: string | undefined): string {
  const fields: Record<string, string | undefined> = {
    project: run.report.run.project.id,
    workflow: context.workflow,
    job: context.job,
    kind: run.report.run.explore === undefined ? undefined : 'explore',
    key,
  };
  const parts = Object.entries(fields).flatMap(([name, value]) =>
    value === undefined || value === '' ? [] : [`${name}=${markerField(value)}`],
  );
  return `<!-- e2e-github ${parts.join(' ')} -->`;
}

function checkoutRoot(workspace: string, projectRoot: string, exists: (file: string) => boolean): string {
  let dir = projectRoot;
  while (dir.startsWith(workspace)) {
    if (exists(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return workspace;
}

function projectSegments(workspace: string | undefined, projectRoot: string, exists: (file: string) => boolean): string[] {
  if (workspace === undefined) return [];
  const relative = path.relative(checkoutRoot(workspace, projectRoot, exists), projectRoot);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return [];
  return relative.split(path.sep);
}

function sourceUrl(context: ActionsContext, projectRoot: string, deps: ReportDeps): MarkdownReportOptions['sourceUrl'] {
  const sha = context.sha;
  if (sha === undefined) return undefined;
  const prefix = projectSegments(context.workspace, projectRoot, deps.exists);
  return (file, line) =>
    `${context.serverUrl}/${context.repository}/blob/${sha}/${[...prefix, ...file.split('/')].map(encodeURIComponent).join('/')}#L${line}`;
}

type Posting = { readonly token: string; readonly pullRequest: number } | { readonly skipped: string };

function isInterrupted(run: FinishedRun): boolean {
  if (run.report.run.status !== 'interrupted') return false;
  const shards = run.report.run.merge?.shards;
  return shards === undefined || (shards.length > 0 && shards.every((shard) => shard.status === 'interrupted'));
}

function posting(context: ActionsContext, run: FinishedRun): Posting {
  if (isInterrupted(run)) return { skipped: 'run was interrupted' };
  if (context.pullRequest === undefined) return { skipped: `${context.eventName} is not a pull request` };
  if (context.token === undefined) {
    return { skipped: "set GITHUB_TOKEN in the step's env (GITHUB_TOKEN: ${{ github.token }})" };
  }
  return { token: context.token, pullRequest: context.pullRequest };
}

type SummaryOutcome = 'none' | 'written' | { readonly failed: string };

async function writeSummary(context: ActionsContext, text: string, deps: ReportDeps): Promise<SummaryOutcome> {
  if (context.stepSummaryPath === undefined) return 'none';
  try {
    await deps.appendFile(context.stepSummaryPath, `${text}\n`);
    return 'written';
  } catch (error) {
    return { failed: messageOf(error) };
  }
}

const MAX_ARTIFACT_NAME_CHARS = 231;
const ARTIFACT_DIGEST_CHARS = 8;
const VALID_ARTIFACT_NAME = /^[\p{L}\p{N}]\p{M}*(?:[ ._-]*[\p{L}\p{N}]\p{M}*)*$/u;
const DIGITS_ONLY = /^[0-9]+$/;

function resolveArtifactOption(option: GitHubOptions['artifact']): GitHubArtifactOptions | undefined {
  if (option === undefined) return undefined;
  if (option === 'markdown' || typeof option === 'function') return { report: option };
  return option;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function truncateCodePoints(value: string, maxCodePoints: number): string {
  return Array.from(value).slice(0, Math.max(0, maxCodePoints)).join('');
}

function cleanScope(raw: string): string {
  return raw
    .replaceAll(/[^\p{L}\p{N}\p{M} ._-]+/gu, ' ')
    .replaceAll(/([ ._-])\p{M}+/gu, '$1')
    .replaceAll(/ +/g, ' ')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N}\p{M}]+$/u, '');
}

function resolveArtifactName(
  run: FinishedRun,
  context: ActionsContext,
  format: GitHubArtifact['format'],
  key: string | undefined,
  explicitName: string | undefined,
): { readonly name: string } | { readonly invalid: string } {
  if (explicitName !== undefined) {
    const trimmed = explicitName.trim();
    if (
      trimmed === '' ||
      codePointLength(trimmed) > MAX_ARTIFACT_NAME_CHARS ||
      DIGITS_ONLY.test(trimmed) ||
      !VALID_ARTIFACT_NAME.test(trimmed)
    ) {
      return {
        invalid:
          `invalid artifact name "${explicitName}": names must be 1-${MAX_ARTIFACT_NAME_CHARS} characters, start with a letter or number, end with a letter, number, or combining mark, use only letters, numbers, combining marks, spaces, periods, hyphens, and underscores, and not be all digits`,
      };
    }
    return { name: trimmed };
  }

  const noun = format === 'html' ? 'report' : 'summary';
  const base = run.report.run.explore === undefined ? `e2e ${noun}` : `e2e explore ${noun}`;
  const rawKey = key?.trim();
  const hasKey = rawKey !== undefined && rawKey !== '';
  const scopeSource = hasKey ? key! : context.job;
  const rawScope = hasKey ? rawKey : context.job.trim();
  if (rawScope === '' || (!hasKey && rawScope.toLowerCase() === 'e2e')) return { name: base };

  const cleaned = cleanScope(rawScope);
  if (cleaned === rawScope && VALID_ARTIFACT_NAME.test(`${base} ${cleaned}`) && codePointLength(`${base} ${cleaned}`) <= MAX_ARTIFACT_NAME_CHARS) {
    return { name: `${base} ${cleaned}` };
  }

  const digest = createHash('sha256').update(scopeSource).digest('hex').slice(0, ARTIFACT_DIGEST_CHARS);
  if (cleaned === '') return { name: `${base} ${digest}` };
  const maxPrefix = MAX_ARTIFACT_NAME_CHARS - codePointLength(base) - 1 - 1 - digest.length;
  const prefix = truncateCodePoints(cleaned, maxPrefix).replace(/[^\p{L}\p{N}\p{M}]+$/u, '');
  return { name: prefix === '' ? `${base} ${digest}` : `${base} ${prefix}-${digest}` };
}

async function publishArtifact(
  foldedRun: FinishedRun,
  markdownPage: string,
  context: ActionsContext,
  post: { readonly token: string; readonly pullRequest: number },
  key: string | undefined,
  config: GitHubArtifactOptions,
  signal: AbortSignal,
  deps: ReportDeps,
): Promise<{ readonly label: string; readonly text: string }> {
  if (signal.aborted) throw signal.reason ?? new Error('aborted');
  let doc: GitHubArtifact | undefined;
  try {
    doc = config.report === 'markdown' ? { format: 'markdown', body: markdownPage } : await config.report(foldedRun, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    return notPublished(messageOf(error));
  }
  if (doc === undefined) return notPublished('no report was rendered');
  if (doc.format !== 'html' && doc.format !== 'markdown') return notPublished(`unsupported artifact format "${String(doc.format)}"`);
  if (doc.body.trim() === '') return notPublished('artifact body is empty');
  if (doc.body.includes('\0')) return notPublished('artifact body contains binary data');

  const explicitName = config.name !== undefined ? config.name : doc.name;
  const resolved = resolveArtifactName(foldedRun, context, doc.format, key, explicitName);
  if ('invalid' in resolved) return notPublished(resolved.invalid);

  try {
    const url = await upsertArtifact({
      fetch: deps.fetch,
      signal,
      apiUrl: context.apiUrl,
      serverUrl: context.serverUrl,
      token: post.token,
      repository: context.repository,
      pullRequest: post.pullRequest,
      type: doc.format === 'html' ? 'embedded_html' : 'generic',
      name: resolved.name,
      body: doc.body,
      ...(context.pullRequestHeadSha === undefined ? {} : { commitOid: context.pullRequestHeadSha }),
    });
    return { label: ARTIFACT_SUMMARY_LABEL, text: url };
  } catch (error) {
    if (signal.aborted) throw error;
    return notPublished(messageOf(error));
  }
}

export async function reportRun(
  run: FinishedRun,
  signal: AbortSignal,
  options: GitHubOptions,
  deps: ReportDeps,
): Promise<ReporterSummary> {
  const context = await detectActions(deps);
  if (context === undefined) return [{ label: SUMMARY_LABEL, text: 'not posted: not running on GitHub Actions' }];

  const { foldLastRun, renderMarkdownReport } = await import('e2e');

  const report = run.lastRun === undefined ? run.report : foldLastRun(run.report, run.lastRun);
  const foldedRun: FinishedRun =
    run.lastRun === undefined ? run : { ...run, report, status: report.run.status, exitCode: report.run.exitCode };
  const page = renderMarkdownReport(report, {
    artifactsUrl: `${context.runUrl}#artifacts`,
    sourceUrl: sourceUrl(context, run.projectRoot, deps),
    title: options.key,
  });
  const flakyHint = flakySummaryHint(report);
  const summary = await writeSummary(context, flakyHint === undefined ? page : `${page}\n${flakyHint}\n`, deps);
  const summaryErrorRows =
    typeof summary === 'object' ? [{ label: SUMMARY_LABEL, text: `job summary not written: ${summary.failed}` }] : [];

  const postComment = options.comment !== false;
  const artifactConfig = resolveArtifactOption(options.artifact);

  if (!postComment && artifactConfig === undefined) {
    const text = summary === 'written' ? 'written to the job summary' : 'not posted: comments disabled';
    return [{ label: SUMMARY_LABEL, text }, ...summaryErrorRows];
  }

  const post = posting(context, run);
  if ('skipped' in post) {
    const text = `not posted: ${post.skipped}${summary === 'written' ? '; written to the job summary' : ''}`;
    return [{ label: SUMMARY_LABEL, text }, ...summaryErrorRows];
  }

  const marker = commentMarker(run, context, options.key);
  const runComment = () =>
    upsertComment({
      fetch: deps.fetch,
      signal,
      apiUrl: context.apiUrl,
      repository: context.repository,
      ...post,
      marker,
      body: `${marker}\n${page}`,
    });

  if (artifactConfig === undefined) {
    const url = await runComment();
    return [{ label: SUMMARY_LABEL, text: url }, ...summaryErrorRows];
  }

  const runArtifact = () => publishArtifact(foldedRun, page, context, post, options.key, artifactConfig, signal, deps);

  if (!postComment) {
    const artifactRow = await runArtifact();
    return [artifactRow, ...summaryErrorRows];
  }

  const [commentResult, artifactResult] = await Promise.allSettled([runComment(), runArtifact()]);
  if (signal.aborted) throw signal.reason ?? new Error('aborted');
  const commentRow = {
    label: SUMMARY_LABEL,
    text: commentResult.status === 'fulfilled' ? commentResult.value : `comment not posted: ${messageOf(commentResult.reason)}`,
  };
  const artifactRow = artifactResult.status === 'fulfilled' ? artifactResult.value : notPublished(messageOf(artifactResult.reason));
  return [commentRow, artifactRow, ...summaryErrorRows];
}
