import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { rest } from '../github/client.ts';

const PUBLISH_STEP_RE = /^Publish ([0-9a-f]{40}) to the nightly tag$/;

const HEAD_WAIT_MS = 15 * 60_000;
const POLL_INTERVAL_MS = 30_000;
const MAX_COMMITS = 100;
const RUNS_PER_PAGE = 100;

export interface SpecRun {
  id: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
}

export interface ReleaseRun {
  id: number;
  event: string;
  head_sha: string;
  created_at: string;
  updated_at: string;
}

export interface RunJob {
  name: string;
  conclusion: string | null;
  steps?: readonly { name: string; conclusion: string | null }[];
}

export type NightlyTargetDecision =
  | { action: 'publish'; sha: string; reason: string }
  | { action: 'skip'; reason: string }
  | { action: 'fail'; reason: string };

function describeSpecStatus(run: SpecRun | undefined): string {
  if (run === undefined) return 'missing';
  return run.status === 'completed' ? (run.conclusion ?? 'unknown') : run.status;
}

export function publishedShaFromJobs(jobs: readonly RunJob[], fallbackHeadSha: string): string | undefined {
  const nightly = jobs.find((job) => job.name === 'nightly');
  if (nightly === undefined || nightly.conclusion !== 'success') return undefined;
  for (const step of nightly.steps ?? []) {
    const match = PUBLISH_STEP_RE.exec(step.name);
    if (match?.[1] !== undefined) return match[1];
  }
  return fallbackHeadSha;
}

export type ReleaseChannel = 'nightly' | 'beta';

export function selectNightlyTarget(input: {
  event: 'schedule' | 'workflow_dispatch';
  channel?: ReleaseChannel;
  commits: readonly string[];
  specRuns: readonly SpecRun[];
  lastShippedSha: string | undefined;
}): NightlyTargetDecision {
  const { event, channel = 'nightly', commits, specRuns, lastShippedSha } = input;
  const head = commits[0];
  if (head === undefined) {
    return { action: 'fail', reason: 'no commits found on main' };
  }

  const latestSpecBySha = new Map<string, SpecRun>();
  for (const run of specRuns) {
    if (!latestSpecBySha.has(run.head_sha)) {
      latestSpecBySha.set(run.head_sha, run);
    }
  }

  if (channel === 'beta') {
    const headRun = latestSpecBySha.get(head);
    if (headRun?.status === 'completed' && headRun.conclusion === 'success') {
      return { action: 'publish', sha: head, reason: `HEAD ${head} passed spec.yml` };
    }
    return {
      action: 'fail',
      reason: `HEAD ${head} spec.yml is ${describeSpecStatus(headRun)}; beta releases require a passing spec.yml push run on main HEAD`,
    };
  }

  if (event === 'schedule' && head === lastShippedSha) {
    return { action: 'skip', reason: `main is still at ${head}, already shipped as nightly` };
  }

  for (const sha of commits) {
    if (event === 'schedule' && sha === lastShippedSha) break;
    const run = latestSpecBySha.get(sha);
    if (run?.status === 'completed' && run.conclusion === 'success') {
      if (sha === head) {
        return { action: 'publish', sha, reason: `HEAD ${head} passed spec.yml` };
      }
      return {
        action: 'publish',
        sha,
        reason: `HEAD ${head} spec.yml is ${describeSpecStatus(latestSpecBySha.get(head))}; falling back to newest passing commit ${sha}`,
      };
    }
  }

  const headStatus = describeSpecStatus(latestSpecBySha.get(head));
  const scope =
    event === 'schedule' && lastShippedSha !== undefined
      ? `commit on main since ${lastShippedSha}`
      : 'recent commit on main';
  return {
    action: 'fail',
    reason: `no ${scope} has a passing spec.yml push run (HEAD ${head} is ${headStatus})`,
  };
}

function mainCommits(limit: number): string[] {
  const raw = execFileSync('git', ['rev-list', '--first-parent', `--max-count=${limit}`, 'HEAD'], { encoding: 'utf8' });
  return raw.split('\n').map((line) => line.trim()).filter(Boolean);
}

type NightlyEvent = 'schedule' | 'workflow_dispatch';

export async function findLastShippedSha(
  fetchRunPage: (event: NightlyEvent, page: number) => Promise<readonly ReleaseRun[]>,
  fetchJobs: (runId: number) => Promise<readonly RunJob[]>,
  pageSize = RUNS_PER_PAGE,
): Promise<string | undefined> {
  const streams: Record<NightlyEvent, { page: number; done: boolean; oldest: string }> = {
    schedule: { page: 0, done: false, oldest: '\uffff' },
    workflow_dispatch: { page: 0, done: false, oldest: '\uffff' },
  };
  const pending: ReleaseRun[] = [];

  const loadNext = async (event: NightlyEvent): Promise<void> => {
    const stream = streams[event];
    stream.page += 1;
    const batch = await fetchRunPage(event, stream.page);
    pending.push(...batch);
    if (batch.length < pageSize) {
      stream.done = true;
    } else {
      for (const run of batch) {
        if (run.updated_at < stream.oldest) stream.oldest = run.updated_at;
      }
    }
  };

  await Promise.all([loadNext('schedule'), loadNext('workflow_dispatch')]);

  for (;;) {
    pending.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    const next = pending[0];
    if (next === undefined) {
      const more = (['schedule', 'workflow_dispatch'] as const).filter((ev) => !streams[ev].done);
      if (more.length === 0) return undefined;
      await Promise.all(more.map(loadNext));
      continue;
    }

    const ahead = (['schedule', 'workflow_dispatch'] as const).filter(
      (ev) => !streams[ev].done && streams[ev].oldest >= next.updated_at,
    );
    if (ahead.length > 0) {
      await Promise.all(ahead.map(loadNext));
      continue;
    }

    pending.shift();
    const jobs = await fetchJobs(next.id);
    const sha = publishedShaFromJobs(jobs, next.head_sha);
    if (sha !== undefined) return sha;
  }
}

async function fetchReleaseRunPage(event: NightlyEvent, page: number): Promise<ReleaseRun[]> {
  const { workflow_runs } = (await rest(
    `/actions/workflows/release.yml/runs?branch=main&status=success&event=${event}&per_page=${RUNS_PER_PAGE}&page=${page}`,
  )) as { workflow_runs: ReleaseRun[] };
  return workflow_runs;
}

async function fetchRunJobs(runId: number): Promise<RunJob[]> {
  const { jobs } = (await rest(`/actions/runs/${runId}/jobs?per_page=30`)) as { jobs: RunJob[] };
  return jobs;
}

async function fetchSpecRuns(): Promise<SpecRun[]> {
  const { workflow_runs } = (await rest(
    `/actions/workflows/spec.yml/runs?branch=main&event=push&per_page=${MAX_COMMITS}`,
  )) as { workflow_runs: SpecRun[] };
  return workflow_runs;
}

async function waitForRun(runId: number, budgetMs: number): Promise<SpecRun> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const run = (await rest(`/actions/runs/${runId}`)) as SpecRun;
    if (run.status === 'completed' || Date.now() >= deadline) return run;
    const sleepMs = Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()));
    console.log(`spec.yml run ${runId} on ${run.head_sha} is ${run.status}; waiting ${Math.ceil(sleepMs / 1000)}s`);
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
}

if (import.meta.main) {
  const dryRun = process.argv.includes('--dry-run');
  const event = process.env.EVENT_NAME;
  if (event !== 'schedule' && event !== 'workflow_dispatch') {
    process.stderr.write(`EVENT_NAME must be "schedule" or "workflow_dispatch", got ${JSON.stringify(event)}\n`);
    process.exit(2);
  }
  const rawChannel = process.env.CHANNEL || 'nightly';
  if (rawChannel !== 'nightly' && rawChannel !== 'beta') {
    process.stderr.write(`CHANNEL must be "nightly" or "beta", got ${JSON.stringify(rawChannel)}\n`);
    process.exit(2);
  }
  const channel: ReleaseChannel = rawChannel;
  if (channel === 'beta' && event !== 'workflow_dispatch') {
    process.stderr.write('beta releases only run on workflow_dispatch\n');
    process.exit(2);
  }
  const output = process.env.GITHUB_OUTPUT;
  if (!dryRun && !output) {
    process.stderr.write('GITHUB_OUTPUT is required (or pass --dry-run)\n');
    process.exit(2);
  }

  const commits = mainCommits(MAX_COMMITS);
  const head = commits[0];
  const lastShippedSha = channel === 'nightly' ? await findLastShippedSha(fetchReleaseRunPage, fetchRunJobs) : undefined;

  if (channel === 'nightly' && event === 'schedule' && head !== undefined && head === lastShippedSha) {
    const reason = `main is still at ${head}, already shipped as nightly`;
    console.log(reason);
    if (!dryRun && output) appendFileSync(output, 'skip=true\nsha=\n');
    process.exit(0);
  }

  let specRuns = await fetchSpecRuns();
  const headRun = head === undefined ? undefined : specRuns.find((run) => run.head_sha === head);
  if (headRun !== undefined && headRun.status !== 'completed') {
    if (dryRun) {
      console.log(`dry-run: skipping wait for in-progress spec.yml run ${headRun.id} on ${headRun.head_sha}`);
    } else {
      await waitForRun(headRun.id, HEAD_WAIT_MS);
      specRuns = await fetchSpecRuns();
    }
  }

  const decision = selectNightlyTarget({ event, channel, commits, specRuns, lastShippedSha });
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const label = channel === 'beta' ? 'Beta' : 'Nightly';
    appendFileSync(summaryPath, `${label} target (${event}): **${decision.action}** - ${decision.reason}\n`);
  }

  if (decision.action === 'fail') {
    console.error(`::error::${decision.reason}`);
    process.exit(1);
  }
  console.log(decision.reason);
  if (!dryRun && output) {
    appendFileSync(output, `skip=${decision.action === 'skip'}\nsha=${decision.action === 'publish' ? decision.sha : ''}\n`);
  }
}
