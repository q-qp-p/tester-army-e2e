export const POLICY_START = Date.parse('2026-10-23T00:00:00Z');

export const COMPLIANCE_LABEL = 'needs:compliance';

export const STALE_LABEL = 'stale-cleanup';

export const TAKEOVER_LABEL = 'maintainer takeover';

export const DECISION_LABEL = 'needs:maintainer-decision';

export const TAKEOVER_MARKER = '<!-- pr-takeover -->';

export const COMPLIANCE_MARKER = '<!-- pr-policy -->';

const GUIDELINES = 'https://github.com/e2e-inc/e2e/blob/main/CONTRIBUTING.md#pull-requests';

export const GRACE_MS = 72 * 60 * 60 * 1000;

const STALE_REACTIONS = 2;

const POSITIVE_REACTIONS = new Set(['THUMBS_UP', 'HEART', 'HOORAY', 'ROCKET']);

const MAINTAINER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

const TITLE = /^(feat|fix|docs|chore|refactor|test|perf|ci|build|revert)(\([^)]+\))?!?: \S/;

const TEMPLATE_PLACEHOLDERS = new Set(['-', '1.', 'Ran it locally: yes | no - <why>']);

export interface Author {
  login: string;
  association: string;
  bot: boolean;
  fromFork: boolean;
}

export function isMaintainer(association: string): boolean {
  return MAINTAINER_ASSOCIATIONS.has(association);
}

export function isCommunity(author: Author): boolean {
  return author.fromFork && !author.bot && !isMaintainer(author.association);
}

function withoutComments(body: string): string {
  let result = '';
  let from = 0;
  for (let start = body.indexOf('<!--'); start !== -1; start = body.indexOf('<!--', from)) {
    result += body.slice(from, start);
    const end = body.indexOf('-->', start + 4);
    if (end === -1) return result;
    from = end + 3;
  }
  return result + body.slice(from);
}

export function section(body: string, heading: string): string | undefined {
  const lines = withoutComments(body).split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start === -1) return undefined;
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join('\n')
    .trim();
}

function filled(text: string | undefined): boolean {
  if (text === undefined) return false;
  return text.split('\n').some((line) => line.trim() !== '' && !TEMPLATE_PLACEHOLDERS.has(line.trim()));
}

function described(body: string): boolean {
  const outside = withoutComments(body)
    .split(/^(?=##\s)/m)
    .filter((part) => !/^##\s+(issue|verified|checklist)\s*$/im.test(part.split(/\r?\n/, 1)[0] ?? ''))
    .map((part) => part.replace(/^##\s.*$/m, ''))
    .join('\n');
  return filled(outside);
}

export interface PullRequest {
  title: string;
  body: string;
}

export function problems(pr: PullRequest): string[] {
  const type = TITLE.exec(pr.title)?.[1];
  if (type === undefined) {
    return [
      'The title is not a [Conventional Commit](https://www.conventionalcommits.org): use `type(scope): summary`, for example `fix(web): keep the cursor after a reload`.',
    ];
  }
  const found: string[] = [];
  if (!described(pr.body)) {
    found.push('The description is empty. Fill in `## Why` and `## What`.');
  }
  if (!filled(section(pr.body, 'Verified'))) {
    found.push('`## Verified` is missing or empty. Say how you checked the change works.');
  }
  return found;
}

export function complianceComment(found: readonly string[]): string {
  return [
    COMPLIANCE_MARKER,
    `Thanks for the PR. It does not meet the [contributing guidelines](${GUIDELINES}) yet:`,
    '',
    ...found.map((problem) => `- ${problem}`),
    '',
    'Edit the PR within **72 hours** or it will be closed automatically. If this was flagged by mistake, say so here.',
  ].join('\n');
}

export const COMPLIANCE_CLOSE_MESSAGE =
  `Closed because it was not updated to meet the [contributing guidelines](${GUIDELINES}) within 72 hours. You are welcome to open a new PR that follows them.`;

export const STALE_CLOSE_MESSAGE = [
  'Closed by the automated stale sweep: this PR has been open for more than a month with fewer than 2 positive reactions (👍 ❤️ 🎉 🚀).',
  '',
  'If you are still working on it or think it should stay open, say so here and a maintainer can reopen it.',
].join('\n');

function isTakenOver(labels: readonly string[]): boolean {
  return labels.includes(TAKEOVER_LABEL);
}

export function outstanding(pr: PullRequest & { labels: readonly string[] }): string[] {
  return isTakenOver(pr.labels) ? [] : problems(pr);
}

export function takeoverComment(author: string, maintainer: string): string {
  return [
    TAKEOVER_MARKER,
    `@${author}, thanks for the work so far. @${maintainer} is taking over this PR and will finish it.`,
    '',
    '- You do not need to do anything else. Review comments and failing checks are on the maintainer from here.',
    '- Please do not push more commits, so the work does not collide. If you have something to add, comment here.',
    '- You keep the credit for the change.',
    '- The automated checks will not close this PR.',
    '',
    'If you would rather finish it yourself, say so here.',
  ].join('\n');
}

export interface Takeover {
  labels: readonly string[];
  author: string;
  maintainer: string | undefined;
  announced: string | undefined;
}

export function takeoverChange(pr: Takeover): { announce: string; maintainer: string } | 'withdraw' | undefined {
  if (!isTakenOver(pr.labels)) return pr.announced === undefined ? undefined : 'withdraw';
  if (pr.maintainer === undefined) return undefined;
  const announce = takeoverComment(pr.author, pr.maintainer);
  return announce === pr.announced ? undefined : { announce, maintainer: pr.maintainer };
}

export function payloadAuthor(pr: {
  author_association: string;
  user: { login: string; type: string };
  head: { repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
}): Author {
  return {
    login: pr.user.login,
    association: pr.author_association,
    bot: pr.user.type === 'Bot',
    fromFork: pr.head.repo?.full_name !== pr.base.repo.full_name,
  };
}

export function graceExpired(flaggedAt: string, now: number): boolean {
  return now - Date.parse(flaggedAt) >= GRACE_MS;
}

export function monthBefore(now: Date): Date {
  const result = new Date(now);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() - 1);
  const last = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, last));
  return result;
}

export interface OpenPullRequest {
  createdAt: string;
  author: Author;
  labels: readonly string[];
  reactions: readonly { content: string; count: number }[];
  approved: boolean;
}

export function positiveReactions(pr: Pick<OpenPullRequest, 'reactions'>): number {
  return pr.reactions.filter(({ content }) => POSITIVE_REACTIONS.has(content)).reduce((total, { count }) => total + count, 0);
}

export function isStale(pr: OpenPullRequest, now: Date): boolean {
  return (
    isCommunity(pr.author) &&
    !pr.approved &&
    !pr.labels.includes(STALE_LABEL) &&
    !isTakenOver(pr.labels) &&
    !pr.labels.includes(DECISION_LABEL) &&
    Date.parse(pr.createdAt) < monthBefore(now).getTime() &&
    positiveReactions(pr) < STALE_REACTIONS
  );
}
