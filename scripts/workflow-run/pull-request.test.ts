import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchPullRequest, type PullRequest, type WorkflowRun } from './pull-request.ts';

const run = (overrides: Partial<WorkflowRun> = {}): WorkflowRun => ({
  event: 'pull_request',
  head_sha: 'a'.repeat(40),
  head_branch: 'fix',
  head_repository: { full_name: 'someone/e2e', owner: { login: 'someone' } },
  ...overrides,
});

const pr = (number: number, sha: string, headRepo: string | null): PullRequest => ({
  number,
  state: 'open',
  draft: false,
  created_at: '2026-12-01T00:00:00Z',
  author_association: 'CONTRIBUTOR',
  user: { login: 'someone', type: 'User' },
  head: { sha, repo: headRepo === null ? null : { full_name: headRepo } },
  base: { repo: { full_name: 'e2e-inc/e2e' } },
});

test('picks the pull request whose head is the run commit in the run repository', () => {
  const match = matchPullRequest(run(), [pr(1, 'b'.repeat(40), 'someone/e2e'), pr(2, 'a'.repeat(40), 'someone/e2e')]);
  assert.equal(match?.number, 2);
});

test('finds nothing once the head moved past the run commit', () => {
  assert.equal(matchPullRequest(run(), [pr(1, 'b'.repeat(40), 'someone/e2e')]), undefined);
});

test('ignores a pull request at the same commit from another repository', () => {
  assert.equal(matchPullRequest(run(), [pr(1, 'a'.repeat(40), 'other/e2e'), pr(2, 'a'.repeat(40), null)]), undefined);
});

test('resolves only runs started by a pull_request event', () => {
  assert.equal(matchPullRequest(run({ event: 'push' }), [pr(1, 'a'.repeat(40), 'someone/e2e')]), undefined);
  assert.equal(matchPullRequest(run({ head_repository: null }), [pr(1, 'a'.repeat(40), 'someone/e2e')]), undefined);
});
