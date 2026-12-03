/**
 * The pull request a `workflow_run` event is about, for the workflows that
 * act on pull requests from forks with a write token: the unprivileged
 * `pull_request` runs of `pr-pushed.yml` and `pr-updated.yml` start them
 * through `workflow_run`, since GitHub blocks `pull_request_target` in
 * public repositories by default.
 *
 * A fork's pull request runs its own copy of those trigger workflows, so
 * their name, conclusion, and artifacts are the fork's to choose. Nothing is
 * read from the triggering run but the head repository, branch, and commit
 * GitHub records for it, and the pull request comes from the API: the open
 * one from that branch whose head is still that commit. A run whose pull
 * request has moved past that commit resolves to nothing, and the run of the
 * newer head settles it.
 *
 *   node scripts/workflow-run/pull-request.ts
 *
 * writes `number`, `author`, and `fork` to `GITHUB_OUTPUT`, with an
 * empty `number` when no pull request matches.
 */

import { appendFileSync, readFileSync } from 'node:fs';

const API = 'https://api.github.com';

export interface PullRequest {
  number: number;
  state: string;
  draft: boolean;
  created_at: string;
  author_association: string;
  user: { login: string; type: string };
  head: { sha: string; repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
}

export interface WorkflowRun {
  event: string;
  head_sha: string;
  head_branch: string | null;
  head_repository: { full_name: string; owner: { login: string } } | null;
}

/** The candidate whose head is the run's commit in the run's repository. */
export function matchPullRequest(run: WorkflowRun, candidates: readonly PullRequest[]): PullRequest | undefined {
  if (run.event !== 'pull_request' || run.head_repository === null) return undefined;
  const repo = run.head_repository.full_name;
  return candidates.find(({ head }) => head.sha === run.head_sha && head.repo?.full_name === repo);
}

/** The open pull request the `workflow_run` event at `GITHUB_EVENT_PATH` was started by, if it is still at that commit. */
export async function triggeringPullRequest(): Promise<PullRequest | undefined> {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token || !repo || !eventPath) {
    process.stderr.write('GITHUB_TOKEN, GITHUB_REPOSITORY, and GITHUB_EVENT_PATH are required\n');
    process.exit(2);
  }
  const run = (JSON.parse(readFileSync(eventPath, 'utf8')) as { workflow_run: WorkflowRun }).workflow_run;
  if (run.head_repository === null || run.head_branch === null) return undefined;
  const query = new URLSearchParams({ state: 'open', head: `${run.head_repository.owner.login}:${run.head_branch}`, per_page: '100' });
  const response = await fetch(`${API}/repos/${repo}/pulls?${query}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
  });
  if (!response.ok) throw new Error(`GET /pulls: ${response.status} ${await response.text()}`);
  const pr = matchPullRequest(run, (await response.json()) as PullRequest[]);
  if (pr === undefined) console.log(`no open pull request from ${run.head_repository.full_name}:${run.head_branch} is at ${run.head_sha}`);
  return pr;
}

if (import.meta.main) {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) {
    process.stderr.write('GITHUB_OUTPUT is required\n');
    process.exit(2);
  }
  const pr = await triggeringPullRequest();
  const fork = pr !== undefined && pr.head.repo?.full_name !== pr.base.repo.full_name;
  appendFileSync(output, `number=${pr?.number ?? ''}\nauthor=${pr?.user.login ?? ''}\nfork=${fork}\n`);
}
