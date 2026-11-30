/**
 * When the `Ready for Human Review` label no longer holds for a pull request,
 * as pure functions for `sweep.ts`.
 */

export const READY_LABEL = 'Ready for Human Review';

/**
 * A maintainer has not accepted the issue or set the direction yet, so the PR
 * is not ready for review whatever its checks say. `scripts/pr-policy/rules.ts`
 * keeps its own copy: each workflow checks out only its own directory.
 */
const DECISION_LABEL = 'needs:maintainer-decision';

export interface LabeledPullRequest {
  number: number;
  /** GraphQL `MergeableState`; `UNKNOWN` while GitHub is still computing it. */
  mergeable: string;
  isDraft: boolean;
  labels: string[];
  /**
   * The latest approve, change request, or dismissal of each reviewer with
   * write access; plain comments never replace one. Anyone can review a public
   * PR, so a verdict from an account without write access is not counted.
   */
  verdicts: { state: string; author: string | null }[];
}

/** Why the label is stale, one entry per cause; empty while it still holds. */
export function staleReasons(pr: LabeledPullRequest): string[] {
  const reasons: string[] = [];
  if (pr.mergeable === 'CONFLICTING') reasons.push('merge conflict');
  if (pr.isDraft) reasons.push('draft');
  if (pr.labels.includes(DECISION_LABEL)) reasons.push(`a maintainer has not decided on this PR yet (\`${DECISION_LABEL}\`); nothing to fix, a maintainer removes the label`);
  const requesters = pr.verdicts.filter(({ state }) => state === 'CHANGES_REQUESTED').map(({ author }) => author ?? 'ghost');
  if (requesters.length > 0) reasons.push(`changes requested by ${requesters.join(', ')}`);
  return reasons;
}
