/**
 * Posts the docs preview of a pull request as one comment, and edits that
 * comment on every later run (`.github/workflows/docs-preview.yml`).
 *
 *   node scripts/docs-preview/post.ts <ready|failed|awaiting-approval|head-moved> [--dry-run]
 *
 * Environment: `PR_NUMBER` and `PR_SHA` (the commit the run is about),
 * `PREVIEW_URL` for `ready`, `REQUESTED_SHA` for `head-moved`, and
 * `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_SERVER_URL`, and
 * `GITHUB_RUN_ID`. A run whose commit the pull request has moved past posts
 * nothing, so it cannot replace a newer run's comment. `--dry-run` prints the
 * comment and posts nothing.
 */

import { graphql, setMarkerComment } from '../review-label/github.ts';
import { formatComment, MARKER, type ChangedFile, type Preview } from './comment.ts';

const { PR_NUMBER, PR_SHA: sha, PREVIEW_URL: url, REQUESTED_SHA: requested, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
const kind = process.argv[2];
const dryRun = process.argv.includes('--dry-run');
const number = Number(PR_NUMBER);

/** Exits with the usage line. */
function usage(): never {
  process.stderr.write(
    'usage: post.ts <ready|failed|awaiting-approval|head-moved> [--dry-run], with PR_NUMBER and PR_SHA set, PREVIEW_URL for ready, and REQUESTED_SHA for head-moved\n',
  );
  process.exit(2);
}
if (!Number.isInteger(number) || !sha) usage();

type FilesPage = {
  repository: {
    pullRequest: {
      headRefOid: string;
      files: { nodes: ChangedFile[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
    };
  };
};

/** The pull request's head commit and every file it changes. */
async function pullRequest(): Promise<{ head: string; files: ChangedFile[] }> {
  const files: ChangedFile[] = [];
  for (let after: string | null = null; ; ) {
    const page: FilesPage = await graphql<FilesPage>(
      'query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid files(first: 100, after: $after) { nodes { path changeType } pageInfo { hasNextPage endCursor } } } } }',
      { number, after },
    );
    const { headRefOid, files: batch } = page.repository.pullRequest;
    files.push(...batch.nodes);
    if (!batch.pageInfo.hasNextPage) return { head: headRefOid, files };
    after = batch.pageInfo.endCursor;
  }
}

const current = await pullRequest();

/** The preview the arguments describe. */
function describe(head: string): Preview {
  switch (kind) {
    case 'ready':
      return url ? { kind, url, sha: head, files: current.files } : usage();
    case 'failed':
      return { kind, sha: head, runUrl: `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` };
    case 'awaiting-approval':
      return { kind, sha: head };
    case 'head-moved':
      return requested ? { kind, requested, sha: head } : usage();
    default:
      return usage();
  }
}
const preview = describe(sha);
const body = formatComment(preview);
if (dryRun) {
  console.log(body);
} else if (current.head !== sha) {
  console.log(`#${number}: the head moved past ${sha.slice(0, 7)} to ${current.head.slice(0, 7)}; posting nothing`);
} else {
  await setMarkerComment(number, MARKER, body);
  console.log(`#${number}: set the docs preview comment (${kind})`);
}
