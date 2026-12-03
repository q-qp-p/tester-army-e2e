/**
 * Checks one community pull request against the policy in CONTRIBUTING.md
 * (`.github/workflows/pr-policy.yml`, on every open, edit, and push, and
 * when the `maintainer takeover` label goes on or off).
 *
 * A PR that falls short gets the `needs:compliance` label and one comment
 * listing what to fix, edited in place as the PR changes; `sweep.ts` closes it
 * once the grace period ends. A PR that is fixed, or that a maintainer took
 * over, loses both.
 *
 * Finds the PR and its author from the `workflow_run` event
 * (`../workflow-run/pull-request.ts`) and reads the title, body, and labels
 * live. Never checks out or runs the PR's code. `--dry-run` prints the
 * verdict and changes nothing.
 */

import { triggeringPullRequest } from '../workflow-run/pull-request.ts';
import { clear, flag, livePullRequest, policyComment } from './github.ts';
import { COMPLIANCE_LABEL, POLICY_START, isCommunity, outstanding, payloadAuthor } from './rules.ts';

const dryRun = process.argv.includes('--dry-run');
const pr = await triggeringPullRequest();
if (pr === undefined) process.exit(0);

const author = payloadAuthor(pr);
if (!isCommunity(author)) {
  console.log(`#${pr.number}: ${author.login} is a maintainer or bot, skipping`);
  process.exit(0);
}
if (Date.parse(pr.created_at) < POLICY_START) {
  console.log(`#${pr.number}: opened before the policy, skipping`);
  process.exit(0);
}

const live = await livePullRequest(pr.number);
const found = outstanding(live);
console.log(found.length === 0 ? `#${pr.number}: nothing to fix` : `#${pr.number}: ${found.length} problem(s)\n- ${found.join('\n- ')}`);
if (dryRun) process.exit(0);

const existing = await policyComment(pr.number);
if (found.length > 0) await flag(pr.number, found, live.labels.includes(COMPLIANCE_LABEL), existing);
else await clear(pr.number, existing);
