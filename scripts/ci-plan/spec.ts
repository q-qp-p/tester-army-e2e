import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { packagesNeedBrowser, planEverything, planMergeQueue, planPullRequest, type Plan } from './plan.ts';
import { readWorkspace } from './workspace.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FULL_SHA = /^[0-9a-f]{40}$/u;

const { values } = parseArgs({
  options: {
    event: { type: 'string' },
    base: { type: 'string' },
    'base-sha': { type: 'string' },
  },
});
const event = values.event ?? process.env['GITHUB_EVENT_NAME'];
if (event === undefined) throw new Error('pass --event or set GITHUB_EVENT_NAME');

const workspace = readWorkspace(ROOT);
const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function isMergeCommit(): boolean {
  try {
    git('rev-parse', '--verify', '--quiet', 'HEAD^2');
    return true;
  } catch {
    return false;
  }
}

function hasCommit(sha: string): boolean {
  try {
    git('rev-parse', '--verify', '--quiet', `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

function diffFiles(...range: string[]): string[] {
  return git('diff', '--name-only', '--no-renames', '-z', ...range)
    .split('\0')
    .filter((file) => file !== '');
}

let plan: Plan;
if (event === 'merge_group') {
  const baseSha = values['base-sha'];
  if (values.base !== undefined) {
    plan = planMergeQueue(planPullRequest(diffFiles(`${values.base}...HEAD`), workspace));
  } else if (baseSha !== undefined && FULL_SHA.test(baseSha)) {
    try {
      if (!hasCommit(baseSha)) git('fetch', '--no-tags', '--depth=1', 'origin', baseSha);
      plan = planMergeQueue(planPullRequest(diffFiles(baseSha, 'HEAD'), workspace));
    } catch (error) {
      process.stderr.write(`warning: failed to diff merge_group base ${baseSha}: ${String(error)}\n`);
      plan = planMergeQueue(planEverything('merge_group base diff unavailable', workspace));
    }
  } else {
    plan = planMergeQueue(planEverything('merge_group base SHA missing', workspace));
  }
} else if (event !== 'pull_request') {
  plan = planEverything(`a ${event} run tests everything`, workspace);
} else if (values.base === undefined && !isMergeCommit()) {
  plan = planEverything('HEAD is no merge commit, so its diff is not what the pull request changes', workspace);
} else {
  const range = values.base === undefined ? ['HEAD^1', 'HEAD'] : [`${values.base}...HEAD`];
  plan = planPullRequest(diffFiles(...range), workspace);
}

const outputs: Record<string, string> = {
  suites: JSON.stringify(plan.suites),
  packages: plan.packages === 'all' ? 'all' : plan.packages.join(' '),
  'packages-browser': String(packagesNeedBrowser(plan.packages)),
  testbed: String(plan.testbed),
  'testbed-browsers': String(plan.testbedBrowsers),
  bun: String(plan.bun),
  install: String(plan.install),
  crates: String(plan.crates),
  video: String(plan.video),
  native: String(plan.native),
  'native-linux': String(plan.nativeLinux),
  'native-windows': String(plan.nativeWindows),
  electron: String(plan.electron),
};

const yes = (run: boolean): string => (run ? 'runs' : 'skipped');
const summary = [
  '### spec plan',
  '',
  plan.full === undefined
    ? `Tests reached: ${plan.affected.join(', ') || 'none'}`
    : `${event === 'merge_group' ? 'Merge queue subset' : 'Every job'}: ${plan.full}.`,
  '',
  '| Job | Plan |',
  '| --- | --- |',
  `| test | ${plan.suites.join(', ') || 'skipped'} |`,
  `| test (packages) | ${plan.packages === 'all' ? 'all' : plan.packages.join(', ') || 'skipped'} |`,
  `| testbed | ${yes(plan.testbed)} |`,
  `| testbed-browsers | ${yes(plan.testbedBrowsers)} |`,
  `| bun | ${yes(plan.bun)} |`,
  `| install | ${yes(plan.install)} |`,
  `| crates | ${yes(plan.crates)} |`,
  `| video tools | ${yes(plan.video)} |`,
  `| native | ${yes(plan.native)} |`,
  `| native-linux | ${yes(plan.nativeLinux)} |`,
  `| native-windows | ${yes(plan.nativeWindows)} |`,
  `| electron, electron-windows | ${yes(plan.electron)} |`,
  '',
].join('\n');

const outputFile = process.env['GITHUB_OUTPUT'];
if (outputFile === undefined) {
  process.stdout.write(`${JSON.stringify(outputs, null, 2)}\n${summary}`);
} else {
  appendFileSync(outputFile, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''));
  const summaryFile = process.env['GITHUB_STEP_SUMMARY'];
  if (summaryFile !== undefined) appendFileSync(summaryFile, summary);
  process.stdout.write(summary);
}
