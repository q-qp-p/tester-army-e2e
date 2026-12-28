import type { Changeset } from './changeset-bumps.ts';
import { split } from './docs-prose.ts';

const MENTION = /(?<![\w@/.-])(`?)(e2e|@e2e-dev\/[a-z0-9-]+)\1\s+v?(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]*[0-9A-Za-z])?)\b/g;
const CHANGELOG_HEADING = /^## (\d+\.\d+\.\d+\S*)\s*$/gm;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const BUMPS = ['patch', 'minor', 'major'] as const;

type Bump = (typeof BUMPS)[number];

interface VersionMention {
  name: string;
  version: string;
  line: number;
}

export function versionMentions(source: string): VersionMention[] {
  const prose = split(source.replaceAll('\r\n', '\n')).prose.join('\n');
  return [...prose.matchAll(MENTION)].map((match) => ({
    name: match[2] ?? '',
    version: match[3] ?? '',
    line: prose.slice(0, match.index).split('\n').length,
  }));
}

export function changelogVersions(changelog: string): Set<string> {
  return new Set([...changelog.replaceAll('\r\n', '\n').matchAll(CHANGELOG_HEADING)].map((match) => match[1] ?? ''));
}

export function nextVersions(
  changesets: readonly Changeset[],
  versions: ReadonlyMap<string, string>,
  fixed: readonly (readonly string[])[] = [],
): Map<string, string> {
  const bumps = new Map<string, Bump>();
  for (const { releases } of changesets) {
    for (const { name, type } of releases) {
      if (type === 'none') continue;
      bumps.set(name, larger(bumps.get(name), type));
    }
  }
  const next = new Map<string, string>();
  for (const [name, bump] of bumps) {
    const version = versions.get(name);
    if (version !== undefined) next.set(name, increment(version, bump));
  }
  for (const group of fixed) {
    const bump = group.reduce<Bump | undefined>((largest, name) => {
      const own = bumps.get(name);
      return own === undefined ? largest : larger(largest, own);
    }, undefined);
    if (bump === undefined) continue;
    const highest = group.flatMap((name) => versions.get(name) ?? []).toSorted(compare).at(-1);
    if (highest === undefined) continue;
    for (const name of group) if (versions.has(name)) next.set(name, increment(highest, bump));
  }
  return next;
}

export function mentionProblem(
  mention: VersionMention,
  released: ReadonlyMap<string, ReadonlySet<string>>,
  next: ReadonlyMap<string, string>,
): string | undefined {
  const { name, version } = mention;
  const versions = released.get(name);
  if (versions === undefined) return `\`${name}\` is not a package that publishes from packages/`;
  const upcoming = next.get(name);
  const expected = upcoming === undefined ? 'no release is pending' : `the next release is ${upcoming}`;
  if (!SEMVER.test(version)) return `\`${name}\` ${version} is not a full version; name it as major.minor.patch (${expected})`;
  if (versions.has(version) || version === upcoming) return undefined;
  return `\`${name}\` ${version} was never released and is not the next release (${expected}, from the pending changesets)`;
}

function larger(a: Bump | undefined, b: Bump): Bump {
  return a !== undefined && BUMPS.indexOf(a) > BUMPS.indexOf(b) ? a : b;
}

function increment(version: string, bump: Bump): string {
  const [major = 0, minor = 0, patch = 0] = parts(version);
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function compare(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index += 1) {
    const difference = (x[index] ?? 0) - (y[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function parts(version: string): number[] {
  return version.split('.').map(Number);
}
