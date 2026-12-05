/**
 * The versions a docs page may name for an e2e package: one its changelog
 * lists, or the one the pending changesets will release next.
 *
 * The site builds the docs from `main`, so a page documents APIs before they
 * ship. Such an API carries the version that will ship it, such as
 * "Available from `e2e` 0.27.0." (authoring-docs, "Unreleased APIs"), and
 * the marker stays after the release. Checking every version a page names
 * against the changelogs and the release plan keeps a marker from naming a
 * version that never ships: `0.26.2` written while a pending `minor` makes
 * the next release `0.27.0`.
 */

import type { Changeset } from './changeset-bumps.ts';
import { split } from './docs-prose.ts';

/**
 * A package, in backticks or not, and the version after it: "`e2e` 0.27.0", "@e2e-dev/web 0.16.1".
 * A version has a dot, so "`e2e` 3 times" and a numbered list item on the next line are not one.
 */
const MENTION = /(?<![\w@/.-])(`?)(e2e|@e2e-dev\/[a-z0-9-]+)\1\s+v?(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]*[0-9A-Za-z])?)\b/g;
const CHANGELOG_HEADING = /^## (\d+\.\d+\.\d+\S*)\s*$/gm;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const BUMPS = ['patch', 'minor', 'major'] as const;

type Bump = (typeof BUMPS)[number];

export interface VersionMention {
  /** The package named in backticks. */
  name: string;
  /** The version as written, prerelease suffix included, which may lack its patch. */
  version: string;
  /** The 1-based line of the package name in the page. */
  line: number;
}

/** Every package version a page names in its prose, with the line it is on. Code blocks are left out. */
export function versionMentions(source: string): VersionMention[] {
  const prose = split(source.replaceAll('\r\n', '\n')).prose.join('\n');
  return [...prose.matchAll(MENTION)].map((match) => ({
    name: match[2] ?? '',
    version: match[3] ?? '',
    line: prose.slice(0, match.index).split('\n').length,
  }));
}

/** The versions a package's `CHANGELOG.md` lists, one `## <version>` heading each. */
export function changelogVersions(changelog: string): Set<string> {
  return new Set([...changelog.replaceAll('\r\n', '\n').matchAll(CHANGELOG_HEADING)].map((match) => match[1] ?? ''));
}

/**
 * The version each package the pending changesets bump will release with, as
 * `changeset version` computes it: the largest bump a changeset declares for
 * the package, and for a `fixed` group the largest bump in the group applied
 * to the group's highest version, on every member. A package bumped only
 * because a dependency moved is left out, since that bump adds no API.
 */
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

/**
 * Why a page may not name `mention`, or `undefined` when it may: the package
 * must publish from `packages/`, and the version must be a full one that its
 * changelog lists, its manifest carries, or the next release ships.
 */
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

/** The larger of two bumps. */
function larger(a: Bump | undefined, b: Bump): Bump {
  return a !== undefined && BUMPS.indexOf(a) > BUMPS.indexOf(b) ? a : b;
}

/** `version` raised by `bump`, as semver does for a release version. */
function increment(version: string, bump: Bump): string {
  const [major = 0, minor = 0, patch = 0] = parts(version);
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** Orders two release versions. */
function compare(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index += 1) {
    const difference = (x[index] ?? 0) - (y[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The numbers of a `major.minor.patch` version. */
function parts(version: string): number[] {
  return version.split('.').map(Number);
}
