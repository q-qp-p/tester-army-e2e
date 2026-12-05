/**
 * The CI run the tests ran in, for the report and `run-started`, read from
 * the variables each provider sets. The jobs of one CI run share `runId`, so
 * a reader can group a matrix's shards before `e2e merge-reports` runs. A
 * rerun of only the failed jobs raises `attempt` on those alone, so a reader
 * takes the newest attempt of each shard. Best-effort: on a provider this
 * does not know, or one missing its run id, the run is in CI with nothing
 * more to say, never an error.
 */

import { isCiMode } from '@e2e-dev/core/lib/config/resolve';
import { githubPullRequestPayload } from './github-event.ts';

/** The CI run; present in CI mode or when a provider below names its run, `{}` when none does. */
export interface CiInfo {
  /** The CI service e2e recognized, such as `github-actions`; absent on another CI. An open set: more names may appear. */
  readonly provider?: string;
  /** The CI run the jobs of one pipeline share: a workflow run, pipeline, workflow, or build id. Present with `provider`. A CircleCI rerun starts a new workflow. */
  readonly runId?: string;
  /** Which attempt of the run this is, from 1, on GitHub Actions. A rerun of failed jobs raises it on those jobs only. */
  readonly attempt?: number;
  /** The job's name in the pipeline. */
  readonly job?: string;
  /** The CI page of the run. */
  readonly url?: string;
  /** The pull or merge request the run is for. */
  readonly pullRequest?: number;
}

/** The CI run of this process: what its provider says, `{}` on a CI this does not know, undefined outside CI. */
export async function detectCi(env: NodeJS.ProcessEnv): Promise<CiInfo | undefined> {
  return await providerRun(env) ?? (isCiMode(env) ? {} : undefined);
}

/** `ci` with `redact` applied to the text the pipeline's author writes: a secret in a job name stays out of the report. */
export function redactCi(ci: CiInfo | undefined, redact: (text: string) => string): CiInfo | undefined {
  if (ci === undefined) return undefined;
  return {
    ...ci,
    ...(ci.job === undefined ? {} : { job: redact(ci.job) }),
    ...(ci.url === undefined ? {} : { url: redact(ci.url) }),
  };
}

async function providerRun(env: NodeJS.ProcessEnv): Promise<CiInfo | undefined> {
  const value = (name: string): string | undefined => {
    const raw = env[name]?.trim();
    return raw === undefined || raw === '' ? undefined : raw;
  };
  if (value('GITHUB_ACTIONS') === 'true') return githubActions(value, env);
  if (value('GITLAB_CI') === 'true') {
    return providerInfo('gitlab', value('CI_PIPELINE_ID'), {
      job: value('CI_JOB_NAME'),
      url: value('CI_PIPELINE_URL'),
      pullRequest: positiveInt(value('CI_MERGE_REQUEST_IID')),
    });
  }
  if (value('CIRCLECI') === 'true') {
    const workflow = value('CIRCLE_WORKFLOW_ID');
    return providerInfo('circleci', workflow, {
      job: value('CIRCLE_JOB'),
      url: workflow === undefined ? undefined : `https://app.circleci.com/pipelines/workflows/${workflow}`,
      pullRequest: pullFromUrl(value('CIRCLE_PULL_REQUEST')),
    });
  }
  if (value('BUILDKITE') === 'true') {
    return providerInfo('buildkite', value('BUILDKITE_BUILD_ID'), {
      job: value('BUILDKITE_LABEL') ?? value('BUILDKITE_STEP_KEY'),
      url: value('BUILDKITE_BUILD_URL'),
      pullRequest: positiveInt(value('BUILDKITE_PULL_REQUEST')),
    });
  }
  return undefined;
}

type Read = (name: string) => string | undefined;

async function githubActions(value: Read, env: NodeJS.ProcessEnv): Promise<CiInfo | undefined> {
  const runId = value('GITHUB_RUN_ID');
  const repository = value('GITHUB_REPOSITORY');
  const server = (value('GITHUB_SERVER_URL') ?? 'https://github.com').replace(/\/+$/, '');
  return providerInfo('github-actions', runId, {
    attempt: positiveInt(value('GITHUB_RUN_ATTEMPT')),
    job: value('GITHUB_JOB'),
    url: runId === undefined || repository === undefined ? undefined : `${server}/${repository}/actions/runs/${runId}`,
    pullRequest: pullNumber((await githubPullRequestPayload(env))?.['number']) ?? pullFromRef(value('GITHUB_REF')),
  });
}

/** Fields a provider may not set; each is left out when undefined. */
type OptionalFields = { readonly [Key in Exclude<keyof CiInfo, 'provider' | 'runId'>]?: CiInfo[Key] | undefined };

function providerInfo(provider: string, runId: string | undefined, fields: OptionalFields): CiInfo | undefined {
  if (runId === undefined) return undefined;
  const { attempt, job: name, url, pullRequest } = fields;
  return {
    provider,
    runId,
    ...(attempt === undefined ? {} : { attempt }),
    ...(name === undefined ? {} : { job: name }),
    ...(url === undefined ? {} : { url }),
    ...(pullRequest === undefined ? {} : { pullRequest }),
  };
}

function positiveInt(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

/** The number at the end of a pull request URL: GitHub's `.../pull/123` or Bitbucket's `.../pull-requests/123`. */
function pullFromUrl(url: string | undefined): number | undefined {
  const match = url === undefined ? null : /\/pull(?:-requests)?\/(\d+)\/?$/.exec(url);
  return positiveInt(match?.[1]);
}

/** The number in `refs/pull/N/merge` or `refs/pull/N/head`. */
function pullFromRef(ref: string | undefined): number | undefined {
  const match = ref === undefined ? null : /^refs\/pull\/(\d+)\//.exec(ref);
  return positiveInt(match?.[1]);
}

function pullNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
