import { wideRangeFloor, type PackageManifest } from './public-packages.ts';

const ENGINE = '@e2e-dev/mobile';

export interface EngineReleases {
  readonly versions: readonly string[];
  pinOf(version: string): string | undefined;
}

export function engineReleases(git: (...args: string[]) => string | undefined): EngineReleases | undefined {
  const prefix = `${ENGINE}@`;
  const listed = git('tag', '--merged', 'HEAD', '--list', `${prefix}*`);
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

function isAgentDevicePackage(name: string): boolean {
  return name === 'agent-device' || name.startsWith('@agent-device/');
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function compareVersions(a: string, b: string): number {
  const parts = (version: string) => version.split(/[.-]/).slice(0, 3).map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index += 1) {
    const diff = (x[index] ?? 0) - (y[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function nextReleases(version: string): [patch: string, minor: string, major: string] {
  const [major, minor, patch] = version.split(/[.-]/).slice(0, 3).map(Number);
  return [`${major}.${minor}.${(patch ?? 0) + 1}`, `${major}.${(minor ?? 0) + 1}.0`, `${(major ?? 0) + 1}.0.0`];
}

interface AgentDevicePins {
  readonly version: string | undefined;
  readonly pinned: readonly string[];
  readonly problems: readonly string[];
  readonly notes: readonly string[];
}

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
  const stale = newest !== undefined && compareVersions(current, newest) > 0 && !nextReleases(newest).includes(current);
  const floors = releases === undefined || stale ? undefined : floorRule(releases, version, current);
  for (const manifest of manifests) {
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

function floorRule(releases: EngineReleases, pin: string, current: string): (floor: string) => string | undefined {
  const tagged = releases.versions;
  const currentTagged = tagged.includes(current);
  const offPin = tagged.filter((release) => releases.pinOf(release) !== pin);
  const highest = currentTagged ? nextReleases(current) : [current];
  return (floor) => {
    const ceiling = `${Number(floor.split('.')[0]) + 1}.0.0`;
    const below = (release: string) => compareVersions(release, ceiling) < 0;
    const lastOffPin = offPin.findLast(below);
    const valid = (release: string) =>
      Number(release.split('.')[0]) === Number(floor.split('.')[0]) && (lastOffPin === undefined || compareVersions(release, lastOffPin) > 0);
    const candidates = currentTagged ? nextReleases(current) : [current];
    const lowest = tagged.find(valid) ?? candidates.find(valid) ?? candidates[0];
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
