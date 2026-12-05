import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectCi, redactCi } from '../../src/internal/ci.ts';

const dirs: string[] = [];
function eventFile(payload: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-ci-'));
  dirs.push(dir);
  const file = path.join(dir, 'event.json');
  writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload));
  return file;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const github = {
  GITHUB_ACTIONS: 'true',
  GITHUB_RUN_ID: '12345678901',
  GITHUB_RUN_ATTEMPT: '2',
  GITHUB_JOB: 'e2e',
  GITHUB_REPOSITORY: 'acme/shop',
};

describe('detectCi', () => {
  it('reads a GitHub Actions job, its pull request from the event payload', async () => {
    const job = await detectCi({ ...github, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventFile({ pull_request: { number: 42 } }), GITHUB_REF: 'refs/pull/7/merge' });
    expect(job).toEqual({
      provider: 'github-actions',
      runId: '12345678901',
      attempt: 2,
      job: 'e2e',
      url: 'https://github.com/acme/shop/actions/runs/12345678901',
      pullRequest: 42,
    });
  });

  it('names no pull request for an issue comment, which runs on the default branch', async () => {
    const comment = eventFile({ issue: { number: 9, pull_request: { url: 'https://api.github.com/repos/acme/shop/pulls/9' } } });
    const job = await detectCi({ ...github, GITHUB_EVENT_NAME: 'issue_comment', GITHUB_EVENT_PATH: comment, GITHUB_REF: 'refs/heads/main' });
    expect(job).not.toHaveProperty('pullRequest');
  });

  it('falls back to the pull request ref when the payload cannot be read', async () => {
    const unreadable = eventFile('{not json');
    const job = await detectCi({ ...github, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: unreadable, GITHUB_REF: 'refs/pull/7/merge' });
    expect(job?.pullRequest).toBe(7);
  });

  it('builds the run page on a GitHub Enterprise Server host', async () => {
    const job = await detectCi({ ...github, GITHUB_SERVER_URL: 'https://git.acme.test/' });
    expect(job?.url).toBe('https://git.acme.test/acme/shop/actions/runs/12345678901');
  });

  it('reads GitLab CI, CircleCI, and Buildkite jobs', async () => {
    expect(await detectCi({
      GITLAB_CI: 'true',
      CI_PIPELINE_ID: '991',
      CI_JOB_NAME: 'e2e 2/3',
      CI_PIPELINE_URL: 'https://gitlab.com/acme/shop/-/pipelines/991',
      CI_MERGE_REQUEST_IID: '15',
    })).toEqual({ provider: 'gitlab', runId: '991', job: 'e2e 2/3', url: 'https://gitlab.com/acme/shop/-/pipelines/991', pullRequest: 15 });
    expect(await detectCi({
      CIRCLECI: 'true',
      CIRCLE_WORKFLOW_ID: 'wf-1',
      CIRCLE_JOB: 'e2e',
      CIRCLE_PULL_REQUEST: 'https://github.com/acme/shop/pull/31',
    })).toEqual({ provider: 'circleci', runId: 'wf-1', job: 'e2e', url: 'https://app.circleci.com/pipelines/workflows/wf-1', pullRequest: 31 });
    expect((await detectCi({
      CIRCLECI: 'true',
      CIRCLE_WORKFLOW_ID: 'wf-2',
      CIRCLE_PULL_REQUEST: 'https://bitbucket.org/acme/shop/pull-requests/32',
    }))?.pullRequest).toBe(32);
    expect(await detectCi({
      BUILDKITE: 'true',
      BUILDKITE_BUILD_ID: 'b-1',
      BUILDKITE_LABEL: ':playwright: e2e',
      BUILDKITE_BUILD_URL: 'https://buildkite.com/acme/shop/builds/12',
      BUILDKITE_PULL_REQUEST: 'false',
    })).toEqual({ provider: 'buildkite', runId: 'b-1', job: ':playwright: e2e', url: 'https://buildkite.com/acme/shop/builds/12' });
  });

  it('is an empty CI run on a CI it does not know, or when the provider set no run id', async () => {
    expect(await detectCi({ CI: 'true' })).toEqual({});
    expect(await detectCi({ CI: 'true', GITLAB_CI: 'true' })).toEqual({});
    expect(await detectCi({ ...github, CI: 'true', GITHUB_RUN_ID: ' ' })).toEqual({});
  });

  it('is no CI run outside CI', async () => {
    expect(await detectCi({})).toBeUndefined();
    expect(await detectCi({ CI: 'false', GITLAB_CI: 'true' })).toBeUndefined();
  });

  it('leaves out an attempt or pull request that is not a positive number', async () => {
    const job = await detectCi({ ...github, GITHUB_RUN_ATTEMPT: '0', GITHUB_REF: 'refs/pull/0/merge' });
    expect(job).not.toHaveProperty('attempt');
    expect(job).not.toHaveProperty('pullRequest');
  });
});

describe('redactCi', () => {
  it('redacts the job name and URL, and leaves the ids', () => {
    const redact = (text: string): string => text.replaceAll('k3y', '[redacted]');
    expect(redactCi({ provider: 'gitlab', runId: '9', job: 'e2e k3y', url: 'https://ci/9?t=k3y', pullRequest: 4 }, redact))
      .toEqual({ provider: 'gitlab', runId: '9', job: 'e2e [redacted]', url: 'https://ci/9?t=[redacted]', pullRequest: 4 });
    expect(redactCi({}, redact)).toEqual({});
    expect(redactCi(undefined, redact)).toBeUndefined();
  });
});
