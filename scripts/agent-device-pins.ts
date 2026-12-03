/**
 * The agent-device version every package that drives a device through it
 * must pin. `@e2e-dev/mobile` pins `agent-device` exactly, and a provider
 * that starts its own daemon (`agent-device`) or loads a device-cloud plugin
 * (`@agent-device/<cloud>`) checks at the first lease that its copy is the
 * engine's (`agentDevicePlugin().assertVersion`). npm cannot see that check,
 * so a pin one package missed in a bump installs cleanly and fails the run.
 *
 * The provider's peer floor on the engine is what keeps a user's install in
 * step, so every engine release its range admits must ship the same pin:
 * every tagged `@e2e-dev/mobile` release at or above the floor and below its
 * next major pins it, and the floor names no release past the one being cut
 * (the current version when it has no tag yet, else the next patch, minor,
 * or major).
 */

import { wideRangeFloor, type PackageManifest } from './public-packages.ts';

const ENGINE = '@e2e-dev/mobile';

/** The engine's releases, read from its git tags; `undefined` when the checkout has none of them. */
export interface EngineReleases {
  /** Every tagged stable version, oldest first. */
  readonly versions: readonly string[];
  /** The agent-device a tagged version pinned. */
  pinOf(version: string): string | undefined;
}

/**
 * The engine's releases from its `@e2e-dev/mobile@<version>` tags, read
 * through `git` (which answers undefined when the command fails); undefined
 * in a checkout without them.
 */
export function engineReleases(git: (...args: string[]) => string | undefined): EngineReleases | undefined {
  const prefix = `${ENGINE}@`;
  // Only the tags HEAD contains: a release fetched from a newer main is not one this branch's floors can admit.
  const listed = git('tag', '--merged', 'HEAD', '--list', `${prefix}*`);
  // A git that cannot run is not a checkout without tags: the floors would go unchecked with only a note.
  if (listed === undefined) throw new Error(`check-peer-ranges: git could not list the ${prefix} tags, so the agent-device floors cannot be checked`);
  const versions = listed.split('\n').map((tag) => tag.trim()).filter((tag) => tag.startsWith(prefix)).map((tag) => tag.slice(prefix.length));
  if (versions.length === 0) return undefined;
  const pins = new Map<string, string | undefined>();
  const pinOf = (version: string): string | undefined => {
    if (!pins.has(version)) {
      const manifest = git('show', `${prefix}${version}:packages/mobile/package.json`);
      pins.set(version, manifest === undefined ? undefined : (JSON.parse(manifest) as { dependencies?: Record<string, string> }).dependencies?.['agent-device']);
    }
    return pins.get(version);
  };
  return { versions: versions.filter((version) => !version.includes('-')).toSorted(compareVersions), pinOf };
}

/** Whether `name` is agent-device or one of its device-cloud plugins. */
function isAgentDevicePackage(name: string): boolean {
  return name === 'agent-device' || name.startsWith('@agent-device/');
}

/** An exact version, the only specifier `assertVersion` can compare an installed copy with. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Compares two `major.minor.patch` versions, ignoring any prerelease. */
function compareVersions(a: string, b: string): number {
  const parts = (version: string) => version.split(/[.-]/).slice(0, 3).map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index += 1) {
    const diff = (x[index] ?? 0) - (y[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The next patch, minor, and major release after `version`: any of them can be the next one changesets cuts. */
function nextReleases(version: string): [patch: string, minor: string, major: string] {
  const [major, minor, patch] = version.split(/[.-]/).slice(0, 3).map(Number);
  return [`${major}.${minor}.${(patch ?? 0) + 1}`, `${major}.${(minor ?? 0) + 1}.0`, `${(major ?? 0) + 1}.0.0`];
}

/** What `agentDevicePins` found: the pin, the packages on it, every disagreement as one line, and notes that do not fail the check. */
export interface AgentDevicePins {
  readonly version: string | undefined;
  readonly pinned: readonly string[];
  readonly problems: readonly string[];
  readonly notes: readonly string[];
}

/**
 * Checks that `@e2e-dev/mobile` pins agent-device to an exact version, that
 * every package depending on agent-device or a plugin of it pins the same
 * one, and that every such package other than the engine peers on the
 * engine with a floor whose range admits only releases on that pin.
 * Without `releases` (a checkout with no engine tags), the floors are not
 * checked and a note says so.
 */
export function agentDevicePins(manifests: readonly PackageManifest[], releases: EngineReleases | undefined): AgentDevicePins {
  const engine = manifests.find((manifest) => manifest.name === ENGINE);
  const version = engine?.dependencies?.['agent-device'];
  if (engine === undefined || version === undefined) {
    return { version: undefined, pinned: [], problems: [`${ENGINE} does not depend on agent-device, so no pin can be checked`], notes: [] };
  }
  const problems: string[] = [];
  const notes: string[] = [];
  const pinned: string[] = [];
  if (!EXACT_VERSION.test(version)) {
    problems.push(`${ENGINE} depends on agent-device ${JSON.stringify(version)}, not an exact version; a lease compares the installed copy with it and fails`);
  }
  const current = engine.version ?? '0.0.0';
  const newest = releases?.versions.at(-1);
  // The release being cut is the one right after the newest tag. A current version further ahead means releases went untagged here, and it may be one of them, on another pin.
  const stale = newest !== undefined && compareVersions(current, newest) > 0 && !nextReleases(newest).includes(current);
  const floors = releases === undefined || stale ? undefined : floorRule(releases, version, current);
  for (const manifest of manifests) {
    // npm installs an optional dependency over a same-named regular one, so it is the one held to the pin.
    const drivers = Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies }).filter(([name]) => isAgentDevicePackage(name));
    if (drivers.length === 0) continue;
    pinned.push(manifest.name);
    const offPin = drivers.filter(([, range]) => range !== version);
    for (const [name, range] of offPin) {
      problems.push(`${manifest.name} depends on ${name} ${JSON.stringify(range)}; ${ENGINE} pins agent-device ${JSON.stringify(version)}`);
    }
    if (manifest.name === ENGINE) continue;
    const range = manifest.peerDependencies?.[ENGINE];
    if (range === undefined) {
      problems.push(`${manifest.name} drives agent-device but has no ${ENGINE} peer, so nothing keeps the engine it runs beside on the same agent-device`);
      continue;
    }
    // A package off the pin is reported above; its floor belongs to another pin.
    if (offPin.length > 0 || floors === undefined) continue;
    const floor = wideRangeFloor(range);
    if (floor === undefined) continue;
    const problem = floors(floor);
    if (problem !== undefined) problems.push(`${manifest.name} peers on ${ENGINE} ${JSON.stringify(range)}, but ${problem}`);
  }
  if (releases === undefined) notes.push(`${ENGINE} floors not checked: this checkout has no ${ENGINE}@ tags (git fetch --tags)`);
  else if (stale) notes.push(`${ENGINE} floors not checked: the ${ENGINE}@ tags stop at ${newest}, releases before ${current} (git fetch --tags)`);
  return { version, pinned: pinned.toSorted(), problems, notes };
}

/**
 * What is wrong with a provider floor on the engine, or undefined when its
 * range admits only engine releases on `pin`. A tagged release at or above
 * the floor on another pin is wrong; so is a floor past the release being
 * cut, which no published engine satisfies. A minor bump that skips the
 * floor's version is fine: the floor still admits only releases on the pin.
 */
function floorRule(releases: EngineReleases, pin: string, current: string): (floor: string) => string | undefined {
  const tagged = releases.versions;
  const currentTagged = tagged.includes(current);
  const offPin = tagged.filter((release) => releases.pinOf(release) !== pin);
  const highest = currentTagged ? nextReleases(current) : [current];
  return (floor) => {
    // A wide range stops below the floor's next major (`>=0.12.10 <1`), so releases of another major never count.
    const ceiling = `${Number(floor.split('.')[0]) + 1}.0.0`;
    const below = (release: string) => compareVersions(release, ceiling) < 0;
    const lastOffPin = offPin.findLast(below);
    // A suggestion stays in the floor's major, or the range it produces would not have the wide shape.
    const valid = (release: string) =>
      Number(release.split('.')[0]) === Number(floor.split('.')[0]) && (lastOffPin === undefined || compareVersions(release, lastOffPin) > 0);
    // The lowest floor that admits only releases on the pin: the first tag past the last one on another pin, else the release being cut.
    const candidates = currentTagged ? nextReleases(current) : [current];
    const lowest = tagged.find(valid) ?? candidates.find(valid) ?? candidates[0];
    // An untagged current version is read as the release being cut, which a checkout missing only its tag cannot tell apart.
    const unlessReleased = currentTagged ? '' : ` (if ${current} is already released, git fetch --tags first)`;
    const fix = `set it to >=${lowest}, the first ${ENGINE} release on agent-device ${pin}${unlessReleased}`;
    const admitted = offPin.find((release) => compareVersions(release, floor) >= 0 && below(release));
    if (admitted !== undefined) {
      return `${ENGINE} ${admitted}, which that range admits, pins agent-device ${JSON.stringify(releases.pinOf(admitted))}, not ${JSON.stringify(pin)}: ${fix}`;
    }
    if (compareVersions(floor, current) > 0 && !highest.some((release) => compareVersions(release, floor) === 0)) {
      const cut = currentTagged ? `${highest.slice(0, -1).join(', ')} or ${highest.at(-1)} is the next ${ENGINE} release` : `${current} is the ${ENGINE} release being cut`;
      return `${floor} is past every ${ENGINE} release: ${cut}, so no published engine would satisfy it: ${fix}`;
    }
    return undefined;
  };
}
