import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agentDevicePins, engineReleases, type EngineReleases } from './agent-device-pins.ts';
import type { PackageManifest } from './public-packages.ts';

const engine: PackageManifest = { name: '@e2e-dev/mobile', version: '0.12.9', dependencies: { 'agent-device': '0.21.44' } };

/** Engine releases as tags would give them: each released version and the agent-device it pinned. */
function releases(history: Record<string, string>): EngineReleases {
  return { versions: Object.keys(history), pinOf: (version) => history[version] };
}

/** Tags up to 0.12.9, which pinned 0.21.42; the pin 0.21.44 is not released yet, so it ships in 0.12.10. */
const history = releases({ '0.12.8': '0.21.39', '0.12.9': '0.21.42' });

/** A provider package pinning `driver` at `version`, peering on the engine at `floor`. */
function provider(name: string, driver: string, version: string, floor: string | undefined): PackageManifest {
  return {
    name,
    dependencies: { [driver]: version },
    ...(floor === undefined ? {} : { peerDependencies: { '@e2e-dev/mobile': `>=${floor} <1` } }),
  };
}

describe('agentDevicePins', () => {
  it('passes when every driver package pins the engine version and peers on the release that ships it', () => {
    const result = agentDevicePins([
      engine,
      provider('@e2e-dev/testmu', '@agent-device/testmu', '0.21.44', '0.12.10'),
      provider('@e2e-dev/e2b', 'agent-device', '0.21.44', '0.12.10'),
      { name: '@e2e-dev/eas', peerDependencies: { '@e2e-dev/mobile': '>=0.12.9 <1' } },
    ], history);
    assert.deepEqual(result.problems, []);
    assert.equal(result.version, '0.21.44');
    assert.deepEqual(result.pinned, ['@e2e-dev/e2b', '@e2e-dev/mobile', '@e2e-dev/testmu']);
  });

  it('accepts a floor on a tagged release that ships the pin', () => {
    const released = releases({ '0.12.9': '0.21.42', '0.12.10': '0.21.44' });
    const { problems } = agentDevicePins([{ ...engine, version: '0.12.10' }, provider('@e2e-dev/limrun', 'agent-device', '0.21.44', '0.12.10')], released);
    assert.deepEqual(problems, []);
  });

  it('flags a package a bump missed, by name and both versions', () => {
    const { problems } = agentDevicePins([engine, provider('@e2e-dev/revyl', '@agent-device/revyl', '0.21.43', '0.12.10')], history);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /@e2e-dev\/revyl depends on @agent-device\/revyl "0\.21\.43"; @e2e-dev\/mobile pins agent-device "0\.21\.44"/);
  });

  it('flags a bump that moved every pin and no floor', () => {
    // 0.12.10 is released with 0.21.44; every pin moved to 0.21.45, every floor stayed.
    const released = releases({ '0.12.9': '0.21.42', '0.12.10': '0.21.44' });
    const bumped = { ...engine, version: '0.12.10', dependencies: { 'agent-device': '0.21.45' } };
    const { problems } = agentDevicePins([
      bumped,
      provider('@e2e-dev/limrun', 'agent-device', '0.21.45', '0.12.10'),
      provider('@e2e-dev/testmu', '@agent-device/testmu', '0.21.45', '0.12.10'),
    ], released);
    assert.equal(problems.length, 2);
    assert.match(problems[0]!, /@e2e-dev\/mobile 0\.12\.10, which that range admits, pins agent-device "0\.21\.44", not "0\.21\.45": set it to >=0\.12\.11/);
  });

  it('points a floor on an older release at the first release that ships the pin, as #2304 needed', () => {
    // Every pin moved 0.21.42 -> 0.21.43 while 0.12.9 (the newest tag) still ships 0.21.42.
    const moved = { ...engine, dependencies: { 'agent-device': '0.21.43' } };
    const { problems } = agentDevicePins([
      moved,
      provider('@e2e-dev/revyl', '@agent-device/revyl', '0.21.43', '0.12.9'),
      provider('@e2e-dev/e2b', 'agent-device', '0.21.43', '0.12.6'),
    ], history);
    assert.equal(problems.length, 2);
    for (const problem of problems) assert.match(problem, /set it to >=0\.12\.10/);
  });

  it('accepts an untagged floor at the current engine version, as the release commit has it before publish tags it', () => {
    const { problems } = agentDevicePins([{ ...engine, version: '0.12.10' }, provider('@e2e-dev/limrun', 'agent-device', '0.21.44', '0.12.10')], history);
    assert.deepEqual(problems, []);
  });

  it('flags a floor whose range admits a tagged release on another pin', () => {
    const { problems } = agentDevicePins([engine, provider('@e2e-dev/limrun', 'agent-device', '0.21.44', '0.12.7')], history);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /@e2e-dev\/mobile 0\.12\.8, which that range admits, pins agent-device "0\.21\.39"/);
  });

  it('accepts a floor a minor release skipped, as the version commit for 0.13.0 has it', () => {
    // 0.12.10 is never released: changesets cut 0.13.0, and every release >=0.12.10 ships 0.21.44.
    const { problems } = agentDevicePins([{ ...engine, version: '0.13.0' }, provider('@e2e-dev/e2b', 'agent-device', '0.21.44', '0.12.10')], history);
    assert.deepEqual(problems, []);
  });

  it('accepts the next minor as a floor before the version commit, when that is the release that ships the pin', () => {
    const { problems } = agentDevicePins([engine, provider('@e2e-dev/e2b', 'agent-device', '0.21.44', '0.13.0')], history);
    assert.deepEqual(problems, []);
  });

  it('names the untagged release being cut as the fix, not the patch after it', () => {
    const { problems } = agentDevicePins([{ ...engine, version: '0.12.10' }, provider('@e2e-dev/limrun', 'agent-device', '0.21.44', '0.12.9')], history);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /set it to >=0\.12\.10,/);
  });

  it('flags a floor past the release being cut', () => {
    const { problems } = agentDevicePins([{ ...engine, version: '0.12.10' }, provider('@e2e-dev/limrun', 'agent-device', '0.21.44', '0.13.10')], history);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /0\.13\.10 is past every @e2e-dev\/mobile release: 0\.12\.10 is the @e2e-dev\/mobile release being cut/);
  });

  it('flags a floor past the next release when the current one is tagged', () => {
    const { problems } = agentDevicePins([engine, provider('@e2e-dev/limrun', 'agent-device', '0.21.44', '0.12.11')], history);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /0\.12\.10, 0\.13\.0 or 1\.0\.0 is the next @e2e-dev\/mobile release/);
  });

  it('flags a pin moved back to an older release when the range also admits a later release on another pin', () => {
    // 0.12.8 shipped 0.21.39, but >=0.12.8 also admits 0.12.9, which pins 0.21.42.
    const reverted = { ...engine, dependencies: { 'agent-device': '0.21.39' } };
    const { problems } = agentDevicePins([reverted, provider('@e2e-dev/limrun', 'agent-device', '0.21.39', '0.12.8')], history);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /0\.12\.9, which that range admits, pins agent-device "0\.21\.42".*set it to >=0\.12\.10/);
  });

  it('does not count a release past the range\'s major as admitted', () => {
    // 1.0.0 pins another agent-device, but >=0.12.10 <1 stops below it.
    const major = releases({ '0.12.9': '0.21.42', '0.12.10': '0.21.44', '1.0.0': '0.22.0' });
    const { problems } = agentDevicePins([{ ...engine, version: '0.12.10' }, provider('@e2e-dev/e2b', 'agent-device', '0.21.44', '0.12.10')], major);
    assert.deepEqual(problems, []);
  });

  it('suggests a floor within the range\'s major, past a release of another major', () => {
    // 1.0.0 shipped from main while 0.12.11 is cut from a maintenance branch; 0.12.10 is the first 0.x release on the pin.
    const released = releases({ '0.12.9': '0.21.42', '0.12.10': '0.21.44', '1.0.0': '0.22.0' });
    const { problems } = agentDevicePins([{ ...engine, version: '0.12.11' }, provider('@e2e-dev/e2b', 'agent-device', '0.21.44', '0.12.9')], released);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /set it to >=0\.12\.10,/);
  });

  it('accepts the next major as a floor when a major release moves the pin', () => {
    const released = releases({ '0.13.0': '0.21.44' });
    const { problems } = agentDevicePins([
      { ...engine, version: '0.13.0', dependencies: { 'agent-device': '0.22.0' } },
      { name: '@e2e-dev/e2b', dependencies: { 'agent-device': '0.22.0' }, peerDependencies: { '@e2e-dev/mobile': '>=1.0.0 <2' } },
    ], released);
    assert.deepEqual(problems, []);
  });

  it('suggests the next major for a floor on that major when no release of it is tagged', () => {
    const released = releases({ '0.13.0': '0.21.44' });
    const { problems } = agentDevicePins([
      { ...engine, version: '0.13.0', dependencies: { 'agent-device': '0.22.0' } },
      { name: '@e2e-dev/e2b', dependencies: { 'agent-device': '0.22.0' }, peerDependencies: { '@e2e-dev/mobile': '>=1.0.1 <2' } },
    ], released);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /set it to >=1\.0\.0,/);
  });

  it('flags an engine pin that is a range, even when every package matches it', () => {
    const caret = { ...engine, dependencies: { 'agent-device': '^0.21.44' } };
    const { problems } = agentDevicePins([caret, provider('@e2e-dev/e2b', 'agent-device', '^0.21.44', '0.12.10')], history);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /agent-device "\^0\.21\.44", not an exact version/);
  });

  it('reports only the mis-pinned package, not its floor', () => {
    const { problems } = agentDevicePins([
      engine,
      provider('@e2e-dev/limrun', 'agent-device', '0.21.44', '0.12.10'),
      provider('@e2e-dev/revyl', '@agent-device/revyl', '0.21.45', '0.12.6'),
    ], history);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /@e2e-dev\/revyl depends on @agent-device\/revyl "0\.21\.45"/);
  });

  it('holds an optional dependency on agent-device to the pin, over a regular one of the same name', () => {
    const { problems, pinned } = agentDevicePins([
      engine,
      {
        name: '@e2e-dev/cloud',
        dependencies: { '@agent-device/cloud': '0.21.44' },
        optionalDependencies: { '@agent-device/cloud': '0.21.40' },
        peerDependencies: { '@e2e-dev/mobile': '>=0.12.10 <1' },
      },
    ], history);
    assert.deepEqual(pinned, ['@e2e-dev/cloud', '@e2e-dev/mobile']);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /@e2e-dev\/cloud depends on @agent-device\/cloud "0\.21\.40"/);
  });

  it('flags a driver package with no engine peer', () => {
    const { problems } = agentDevicePins([engine, provider('@e2e-dev/limrun', 'agent-device', '0.21.44', undefined)], history);
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /has no @e2e-dev\/mobile peer/);
  });

  it('checks pins but notes the floors it could not check in a checkout without tags', () => {
    const { problems, notes } = agentDevicePins([engine, provider('@e2e-dev/e2b', 'agent-device', '0.21.44', '0.12.6')], undefined);
    assert.deepEqual(problems, []);
    assert.equal(notes.length, 1);
  });

  it('skips the floors when the tags stop releases before the current version', () => {
    const ahead = { ...engine, version: '0.13.1' };
    const { problems, notes } = agentDevicePins([ahead, provider('@e2e-dev/e2b', 'agent-device', '0.21.44', '0.12.6')], history);
    assert.deepEqual(problems, []);
    assert.match(notes[0]!, /tags stop at 0\.12\.9, releases before 0\.13\.1 \(git fetch --tags\)/);
  });

  it('says to fetch tags before trusting an untagged current version as the floor', () => {
    const { problems } = agentDevicePins([{ ...engine, version: '0.12.10' }, provider('@e2e-dev/limrun', 'agent-device', '0.21.44', '0.12.9')], history);
    assert.match(problems[0]!, /if 0\.12\.10 is already released, git fetch --tags first/);
  });

  it('reports a missing engine pin instead of passing', () => {
    const { problems } = agentDevicePins([{ name: '@e2e-dev/mobile' }], history);
    assert.equal(problems.length, 1);
  });

  it('ignores packages that do not drive agent-device', () => {
    const { problems, pinned } = agentDevicePins([engine, { name: '@e2e-dev/web', dependencies: { 'playwright-core': '1.65.1' } }], history);
    assert.deepEqual(problems, []);
    assert.deepEqual(pinned, ['@e2e-dev/mobile']);
  });
});

describe('engineReleases', () => {
  /** A git that knows `tags` and the engine manifest each one holds. */
  function git(tags: Record<string, string | undefined>, calls: string[][] = []): (...args: string[]) => string | undefined {
    return (...args) => {
      calls.push(args);
      if (args[0] === 'tag') return `${Object.keys(tags).join('\n')}\n`;
      const pin = tags[args[1]!.split(':')[0]!];
      return pin === undefined ? undefined : JSON.stringify({ dependencies: { 'agent-device': pin } });
    };
  }

  it('lists the stable releases HEAD contains, oldest first, with the agent-device each pinned', () => {
    const calls: string[][] = [];
    const listed = engineReleases(
      git({ '@e2e-dev/mobile@0.12.10': '0.21.44', '@e2e-dev/mobile@0.13.0-canary.1': '0.21.45', '@e2e-dev/mobile@0.12.9': '0.21.42', '@e2e-dev/mobile@0.2.0': undefined }, calls),
    );
    assert.deepEqual(calls[0], ['tag', '--merged', 'HEAD', '--list', '@e2e-dev/mobile@*']);
    assert.deepEqual(listed?.versions, ['0.2.0', '0.12.9', '0.12.10']);
    assert.equal(listed?.pinOf('0.12.10'), '0.21.44');
    assert.equal(listed?.pinOf('0.2.0'), undefined);
    assert.deepEqual(calls.at(-2), ['show', '@e2e-dev/mobile@0.12.10:packages/mobile/package.json']);
  });

  it('is undefined in a checkout without engine tags', () => {
    assert.equal(engineReleases(git({})), undefined);
  });

  it('throws when git cannot list the tags', () => {
    assert.throws(() => engineReleases(() => undefined), /could not list/);
  });
});
